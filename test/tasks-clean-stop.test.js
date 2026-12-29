// Point D: the lock can't be avoided over a crash. A marker file (config/clean-stop.json) says whether Agent OS closed normally.
// After a start that did not follow a normal end, every chat pairing goes and "let connected apps start" is switched off.
// In-process tests use the real functions on a temp folder; the process tests start the REAL server (server/index.js) on a temp
// folder and end it in every normal way, and with kill -9. macOS only (full tasks exist only there); elsewhere nothing happens.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { setMcpAllowStart, createMcpKey, getMcpAccessStatus } from "../server/runtime/mcp-access.js";
import { withRuntimeHome } from "../server/runtime/store.js";
import { checkStart, markCleanStop, NOT_CLEAN_SENTENCE, resetCleanStopForTest } from "../server/runtime/tasks/clean-stop.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { FAKE_LOGIN_SHELL } from "./helpers/fake-agents.js";
import { ASK, makeTaskStack } from "./helpers/fake-tasks.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mac = process.platform === "darwin" ? false : "full tasks exist only on a Mac";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  resetCleanStopForTest();
  setComputerTaskWorking(null);
});

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), "agent-os-clean-"));
}
const marker = (home) => path.join(home, "config", "clean-stop.json");
const readMarker = (home) => JSON.parse(readFileSync(marker(home), "utf8"));
const chatFile = (home) => path.join(home, "config", "chat-answer.json");
const accessFile = (home) => path.join(home, "config", "mcp-access.json");

// A data folder that was used before: a key, "let apps start" on, and one chat pairing.
async function usedFolder(home) {
  await withRuntimeHome(home, async () => {
    await createMcpKey();
    await setMcpAllowStart(true);
  });
  writeFileSync(chatFile(home), JSON.stringify({ keys: [{ hash: "a".repeat(64), createdAt: new Date().toISOString() }] }));
}
const allowStart = (home) => JSON.parse(readFileSync(accessFile(home), "utf8")).allowStart;
const pairings = (home) => JSON.parse(readFileSync(chatFile(home), "utf8")).keys.length;

test("D: the first start with this version has no marker: nothing is dropped, the marker says running", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    const result = await withRuntimeHome(home, () => checkStart({ platform: "darwin" }));
    assert.equal(result.dropped, false);
    assert.equal(allowStart(home), true);
    assert.equal(pairings(home), 1);
    assert.equal(readMarker(home).state, "running");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: a clean end, then a start: nothing is dropped; the marker is 'running' again at once (an old 'clean' can't count twice)", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    await withRuntimeHome(home, async () => {
      await checkStart({ platform: "darwin", pid: 2001 });
      assert.equal(await markCleanStop({ pid: 2001 }), true);
    });
    assert.equal(readMarker(home).state, "clean");
    resetCleanStopForTest();
    const second = await withRuntimeHome(home, () => checkStart({ platform: "darwin", pid: 2002, isAlive: () => false }));
    assert.equal(second.dropped, false);
    assert.equal(readMarker(home).state, "running", "turned into running before anything else could read permissions");
    // killed now (no clean end): the next start drops
    resetCleanStopForTest();
    const third = await withRuntimeHome(home, () => checkStart({ platform: "darwin", pid: 2003, isAlive: () => false }));
    assert.equal(third.dropped, true);
    assert.equal(allowStart(home), false);
    assert.equal(pairings(home), 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: after a start that was not clean, the status and give_task say why, in the fixed sentence; turning it on again clears it", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    await withRuntimeHome(home, async () => {
      await checkStart({ platform: "darwin", pid: 3001 });
      resetCleanStopForTest();
      await checkStart({ platform: "darwin", pid: 3002, isAlive: () => false }); // the first one never ended
      const status = await getMcpAccessStatus();
      assert.equal(status.allowStart, false);
      assert.equal(status.notCleanStop, true);
      assert.equal(NOT_CLEAN_SENTENCE, "Agent OS did not close normally last time, so it switched this off to be safe. Turn it on again if you want it.");
      // give_task's refusal
      const stack = await makeTaskStack({ access: () => getMcpAccessStatus() });
      const asked = await stack.manager.ask(ASK);
      assert.equal(asked.ok, false);
      assert.equal(asked.error, "start_not_allowed");
      assert.equal(asked.message, NOT_CLEAN_SENTENCE);
      assert.equal((await setMcpAllowStart(true)).notCleanStop, undefined);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: a marker that can't be turned into 'running' counts as not clean", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    mkdirSync(marker(home)); // a folder where the file should be: the write fails
    const result = await withRuntimeHome(home, () => checkStart({ platform: "darwin" }));
    assert.equal(result.dropped, true);
    assert.equal(allowStart(home), false);
    assert.equal(pairings(home), 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: a broken marker counts as not clean; a folder that was never used has nothing to drop", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    writeFileSync(marker(home), "{not json");
    assert.equal((await withRuntimeHome(home, () => checkStart({ platform: "darwin" }))).dropped, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  const fresh = tempHome();
  try {
    mkdirSync(path.join(fresh, "config"), { recursive: true });
    writeFileSync(marker(fresh), JSON.stringify({ version: 1, state: "running", running: [999999], at: "x" }));
    const result = await withRuntimeHome(fresh, () => checkStart({ platform: "darwin", isAlive: () => false }));
    assert.equal(result.dropped, true, "a marker that says running while mcp-access.json is gone is not 'never used'");
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
  const never = tempHome();
  try {
    mkdirSync(path.join(never, "config"), { recursive: true });
    const result = await withRuntimeHome(never, () => checkStart({ platform: "darwin", isAlive: () => false }));
    assert.equal(result.dropped, false, "no marker and no mcp-access.json: never used, nothing to drop");
  } finally {
    rmSync(never, { recursive: true, force: true });
  }
  try {
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

test("D: never 'clean' while a full task holds the lock", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await withRuntimeHome(home, async () => {
      await checkStart({ platform: "darwin" });
      setComputerTaskWorking("task_abcdefghij", { access: "full" });
      assert.equal(await markCleanStop(), false);
    });
    assert.equal(readMarker(home).state, "running");
    setComputerTaskWorking(null);
    await withRuntimeHome(home, async () => assert.equal(await markCleanStop(), true));
    assert.equal(readMarker(home).state, "clean");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: other systems are unchanged: no marker, no drop", async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    const result = await withRuntimeHome(home, () => checkStart({ platform: "linux" }));
    assert.equal(result.dropped, false);
    assert.equal(existsSync(marker(home)), false);
    assert.equal(await markCleanStop(), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: a second Agent OS on the same folder: no drop while the first lives; the file turns clean only when the last one leaves", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    await withRuntimeHome(home, async () => {
      const startOf = async (pid) => `start-${pid}`;
      await checkStart({ platform: "darwin", pid: 1001, startOf });
      resetCleanStopForTest();
      const second = await checkStart({ platform: "darwin", pid: 1002, isAlive: (pid) => pid === 1001, startOf });
      assert.equal(second.dropped, false, "the first one is alive: that is not a crash");
      assert.deepEqual(readMarker(home).running.map((entry) => entry.pid).sort(), [1001, 1002]);
      assert.deepEqual(readMarker(home).running.find((entry) => entry.pid === 1001), { pid: 1001, start: "start-1001" });
      assert.equal(await markCleanStop({ pid: 1002, isAlive: (pid) => pid === 1001, startOf }), false, "the first is still there: only this one leaves the list");
      assert.deepEqual(readMarker(home).running, [{ pid: 1001, start: "start-1001" }]);
    });
    // the first one is killed: the next start sees a listed pid that is dead
    resetCleanStopForTest();
    const third = await withRuntimeHome(home, () => checkStart({ platform: "darwin", pid: 1003, isAlive: () => false }));
    assert.equal(third.dropped, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- the real server, ended in every normal way ----------------------------------------------------

function startServer(home, extraEnv = {}) {
  const scratch = path.join(home, "..", `${path.basename(home)}-scratch`);
  mkdirSync(scratch, { recursive: true });
  const env = { ...process.env };
  for (const key of ["AGENT_OS_STDIN_SHUTDOWN", "AGENT_OS_STARTED_BY", "HERMES_AGENT_OS_HOME", "AGENT_OS_PORT"]) delete env[key];
  Object.assign(env, { HOME: path.join(scratch, "home"), AGENT_OS_HOME: home, NODE_ENV: "test", PORT: "0", SHELL: FAKE_LOGIN_SHELL, AGENT_OS_UPDATE_CHECKS: "0", AGENT_OS_OPEN_COMMAND: "/usr/bin/true", AGENT_OS_NOTIFY_COMMAND: "/usr/bin/true", TMPDIR: scratch, HERMES_HOME: path.join(scratch, "hermes"), ...extraEnv });
  mkdirSync(env.HOME, { recursive: true });
  const child = spawn(process.execPath, [path.join(root, "server/index.js")], { env, cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  child.stdin.on("error", () => {});
  const ready = new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (/AGENT_OS_READY:\d+/.test(log)) {
        clearInterval(timer);
        resolve();
      } else if (child.exitCode !== null) {
        clearInterval(timer);
        reject(new Error(`server exited early:\n${log.slice(-1500)}`));
      }
    }, 50);
    setTimeout(() => {
      clearInterval(timer);
      reject(new Error(`server not ready:\n${log.slice(-1500)}`));
    }, 30000).unref();
  });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, ready, exited, scratch, get log() { return log; } };
}

async function runOnce(home, end, extraEnv = {}) {
  const server = startServer(home, extraEnv);
  try {
    await server.ready;
    const state = readMarker(home).state;
    await end(server);
    const exit = await Promise.race([server.exited, sleep(15000).then(() => ({ timeout: true }))]);
    assert.notEqual(exit.timeout, true, `the server did not end:\n${server.log.slice(-800)}`);
    return { state, exit };
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    rmSync(server.scratch, { recursive: true, force: true });
  }
}

const ENDS = {
  SIGTERM: (s) => s.child.kill("SIGTERM"),
  SIGINT: (s) => s.child.kill("SIGINT"),
  SIGHUP: (s) => s.child.kill("SIGHUP"),
  "the quit line on stdin": (s) => s.child.stdin.write("AGENT_OS_SHUTDOWN\n"),
  "the desktop shell's end of input": (s) => s.child.stdin.end()
};

for (const [name, end] of Object.entries(ENDS)) {
  test(`D (real server): ${name} is a normal end: the marker says clean, the next start drops nothing`, { skip: mac, timeout: 90000 }, async () => {
    const home = tempHome();
    try {
      await usedFolder(home);
      const env = name.includes("stdin") || name.includes("input") ? { AGENT_OS_STDIN_SHUTDOWN: "1" } : {};
      const first = await runOnce(home, end, env);
      assert.equal(first.state, "running", "running while the server lives");
      assert.equal(readMarker(home).state, "clean", name);
      const second = await runOnce(home, (s) => s.child.kill("SIGTERM"));
      assert.equal(second.state, "running");
      assert.equal(allowStart(home), true, "nothing dropped");
      assert.equal(pairings(home), 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("D (real server): kill -9 leaves 'running'; the next start drops the pairings and the start switch before the first request", { skip: mac, timeout: 90000 }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    await runOnce(home, (s) => s.child.kill("SIGKILL"));
    assert.equal(readMarker(home).state, "running");
    // the "attack": a forged pairing, written while the server was running, is believed no longer after the restart
    writeFileSync(chatFile(home), JSON.stringify({ keys: [{ hash: "b".repeat(64), createdAt: new Date().toISOString() }] }));
    const next = startServer(home);
    try {
      await next.ready;
      assert.equal(allowStart(home), false);
      assert.equal(pairings(home), 0);
      assert.equal(JSON.parse(readFileSync(accessFile(home), "utf8")).notCleanAt.length > 5, true);
    } finally {
      next.child.kill("SIGKILL");
      rmSync(next.scratch, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D (real server): the plug-in host's own end (idle) is a normal end", { skip: mac, timeout: 90000 }, async () => {
  const home = tempHome();
  const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    await usedFolder(home);
    const script = path.join(scratch, "host.mjs");
    const url = (file) => JSON.stringify(path.join(root, file));
    writeFileSync(
      script,
      `import { installShutdownHandlers } from ${url("server/runtime/shutdown.js")};
       import { checkStart } from ${url("server/runtime/tasks/clean-stop.js")};
       import { createPluginHost } from ${url("server/runtime/plugin-host.js")};
       await checkStart({ platform: "darwin" });
       installShutdownHandlers(undefined, { hardExitMs: 5000 });
       console.log("READY");
       // idle after 1 ms; looked at every 100 ms; its end is the real one: SIGTERM to itself
       createPluginHost({ getPort: () => 1, idleMs: 1 }).start({ setInterval: (fn) => setInterval(fn, 100) });
       setInterval(() => {}, 1000);`
    );
    const env = { ...process.env, AGENT_OS_HOME: home, NODE_ENV: "test", HOME: scratch };
    delete env.AGENT_OS_PLUGIN_APP;
    const child = spawn(process.execPath, [script], { env, cwd: scratch, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const exit = await Promise.race([new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))), sleep(20000).then(() => ({ timeout: true }))]);
    if (exit.timeout) child.kill("SIGKILL");
    assert.notEqual(exit.timeout, true, log);
    assert.equal(readMarker(home).state, "clean", log);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("D: an instance is its process number AND its start time; a number that now belongs to another program is dead and never blocks 'clean'", { skip: mac }, async () => {
  const home = tempHome();
  try {
    await usedFolder(home);
    await withRuntimeHome(home, async () => {
      await checkStart({ platform: "darwin", pid: 1001, startOf: async () => "Mon Jan 1 10:00:00 2026" });
      resetCleanStopForTest();
      // 1001 is alive as a number, but it started later: another program has the number now. That is a crash.
      const second = await checkStart({ platform: "darwin", pid: 1002, isAlive: () => true, startOf: async (pid) => (pid === 1001 ? "Tue Jan 2 11:00:00 2026" : "x") });
      assert.equal(second.dropped, true);
      // the dead entry was dropped from the list, so the last one out writes "clean"
      assert.equal(await markCleanStop({ pid: 1002, isAlive: () => true, startOf: async () => "other" }), true);
      assert.equal(readMarker(home).state, "clean");
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D: a marker of the last version (numbers only) counts as alive only if that process is an Agent OS server", { skip: mac }, async () => {
  for (const [server, dropped] of [[false, true], [true, false]]) {
    const home = tempHome();
    try {
      await usedFolder(home);
      writeFileSync(marker(home), JSON.stringify({ version: 1, state: "running", running: [4321], at: "x" }));
      const result = await withRuntimeHome(home, () => checkStart({ platform: "darwin", pid: 9, isAlive: () => true, isServer: async () => server, startOf: async () => "s" }));
      assert.equal(result.dropped, dropped, `server=${server}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});
