// Programs OpenClaw leaves running: the runner remembers what OpenClaw started and ends what is still there when it is gone.
// Only fake `openclaw` scripts are started; the real one never.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LEFTOVER_ENDED_LINE, LEFTOVER_STUCK_LINE, LEFTOVER_UNCHECKED_LINE } from "../server/runtime/agents/openclaw-leftover-lines.js";
import { cleanUpLeftovers, readStartTime } from "../server/runtime/agents/openclaw-task-runner.mjs";

const RUNNER_PATH = path.resolve("server/runtime/agents/openclaw-task-runner.mjs");
const skip = process.platform === "win32";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  return null;
}
async function inTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "oc-left-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
// The fake openclaw: records the pid of anything its body writes in `dir/*.pid`.
async function makeFake(dir, body) {
  const fake = path.join(dir, "openclaw");
  await writeFile(
    fake,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const dir = ${JSON.stringify(dir)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.stdin.resume();
${body}
`
  );
  await chmod(fake, 0o755);
  return fake;
}
const job = (fake, dir) => `${JSON.stringify({ eventWord: "0123456789abcdef0123456789abcdef", openclawPath: fake, args: ["agent", "exec", "--json"], prompt: "P", cwd: dir, budgetSeconds: 600 })}\n`;
function startRunner(line, env = process.env) {
  const child = spawn(process.execPath, [RUNNER_PATH], { stdio: ["pipe", "pipe", "pipe"], env });
  const seen = { out: "", err: "", code: undefined };
  child.stdout.on("data", (c) => (seen.out += c));
  child.stderr.on("data", (c) => (seen.err += c));
  const closed = new Promise((resolve) => child.on("close", (code) => { seen.code = code; seen.ended = Date.now(); resolve(seen); }));
  child.stdin.write(line);
  return { child, seen, closed };
}
const readPid = (file) => waitFor(async () => {
  try {
    const n = Number((await readFile(file, "utf8")).trim());
    return n > 1 ? n : null;
  } catch {
    return null;
  }
});
const lines = (text) => text.split("\n").filter(Boolean);
// What the runner said to Agent OS: its event lines (`AGENT_OS_EVENT <word> <json>`) as objects.
const WORD = "0123456789abcdef0123456789abcdef";
const eventsOf = (text) => lines(text).filter((l) => l.startsWith(`AGENT_OS_EVENT ${WORD} `)).map((l) => JSON.parse(l.slice(`AGENT_OS_EVENT ${WORD} `.length)));
const ended = (command) => ({ type: "system", data: { endedProgram: command } });

test("the three line beginnings are plain constants", () => {
  assert.equal(LEFTOVER_ENDED_LINE, "Agent OS ended a program that OpenClaw left running: ");
  assert.equal(LEFTOVER_STUCK_LINE, "Agent OS could not end a program that OpenClaw left running: ");
  assert.equal(LEFTOVER_UNCHECKED_LINE, "Agent OS could not check for programs that OpenClaw left running.");
});

test("a program left in the background (nohup) is ended, one line says so, and OpenClaw's exit code is kept", { skip, timeout: 30000 }, async () => {
  await inTempDir(async (dir) => {
    const fake = await makeFake(dir, `
const kid = spawn("nohup", ["sleep", "4711"], { stdio: "ignore" });
kid.unref();
writeFileSync(dir + "/kid.pid", String(kid.pid));
process.stdout.write("OUT-LINE\\n");
await sleep(1600);
process.exit(7);`);
    const { seen, closed } = startRunner(job(fake, dir));
    const kidPid = await readPid(path.join(dir, "kid.pid"));
    await closed;
    assert.equal(seen.code, 7);
    assert.equal(seen.out, "OUT-LINE\n", "program output is untouched");
    assert.deepEqual(eventsOf(seen.err), [ended("sleep 4711")]);
    assert.equal(alive(kidPid), false);
  });
});

test("a program started through a detached helper that has ended since is found by following the helper", { skip, timeout: 30000 }, async () => {
  await inTempDir(async (dir) => {
    const mid = path.join(dir, "mid.mjs");
    await writeFile(mid, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const kid = spawn("sleep", ["4712"], { detached: true, stdio: "ignore" });
kid.unref();
writeFileSync(${JSON.stringify(dir)} + "/kid.pid", String(kid.pid));
setTimeout(() => process.exit(0), 1500);`);
    const fake = await makeFake(dir, `
const helper = spawn(process.execPath, [${JSON.stringify(mid)}], { detached: true, stdio: "ignore" });
helper.unref();
await sleep(3300);
process.exit(0);`);
    const { seen, closed } = startRunner(job(fake, dir));
    const kidPid = await readPid(path.join(dir, "kid.pid"));
    await closed;
    assert.equal(seen.code, 0);
    assert.deepEqual(eventsOf(seen.err), [ended("sleep 4712")]);
    assert.equal(alive(kidPid), false);
  });
});

test("nothing left: no line, and the run is not made slower", { skip, timeout: 30000 }, async () => {
  await inTempDir(async (dir) => {
    const fake = await makeFake(dir, `writeFileSync(dir + "/t.txt", String(Date.now())); process.exit(3);`);
    const { seen, closed } = startRunner(job(fake, dir));
    await closed;
    assert.equal(seen.code, 3);
    assert.equal(seen.err, "", "no line at all");
    const left = seen.ended - Number(await readFile(path.join(dir, "t.txt"), "utf8"));
    assert.ok(left < 600, `the run took ${left} ms after OpenClaw ended`);
  });
});

test("a program that ignores SIGTERM is ended after about 3 s with SIGKILL; an unrelated program survives", { skip, timeout: 40000 }, async () => {
  await inTempDir(async (dir) => {
    const stubborn = path.join(dir, "stubborn.mjs");
    await writeFile(stubborn, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    const fake = await makeFake(dir, `
const kid = spawn(process.execPath, [${JSON.stringify(stubborn)}], { stdio: "ignore" });
kid.unref();
writeFileSync(dir + "/kid.pid", String(kid.pid));
await sleep(1500);
process.exit(0);`);
    const unrelated = spawn("sleep", ["4713"], { stdio: "ignore" });
    try {
      const { seen, closed } = startRunner(job(fake, dir));
      const kidPid = await readPid(path.join(dir, "kid.pid"));
      await closed;
      assert.deepEqual(eventsOf(seen.err).length, 1);
      assert.ok(typeof eventsOf(seen.err)[0].data.endedProgram === "string", seen.err);
      assert.equal(alive(kidPid), false);
      assert.equal(alive(unrelated.pid), true, "an unrelated program is never touched");
    } finally {
      unrelated.kill("SIGKILL");
    }
  });
});

test("a long command is cut to 60 characters on one line", { skip, timeout: 30000 }, async () => {
  await inTempDir(async (dir) => {
    const fake = await makeFake(dir, `
const kid = spawn("sleep", ["4714", "--", "${"x".repeat(100)}"].slice(0, 1).concat(["4714"]), { stdio: "ignore" });
const kid2 = spawn("sh", ["-c", "sleep 4715; echo ${"y".repeat(100)}"], { stdio: "ignore" });
kid.unref(); kid2.unref();
await sleep(1500);
process.exit(0);`);
    const { seen, closed } = startRunner(job(fake, dir));
    await closed;
    for (const event of eventsOf(seen.err)) {
      assert.ok(event.data.endedProgram.length <= 60, event.data.endedProgram);
      assert.ok(!event.data.endedProgram.includes("\n"));
    }
    assert.ok(eventsOf(seen.err).length >= 1);
  });
});

test("without ps on the PATH the run goes on and one line says nothing could be checked", { skip, timeout: 30000 }, async () => {
  await inTempDir(async (dir) => {
    const fake = await makeFake(dir, `await sleep(1200); process.exit(5);`);
    const { seen, closed } = startRunner(job(fake, dir), { ...process.env, PATH: dir });
    await closed;
    assert.equal(seen.code, 5);
    assert.deepEqual(eventsOf(seen.err), [{ type: "system", data: { leftoverUnchecked: true } }]);
  });
});

test("cleanUpLeftovers: a remembered program with a different start time is never signalled", { skip, timeout: 30000 }, async () => {
  const other = spawn("sleep", ["4716"], { stdio: "ignore" });
  try {
    const real = await readStartTime(other.pid);
    assert.equal(real.state, "ok");
    const written = [];
    await cleanUpLeftovers([{ pid: other.pid, start: "Mon Jan  1 00:00:00 2001", command: "sleep 4716" }], { writeEvent: (event) => written.push(event) });
    assert.equal(alive(other.pid), true, "the process survives");
    assert.deepEqual(written, []);
    // and with the right start time it is ended
    await cleanUpLeftovers([{ pid: other.pid, start: real.start, command: "sleep 4716" }], { writeEvent: (event) => written.push(event) });
    await waitFor(() => !alive(other.pid), 3000);
    assert.equal(alive(other.pid), false);
    assert.deepEqual(written, [ended("sleep 4716")]);
  } finally {
    other.kill("SIGKILL");
  }
});

test("cleanUpLeftovers: the identity is read again right before each signal, and an unreadable start time means no signal", async () => {
  const signals = [];
  const written = [];
  let reads = 0;
  const deps = {
    writeEvent: (event) => written.push(event),
    kill: (pid, signal) => signals.push([pid, signal]),
    sleep: async () => {},
    now: (() => { let t = 0; return () => (t += 1500); })(),
    readStart: async () => {
      reads += 1;
      return { state: "ok", start: "S" };
    }
  };
  // always the same program: SIGTERM, wait, SIGKILL, and a read before each one
  await cleanUpLeftovers([{ pid: 4242, start: "S", command: "stubborn" }], deps);
  assert.deepEqual(signals, [[4242, "SIGTERM"], [4242, "SIGKILL"]]);
  assert.ok(reads >= 3, `identity read before each signal (${reads})`);
  assert.deepEqual(written, [{ type: "system", data: { leftover: "stubborn", pid: 4242, start: "S" } }]);
  // a start time that cannot be read: nothing is signalled, "could not end"
  signals.length = 0;
  written.length = 0;
  await cleanUpLeftovers([{ pid: 4243, start: "S", command: "mystery" }], { ...deps, readStart: async () => ({ state: "unknown" }) });
  assert.deepEqual(signals, []);
  assert.deepEqual(written, [{ type: "system", data: { leftover: "mystery", pid: 4243, start: "S" } }]);
  // never pid <= 1 or the runner itself
  signals.length = 0;
  written.length = 0;
  await cleanUpLeftovers([{ pid: 1, start: "S", command: "init" }, { pid: 0, start: "S", command: "z" }, { pid: process.pid, start: "S", command: "me" }], deps);
  assert.deepEqual(signals, []);
  assert.deepEqual(written, []);
});

test("every program that could not be ended gets its own line (up to 20), then one line for the rest; each line ends with pid and start", { skip }, async () => {
  const entries = Array.from({ length: 23 }, (_, i) => ({ pid: 5000 + i, start: "Mon Dec 28 10:00:00 2026", command: `sleep ${i}` }));
  const lines = [];
  let clock = 0;
  await cleanUpLeftovers(entries, {
    writeEvent: (event) => lines.push(event),
    kill: () => {}, // nothing ends
    readStart: async () => ({ state: "ok", start: "Mon Dec 28 10:00:00 2026" }),
    now: () => (clock += 1000),
    sleep: async () => {}
  });
  assert.equal(lines.length, 21);
  assert.deepEqual(lines[0], { type: "system", data: { leftover: "sleep 0", pid: 5000, start: "Mon Dec 28 10:00:00 2026" } });
  assert.deepEqual(lines[20], { type: "system", data: { moreCouldNotEnd: 3 } });
});

test("K: a leftover that starts a NEW program while it is being ended (and lingers a moment): the new one is found and ended too", { skip, timeout: 40000 }, async () => {
  await inTempDir(async (dir) => {
    // The leftover: runs on, and when it is told to end it starts another program (sleep 4713) on its way out.
    const leftover = path.join(dir, "leftover.mjs");
    await writeFile(leftover, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(dir)} + "/leftover.pid", String(process.pid));
process.on("SIGTERM", () => {
  const kid = spawn("sleep", ["4713"], { stdio: "ignore" });
  kid.unref();
  writeFileSync(${JSON.stringify(dir)} + "/second.pid", String(kid.pid));
  setTimeout(() => process.exit(0), 700); // it takes a moment to leave, as a program that cleans up does
});
setInterval(() => {}, 1000);`);
    const fake = await makeFake(dir, `
const first = spawn(process.execPath, [${JSON.stringify(leftover)}], { detached: true, stdio: "ignore" });
first.unref();
await sleep(2200);
process.exit(0);`);
    const { seen, closed } = startRunner(job(fake, dir));
    const firstPid = await readPid(path.join(dir, "leftover.pid"));
    await closed;
    const secondPid = await readPid(path.join(dir, "second.pid"));
    try {
      assert.equal(seen.code, 0);
      assert.ok(secondPid > 1, "the leftover started a new program when it was ended");
      assert.equal(alive(firstPid), false);
      assert.equal(alive(secondPid), false, "the program it started on its way out is ended too");
      const said = eventsOf(seen.err);
      assert.ok(said.some((e) => e.data.endedProgram === "sleep 4713"), `a line for the new program: ${seen.err}`);
      assert.equal(said.filter((e) => e.data.endedProgram).length, 2, "one line for the leftover and one for the program it started");
      assert.ok(!said.some((e) => e.data.leftover));
    } finally {
      if (secondPid && alive(secondPid)) process.kill(secondPid, "SIGKILL"); // my own sleep, in case the test failed
      if (firstPid && alive(firstPid)) process.kill(firstPid, "SIGKILL");
    }
  });
});
