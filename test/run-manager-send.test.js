// sendToRun: the way the server answers a question a runner program asked (one JSON line on the open input pipe).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRunManager } from "../server/runtime/runs/run-manager.js";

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
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-send-home-"));
  const work = await mkdtemp(path.join(os.tmpdir(), "agent-os-send-work-"));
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

// Prints every input line it gets, exits when the input ends.
const ECHO = `
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\n")) >= 0) { console.log("GOT " + buf.slice(0, i)); buf = buf.slice(i + 1); } });
process.stdin.on("end", () => process.exit(0));
setInterval(() => {}, 1000);
`;
const plan = (work, file, extra = {}) => ({ agentId: "hermes", kind: "agent", command: process.execPath, args: [file], cwd: work, ...extra });
const texts = async (manager, id) => (await manager.readEvents(id)).map((event) => event.text || "").join("\n");

test("sendToRun writes one JSON line to a running run that keeps its input open", async () => {
  await withEnv(async ({ work }) => {
    const file = path.join(work, "echo.mjs");
    await writeFile(file, ECHO);
    const manager = createRunManager();
    const run = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true }));
    assert.equal(manager.sendToRun(run.id, { type: "answer", id: "q1", allow: true }), true);
    await waitFor(async () => (await texts(manager, run.id)).includes('GOT {"type":"answer","id":"q1","allow":true}'));
    await manager.stopRun(run.id);
  });
});

test("sendToRun is false for an unknown run, a run without an open input, and an ended run", async () => {
  await withEnv(async ({ work }) => {
    const file = path.join(work, "echo.mjs");
    await writeFile(file, ECHO);
    const manager = createRunManager();
    assert.equal(manager.sendToRun("nope", { a: 1 }), false);
    const closed = await manager.startRun(plan(work, file, { stdin: "job\n" })); // input closed after the job
    assert.equal(manager.sendToRun(closed.id, { a: 1 }), false);
    const open = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true }));
    await manager.stopRun(open.id);
    assert.equal(manager.sendToRun(open.id, { a: 1 }), false);
    await manager.stopRun(closed.id);
  });
});

test("sendToRun is false (never a crash) when the pipe is broken or the object cannot be written", async () => {
  await withEnv(async ({ work }) => {
    const file = path.join(work, "quit.mjs");
    await writeFile(file, `process.stdin.once("data", () => process.exit(0)); setInterval(() => {}, 1000);`);
    const manager = createRunManager();
    const run = await manager.startRun(plan(work, file, { stdin: "job\n", keepStdinOpen: true }));
    const circular = {};
    circular.self = circular;
    assert.equal(manager.sendToRun(run.id, circular), false);
    assert.equal(manager.sendToRun(run.id, "not an object"), false);
    assert.equal(manager.sendToRun(run.id, null), false);
    await waitFor(async () => !["queued", "running"].includes((await manager.getRun(run.id)).status));
    assert.equal(manager.sendToRun(run.id, { a: 1 }), false);
  });
});

test("when the log is full, the lines that matter are still stored: ask, asked, result, error and a terminal note (the rest is dropped)", async () => {
  await withEnv(async ({ work }) => {
    const file = path.join(work, "noisy.mjs");
    const lines = [
      ...Array.from({ length: 300 }, (_, i) => JSON.stringify({ type: "text", text: `filler ${i} ${"x".repeat(40)}` })),
      JSON.stringify({ type: "text", text: "dropped after the limit" }),
      JSON.stringify({ type: "ask", id: "q1", kind: "command", text: "rm x" }),
      JSON.stringify({ type: "asked", id: "q1", allowed: false, by: "timeout" }),
      JSON.stringify({ type: "system", text: "t", data: { terminalUsed: "Terminal" } }),
      JSON.stringify({ type: "error", text: "boom" }),
      JSON.stringify({ type: "result", text: "end", data: { outcome: "completed" } })
    ];
    await writeFile(file, `for (const l of ${JSON.stringify(lines)}) console.log(l);`);
    const manager = createRunManager({ maxOutputBytes: 4000 });
    const run = await manager.startRun({ ...plan(work, file), parseLine: (line) => { try { const e = JSON.parse(line); return [e]; } catch { return null; } } });
    await waitFor(async () => !["queued", "running"].includes((await manager.getRun(run.id)).status));
    const events = await manager.readEvents(run.id);
    const types = events.map((e) => e.type);
    for (const type of ["ask", "asked", "error", "result"]) assert.ok(types.includes(type), type);
    assert.ok(events.some((e) => e.data?.terminalUsed === "Terminal"));
    assert.ok(!events.some((e) => e.text === "dropped after the limit"), "ordinary output is still cut");
    assert.equal((await manager.getRun(run.id)).truncated, true);
  });
});
