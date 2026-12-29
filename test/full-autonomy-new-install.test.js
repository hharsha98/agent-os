// "Full autonomy" is ON for a brand-new data folder and left alone everywhere else (server/runtime/tasks/full-autonomy.js,
// turnOnForNewInstall, called by server/index.js before anything else writes to config/). Temporary folders only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { withRuntimeHome } from "../server/runtime/store.js";
import { FULL_AUTONOMY_FILE, getFullAutonomy, setFullAutonomy, turnOnForNewInstall } from "../server/runtime/tasks/full-autonomy.js";
import { FAKE_LOGIN_SHELL } from "./helpers/fake-agents.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), "agent-os-newinstall-"));
}
const fileOf = (home) => path.join(home, "config", FULL_AUTONOMY_FILE);
const readFile = (home) => JSON.parse(readFileSync(fileOf(home), "utf8"));
async function inHome(home, fn) {
  return withRuntimeHome(home, fn);
}
function configNames(home) {
  try {
    return readdirSync(path.join(home, "config")).sort();
  } catch {
    return [];
  }
}

test("a brand-new folder (it does not exist, or an empty config/) is switched on, by new-install", async () => {
  const home = tempHome();
  try {
    assert.equal(await inHome(home, () => turnOnForNewInstall()), true);
    const saved = readFile(home);
    assert.equal(saved.on, true);
    assert.equal(saved.by, "new-install");
    assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)));
    assert.equal(await inHome(home, () => getFullAutonomy()), true);
    // an empty config/ and an empty tasks/ are still new
    const second = tempHome();
    try {
      mkdirSync(path.join(second, "config"), { recursive: true });
      mkdirSync(path.join(second, "tasks"), { recursive: true });
      writeFileSync(path.join(second, "plugin-start.lock"), "{}"); // the plug-in's own files in the root do not count
      assert.equal(await inHome(second, () => turnOnForNewInstall()), true);
      assert.equal(readFile(second).on, true);
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a folder with an earlier config file and no full-autonomy.json stays off and nothing is written", async () => {
  for (const name of ["mcp-access.json", "clean-stop.json", "key-yes.json", "anything.txt"]) {
    const home = tempHome();
    try {
      mkdirSync(path.join(home, "config"), { recursive: true });
      writeFileSync(path.join(home, "config", name), "{}");
      assert.equal(await inHome(home, () => turnOnForNewInstall()), false, name);
      assert.deepEqual(configNames(home), [name]);
      assert.equal(await inHome(home, () => getFullAutonomy()), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("a folder with an earlier task record and an empty config/ stays off and nothing is written", async () => {
  const home = tempHome();
  try {
    mkdirSync(path.join(home, "tasks"), { recursive: true });
    writeFileSync(path.join(home, "tasks", "task_abcdefghij12.json"), "{}");
    assert.equal(await inHome(home, () => turnOnForNewInstall()), false);
    assert.deepEqual(configNames(home), []);
    assert.equal(existsSync(fileOf(home)), false);
    assert.equal(await inHome(home, () => getFullAutonomy()), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a file that is already there (on, off, broken) is never touched", async () => {
  for (const text of ['{"on":true}', '{"on":false}', "{", "", "[]", '{"on":"true"}']) {
    const home = tempHome();
    try {
      mkdirSync(path.join(home, "config"), { recursive: true });
      writeFileSync(fileOf(home), text);
      assert.equal(await inHome(home, () => turnOnForNewInstall()), false, JSON.stringify(text));
      assert.equal(readFileSync(fileOf(home), "utf8"), text);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("a second start leaves it alone, and a person who turned it off stays off", async () => {
  const home = tempHome();
  try {
    assert.equal(await inHome(home, () => turnOnForNewInstall()), true);
    const first = readFileSync(fileOf(home), "utf8");
    assert.equal(await inHome(home, () => turnOnForNewInstall()), false);
    assert.equal(readFileSync(fileOf(home), "utf8"), first);
    await inHome(home, () => setFullAutonomy(false));
    const off = readFileSync(fileOf(home), "utf8");
    assert.equal(await inHome(home, () => turnOnForNewInstall()), false);
    assert.equal(readFileSync(fileOf(home), "utf8"), off);
    assert.equal(await inHome(home, () => getFullAutonomy()), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("it never throws: a data folder that cannot be written only means off", async () => {
  const dir = tempHome();
  try {
    const blocked = path.join(dir, "not-a-folder");
    writeFileSync(blocked, "x"); // a file where the data folder should be
    assert.equal(await inHome(blocked, () => turnOnForNewInstall()), false);
    assert.equal(await inHome(blocked, () => getFullAutonomy()), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the real server --------------------------------------------------------------------------------------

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
  const exited = new Promise((resolve) => child.once("exit", () => resolve()));
  return { child, ready, exited, scratch };
}

async function startAndStop(home, extraEnv) {
  const server = startServer(home, extraEnv);
  try {
    await server.ready;
    const seen = existsSync(fileOf(home)) ? readFileSync(fileOf(home), "utf8") : null;
    server.child.kill("SIGTERM");
    await Promise.race([server.exited, sleep(15000)]);
    return seen;
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    rmSync(server.scratch, { recursive: true, force: true });
  }
}

const skip = process.platform === "win32" ? "needs a POSIX shell" : false;

test("real server: a fresh data folder starts with full autonomy on, and a second start keeps the same file", { skip, timeout: 90000 }, async () => {
  const home = tempHome();
  try {
    const seen = await startAndStop(home);
    assert.ok(seen, "the file exists once the server answers");
    const saved = JSON.parse(seen);
    assert.equal(saved.on, true);
    assert.equal(saved.by, "new-install");
    assert.equal(await inHome(home, () => getFullAutonomy()), true);
    const again = await startAndStop(home);
    assert.equal(again, seen, "a second start does not rewrite it");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("real server: the plug-in's own start (AGENT_OS_STARTED_BY=plugin) counts as new, and an older folder stays off", { skip, timeout: 120000 }, async () => {
  const fresh = tempHome();
  const older = tempHome();
  try {
    writeFileSync(path.join(fresh, "plugin-start.lock"), "{}"); // what the plug-in program writes before the server runs
    const seen = await startAndStop(fresh, { AGENT_OS_STARTED_BY: "plugin" });
    assert.equal(JSON.parse(seen).on, true);

    mkdirSync(path.join(older, "config"), { recursive: true });
    writeFileSync(path.join(older, "config", "mcp-access.json"), JSON.stringify({ enabled: false }));
    assert.equal(await startAndStop(older), null, "an updated install is not switched on");
    assert.equal(await inHome(older, () => getFullAutonomy()), false);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
    rmSync(older, { recursive: true, force: true });
  }
});
