// How the run manager ends a program: politely first (plan.beforeStop, then closing its input), by force last.
// Plans without the new fields behave exactly as before.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRunManager } from "../server/runtime/runs/run-manager.js";

const isWindows = process.platform === "win32";
const TERMINAL = new Set(["succeeded", "failed", "stopped", "timed_out", "interrupted"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error("timed out waiting for condition");
}

async function withEnv(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-stop-home-"));
  const work = await mkdtemp(path.join(os.tmpdir(), "agent-os-stop-work-"));
  const previous = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    return await fn({ work });
  } finally {
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    await rm(home, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
}

async function script(work, name, source) {
  const file = path.join(work, name);
  await writeFile(file, source);
  return file;
}

const plan = (work, file, extra = {}) => ({ agentId: "hermes", kind: "agent", command: process.execPath, args: [file], cwd: work, ...extra });
const texts = async (manager, id) => (await manager.readEvents(id)).map((event) => event.text || "").join("\n");

// Reads one line of input, says so, then waits for its input to end: the way the Hermes task runner behaves.
const POLITE = `
process.stdin.setEncoding("utf8");
let got = false;
process.stdin.on("data", () => { if (!got) { got = true; console.log("job received"); } });
process.stdin.on("end", () => { console.log("input closed, leaving"); process.exit(130); });
setInterval(() => {}, 1000);
`;
// Never looks at its input.
const STUBBORN = `console.log("up"); setInterval(() => {}, 1000);`;

// Real case (2026-12-27): a handed task was called "stopped" 1.4 s before Hermes had confirmed that the work ended.
test("waiting for a run that is being stopped ends only when its program has ended and its last line is there", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const slow = `
process.stdin.resume();
console.log("up");
process.stdin.on("end", () => setTimeout(() => { console.log("confirmed: the work has ended"); process.exit(130); }, 700));
setInterval(() => {}, 1000);
`;
    const run = await manager.startRun(plan(work, await script(work, "slow.mjs", slow), { stdinMode: "pipe", gracefulStopMs: 5000 }));
    await waitFor(async () => (await texts(manager, run.id)).includes("up"));
    const waiting = manager.waitForRun(run.id, { timeoutMs: 8000 }).then(async (meta) => ({ meta, seen: await texts(manager, run.id) }));
    const stopping = manager.stopRun(run.id);
    const { meta, seen } = await waiting;
    assert.equal(meta.status, "stopped");
    assert.match(seen, /confirmed: the work has ended/);
    assert.ok(meta.endedAt);
    await stopping;
  });
});

test("graceful end: closing the input lets the program end by itself, with nothing killed", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "polite.mjs", POLITE);
    const run = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true, gracefulStopMs: 5000 }));
    await waitFor(async () => (await texts(manager, run.id)).includes("job received"));
    await sleep(300);
    assert.equal((await manager.getRun(run.id)).status, "running", "the open input did not end the program");
    const started = Date.now();
    const stopped = await manager.stopRun(run.id);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.exitCode, 130, "it ended by itself, not by a signal");
    assert.equal(stopped.signal, null);
    assert.ok(Date.now() - started < 3000);
    assert.match(await texts(manager, run.id), /input closed, leaving/);
  });
});

test("a program that ignores the closed input is killed after the grace time", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "stubborn.mjs", STUBBORN);
    const run = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true, gracefulStopMs: 400 }));
    await waitFor(async () => (await texts(manager, run.id)).includes("up"));
    const started = Date.now();
    const stopped = await manager.stopRun(run.id);
    const took = Date.now() - started;
    assert.equal(stopped.status, "stopped");
    assert.ok(took >= 350, `it waited for the grace time first (${took} ms)`);
    assert.ok(took < 3500);
    assert.ok(stopped.signal || stopped.exitCode !== 0, "it was killed");
  });
});

test("beforeStop gets the run's facts, runs first and at most once, and a failing one does not stop the stop", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "stubborn.mjs", STUBBORN);
    const calls = [];
    const run = await manager.startRun(
      plan(work, file, {
        beforeStop: async (meta) => {
          calls.push({ id: meta.id, status: meta.status, aliveThen: (await manager.getRun(meta.id)).status });
          await sleep(100);
          throw new Error("adapter step failed");
        }
      })
    );
    await waitFor(async () => (await texts(manager, run.id)).includes("up"));
    const [first, second] = await Promise.all([manager.stopRun(run.id), manager.stopRun(run.id)]);
    assert.equal(first.status, "stopped");
    assert.equal(second.status, "stopped");
    assert.equal(calls.length, 1, "a second stop does not start a second round");
    assert.equal(calls[0].id, run.id);
  });
});

test("a plan with neither new field is ended as before: killed at once", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "stubborn.mjs", STUBBORN);
    const run = await manager.startRun(plan(work, file));
    await waitFor(async () => (await texts(manager, run.id)).includes("up"));
    const started = Date.now();
    const stopped = await manager.stopRun(run.id);
    assert.equal(stopped.status, "stopped");
    assert.ok(Date.now() - started < 2500);
    assert.equal(stopped.signal, "SIGTERM");
  });
});

test("the time limit ends a run the polite way too, and the status is timed_out", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "polite.mjs", POLITE);
    let called = 0;
    const run = await manager.startRun(
      plan(work, file, { stdin: "job\n", keepStdinOpen: true, gracefulStopMs: 5000, timeoutMs: 500, beforeStop: async () => (called += 1) })
    );
    const ended = await waitFor(async () => {
      const meta = await manager.getRun(run.id);
      return TERMINAL.has(meta.status) ? meta : null;
    });
    assert.equal(ended.status, "timed_out", "timed_out wins over exit code 130");
    assert.equal(called, 1);
    assert.equal(ended.exitCode, 130);
    assert.match(await texts(manager, run.id), /Run timed out/);
  });
});

test("stopAll: beforeStop that never answers is cut off after about 2 seconds, then the program is ended", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "stubborn.mjs", STUBBORN);
    const run = await manager.startRun(plan(work, file, { beforeStop: () => new Promise(() => {}) }));
    await waitFor(async () => (await texts(manager, run.id)).includes("up"));
    const started = Date.now();
    await manager.stopAll();
    const took = Date.now() - started;
    assert.ok(took >= 1800 && took < 4500, `${took} ms`);
    assert.equal((await manager.getRun(run.id)).status, "stopped");
  });
});

test("stopAll: the polite wait is capped at 3 seconds however long the plan asks for", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "stubborn.mjs", STUBBORN);
    const run = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true, gracefulStopMs: 60_000 }));
    await waitFor(async () => (await texts(manager, run.id)).includes("up"));
    const started = Date.now();
    await manager.stopAll();
    const took = Date.now() - started;
    assert.ok(took >= 2800 && took < 5500, `${took} ms`);
    assert.equal((await manager.getRun(run.id)).status, "stopped");
  });
});

test("stopAll lets a polite program leave by itself", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "polite.mjs", POLITE);
    const run = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true, gracefulStopMs: 5000 }));
    await waitFor(async () => (await texts(manager, run.id)).includes("job received"));
    await manager.stopAll();
    const meta = await manager.getRun(run.id);
    assert.equal(meta.status, "stopped");
    assert.equal(meta.exitCode, 130);
  });
});

test("the origin mcp-task is recorded; other words are still dropped", { skip: isWindows }, async () => {
  await withEnv(async ({ work }) => {
    const manager = createRunManager();
    const file = await script(work, "quick.mjs", `console.log("hi")`);
    const a = await manager.startRun(plan(work, file, { meta: { origin: "mcp-task", task: { line: "x" } } }));
    const b = await manager.startRun(plan(work, file, { meta: { origin: "mcp" } }));
    const c = await manager.startRun(plan(work, file, { meta: { origin: "web" } }));
    assert.equal(a.origin, "mcp-task");
    assert.equal(b.origin, "mcp");
    assert.equal(c.origin, undefined);
    for (const run of [a, b, c]) await manager.waitForRun(run.id, { timeoutMs: 5000 });
    assert.equal(await readFile(file, "utf8").then(() => 1), 1);
  });
});
