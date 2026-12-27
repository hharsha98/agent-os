// "Always ready" (server/runtime/always-ready.js): the Mac's start entry, the starter, and how the plug-in's server treats it.
// Rules of this file: a fake launchctl and a temporary home folder are ALWAYS given in; nothing here writes to the real
// ~/Library/LaunchAgents or calls the real launchctl (the first test checks exactly that). Waiting is for events, never a fixed time.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";

import { bundleMcpStdio } from "../scripts/build-mcp-stdio.mjs";
import { FOLDER_NAME, LABEL, REAL_LAUNCHCTL, STARTER_SOURCE, createAlwaysReady, createAlwaysReadyRouter, findNewerPluginApp, plistText } from "../server/runtime/always-ready.js";
import { createPluginHost } from "../server/runtime/plugin-host.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const skip = { skip: process.platform === "win32" ? "POSIX processes and file modes" : false };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PLUGIN_ENV = { NODE_ENV: "test", AGENT_OS_STARTED_BY: "plugin" };

async function waitFor(predicate, { timeoutMs = 60000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error("timed out waiting for a condition");
}

// A stand-in for launchctl: it logs what it was asked and answers from small marker files next to it.
async function makeFakeLaunchctl(dir) {
  const file = path.join(dir, "fake-launchctl");
  await writeFile(
    file,
    `#!/bin/sh
D="$(dirname "$0")"
echo "$@" >> "$D/calls.log"
case "$1" in
  bootstrap) [ -f "$D/fail-bootstrap" ] && exit 5; touch "$D/loaded"; exit 0 ;;
  bootout) rm -f "$D/loaded"; exit 0 ;;
  print) [ -f "$D/loaded" ] && exit 0; exit 113 ;;
  print-disabled) [ -f "$D/disabled" ] && echo '"${LABEL}" => disabled'; exit 0 ;;
esac
exit 0
`,
    { mode: 0o755 }
  );
  await chmod(file, 0o755);
  return {
    file,
    calls: async () => {
      try {
        return (await readFile(path.join(dir, "calls.log"), "utf8")).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
    mark: (name) => writeFile(path.join(dir, name), ""),
    unmark: (name) => rm(path.join(dir, name), { force: true })
  };
}

async function makeWorld({ pluginApp = null } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-os-always-")));
  const data = path.join(dir, "data");
  const fakeHome = path.join(dir, "home");
  await mkdir(data, { mode: 0o700 });
  await mkdir(fakeHome);
  const launch = await makeFakeLaunchctl(dir);
  const make = (extra = {}) =>
    createAlwaysReady({ env: PLUGIN_ENV, platform: "darwin", home: data, homeDir: fakeHome, launchctl: launch.file, uid: 501, nodePath: process.execPath, pluginApp, ...extra });
  return {
    dir,
    data,
    fakeHome,
    launch,
    make,
    plist: path.join(fakeHome, "Library", "LaunchAgents", `${LABEL}.plist`),
    folder: path.join(data, FOLDER_NAME),
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

const left = (world) => Promise.all([stat(world.plist).then(() => true, () => false), stat(world.folder).then(() => true, () => false)]);

// ---- the guard -------------------------------------------------------------------------------------------------------

test("guard: a test run never reaches the real LaunchAgents folder or the real launchctl", skip, async () => {
  const realPlist = path.join(os.userInfo().homedir, "Library", "LaunchAgents", `${LABEL}.plist`);
  const before = existsSync(realPlist) ? statSync(realPlist).mtimeMs : null;
  const world = await makeWorld();
  try {
    // 1. Nothing given in: not available, and turning it on does nothing at all.
    const bare = createAlwaysReady({ env: PLUGIN_ENV, platform: "darwin", home: world.data, uid: 501 });
    assert.deepEqual(await bare.status(), { available: false, reason: "test_run", on: false, problem: null });
    assert.equal((await bare.enable()).ok, false);
    assert.equal(bare.paths.plist, null);
    // 2. Only a home given in, or only a launchctl: still nothing.
    assert.equal((await createAlwaysReady({ env: PLUGIN_ENV, platform: "darwin", home: world.data, homeDir: world.fakeHome, uid: 501 }).status()).available, false);
    assert.equal((await createAlwaysReady({ env: PLUGIN_ENV, platform: "darwin", home: world.data, launchctl: world.launch.file, uid: 501 }).status()).available, false);
    // 3. The real ones handed in by mistake are refused too.
    const mistaken = createAlwaysReady({ env: PLUGIN_ENV, platform: "darwin", home: world.data, homeDir: os.userInfo().homedir, launchctl: world.launch.file, uid: 501 });
    assert.equal((await mistaken.status()).reason, "test_run");
    assert.equal((await mistaken.enable()).ok, false);
    const realTool = createAlwaysReady({ env: PLUGIN_ENV, platform: "darwin", home: world.data, homeDir: world.fakeHome, launchctl: REAL_LAUNCHCTL, uid: 501 });
    assert.equal((await realTool.status()).reason, "test_run");
    assert.deepEqual(await world.launch.calls(), [], "the fake launchctl was never called either");
    assert.equal(existsSync(path.join(world.data, FOLDER_NAME)), false);
    // 4. Nobody's real LaunchAgents file was made or touched.
    assert.equal(existsSync(realPlist) ? statSync(realPlist).mtimeMs : null, before);
    // 5. No test file names the real launchctl (only this one, through the exported constant).
    for (const name of readdirSync(here).filter((file) => file.endsWith(".js"))) {
      const text = readFileSync(path.join(here, name), "utf8");
      assert.equal(text.includes(`"${REAL_LAUNCHCTL}"`), false, `${name} names the real launchctl`);
    }
  } finally {
    await world.cleanup();
  }
});

test("it is offered only to a server the plug-in started, on a Mac", skip, async () => {
  const world = await makeWorld();
  try {
    assert.equal((await world.make({ env: { NODE_ENV: "test" } }).status()).reason, "not_plugin");
    assert.equal((await world.make({ platform: "linux" }).status()).reason, "not_mac");
    assert.equal((await world.make({ platform: "win32" }).enable()).ok, false);
    assert.deepEqual(await left(world), [false, false]);
  } finally {
    await world.cleanup();
  }
});

// ---- turning it on and off -------------------------------------------------------------------------------------------

test("on: one private entry, the starter with this Node, the remembered plug-in folder; the Mac is asked by absolute path; no key anywhere", skip, async () => {
  const world = await makeWorld({ pluginApp: "/somewhere/plugin/0.4.3/server/app" });
  try {
    const ar = world.make();
    assert.deepEqual(await ar.status(), { available: true, on: false, problem: null });
    const on = await ar.enable();
    assert.equal(on.ok, true);
    assert.deepEqual({ available: on.available, on: on.on, problem: on.problem }, { available: true, on: true, problem: null });

    const plist = await readFile(world.plist, "utf8");
    assert.equal((await stat(world.plist)).mode & 0o777, 0o600);
    assert.match(plist, new RegExp(`<key>Label</key>\\s*<string>${LABEL.replace(/\./g, "\\.")}</string>`));
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.equal(plist.includes("KeepAlive"), false, "no KeepAlive: the starter runs once");
    assert.ok(plist.includes(`<string>${process.execPath}</string>`));
    assert.ok(plist.includes(`<string>${path.join(world.folder, "start.mjs")}</string>`));
    const memory = JSON.parse(await readFile(path.join(world.folder, "plugin.json"), "utf8"));
    assert.equal(memory.pluginApp, "/somewhere/plugin/0.4.3/server/app");
    assert.equal((await stat(path.join(world.folder, "start.mjs"))).mode & 0o777, 0o600);
    assert.equal((await stat(world.folder)).mode & 0o777, 0o700);

    // No secret, key, token or launch link in anything that was written.
    for (const text of [plist, STARTER_SOURCE, JSON.stringify(memory), await readFile(path.join(world.folder, "start.mjs"), "utf8")]) {
      assert.doesNotMatch(text, /aos_|Bearer|token|secret|password|127\.0\.0\.1|localhost/i);
    }
    for (const text of [STARTER_SOURCE, JSON.stringify(memory)]) assert.doesNotMatch(text, /https?:/i, "no link in the starter or its memory");

    // The Mac was asked by absolute path: first to forget an older entry, then to load this one for this user.
    assert.deepEqual(await world.launch.calls(), [`bootout gui/501/${LABEL}`, `bootstrap gui/501 ${world.plist}`, `print gui/501/${LABEL}`, "print-disabled gui/501"]);
    // Nothing else was left lying around next to the entry.
    assert.deepEqual(await readdir(path.dirname(world.plist)), [`${LABEL}.plist`]);
    assert.deepEqual((await readdir(world.folder)).sort(), ["plugin.json", "start.mjs"]);
  } finally {
    await world.cleanup();
  }
});

test("on twice is still one entry; off takes everything away, also twice, also with files already gone, also when the Mac does not answer", skip, async () => {
  const world = await makeWorld();
  try {
    const ar = world.make();
    await ar.enable();
    assert.equal((await ar.enable()).ok, true);
    assert.deepEqual(await readdir(path.dirname(world.plist)), [`${LABEL}.plist`]);
    assert.equal(await ar.isOn(), true);

    const off = await ar.disable();
    assert.deepEqual({ on: off.on, problem: off.problem }, { on: false, problem: null });
    assert.deepEqual(await left(world), [false, false]);
    assert.equal(await ar.isOn(), false);
    // Again with nothing there.
    assert.equal((await ar.disable()).on, false);

    // Files gone by hand, and a Mac that cannot be asked at all.
    await ar.enable();
    await rm(world.plist);
    await rm(world.folder, { recursive: true });
    const broken = world.make({ launchctl: path.join(world.dir, "no-such-launchctl") });
    assert.equal((await broken.disable()).on, false);
    // Leftovers of one kind only are still taken away by "off".
    await mkdir(world.folder, { recursive: true });
    await writeFile(path.join(world.folder, "start.mjs"), "x");
    assert.equal((await ar.status()).on, true);
    assert.equal((await ar.disable()).on, false);
    assert.deepEqual(await left(world), [false, false]);
  } finally {
    await world.cleanup();
  }
});

test("the Mac refuses the entry: one plain sentence and nothing is left behind", skip, async () => {
  const world = await makeWorld();
  try {
    await world.launch.mark("fail-bootstrap");
    const ar = world.make();
    const answer = await ar.enable();
    assert.equal(answer.ok, false);
    assert.equal(answer.on, false);
    assert.match(answer.message, /^Your Mac did not accept the start file/);
    assert.deepEqual(await left(world), [false, false]);

    // Through the page's address: 502 with that sentence.
    const { server, port } = await serve(ar, { window: true });
    try {
      const res = await put(port, { on: true });
      assert.equal(res.status, 502);
      assert.equal(res.body.error, "mac_refused");
      assert.match(res.body.message, /^Your Mac did not accept/);
    } finally {
      server.close();
    }
  } finally {
    await world.cleanup();
  }
});

test("the page shows what is really there: files the Mac has not loaded, or has switched off, a moved Node, a missing part", skip, async () => {
  const world = await makeWorld();
  try {
    const ar = world.make();
    await ar.enable();
    assert.equal((await ar.status()).problem, null);

    await world.launch.unmark("loaded");
    assert.match((await ar.status()).problem, /^The start file is there, but your Mac has not loaded it/);
    await world.launch.mark("loaded");
    await world.launch.mark("disabled");
    assert.match((await ar.status()).problem, /switched off, or turn this off here|has it switched off/);
    await world.launch.unmark("disabled");
    assert.equal((await ar.status()).problem, null);

    // The Node that the entry runs has moved.
    const moved = world.make({ nodePath: path.join(world.dir, "node-that-moved") });
    await moved.enable();
    assert.match((await moved.status()).problem, /Node program that starts Agent OS has moved/);

    // A file taken away by hand: it still counts as on (so that off cleans it), with a sentence.
    await rm(path.join(world.folder, "start.mjs"));
    const partial = await ar.status();
    assert.equal(partial.on, true);
    assert.match(partial.problem, /Part of the start files is missing/);
    assert.equal(await ar.isOn(), false, "a half-made entry does not hold the server on");
    assert.equal((await ar.disable()).on, false);
  } finally {
    await world.cleanup();
  }
});

// ---- the address on the Safety page ----------------------------------------------------------------------------------

async function serve(alwaysReady, { window }) {
  const app = express();
  app.use(express.json());
  app.use("/api/always-ready", createAlwaysReadyRouter({ alwaysReady, isWindow: () => window }));
  const server = await new Promise((resolve) => {
    const candidate = app.listen(0, "127.0.0.1", () => resolve(candidate));
  });
  return { server, port: server.address().port };
}

async function put(port, body) {
  const res = await fetch(`http://127.0.0.1:${port}/api/always-ready`, { method: "PUT", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test("the address: only the Agent OS window may change it, turning on waits for a computer task, off always works", skip, async () => {
  const world = await makeWorld();
  const closers = [];
  try {
    const ar = world.make();
    const other = await serve(ar, { window: false });
    const window = await serve(ar, { window: true });
    closers.push(other.server, window.server);

    // Reading is open to the cookie-holder; changing needs the window itself.
    assert.equal((await (await fetch(`http://127.0.0.1:${other.port}/api/always-ready`)).json()).available, true);
    assert.equal((await put(other.port, { on: true })).status, 403);
    assert.deepEqual(await left(world), [false, false]);
    assert.equal((await put(window.port, { on: "yes" })).status, 400);
    assert.equal((await put(window.port, {})).status, 400);

    setComputerTaskWorking("task-1");
    try {
      const refused = await put(window.port, { on: true });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, "computer_task_working");
      assert.deepEqual(await left(world), [false, false]);
    } finally {
      setComputerTaskWorking(null);
    }

    const on = await put(window.port, { on: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.on, true);
    assert.equal("ok" in on.body, false);

    setComputerTaskWorking("task-2");
    try {
      const off = await put(window.port, { on: false });
      assert.equal(off.status, 200, "off works while a computer task works");
      assert.equal(off.body.on, false);
    } finally {
      setComputerTaskWorking(null);
    }
    assert.deepEqual(await left(world), [false, false]);
  } finally {
    setComputerTaskWorking(null);
    for (const server of closers) server.close();
    await world.cleanup();
  }
});

// ---- the plug-in's folders: updated, or removed ----------------------------------------------------------------------

async function writeVersion(versionsDir, version, { plugin = true } = {}) {
  const base = path.join(versionsDir, version);
  const app = path.join(base, "server", "app");
  await mkdir(path.join(app, "web"), { recursive: true });
  await cp(path.join(here, "fakes", "plugin-fake-server.mjs"), path.join(app, "server.mjs"));
  await writeFile(path.join(app, "bundle.json"), JSON.stringify({ version }));
  await writeFile(path.join(app, "web", "index.html"), "<html></html>");
  if (plugin) {
    await mkdir(path.join(base, ".claude-plugin"), { recursive: true });
    await writeFile(path.join(base, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "agent-os", version }));
  }
  return { base, app, server: path.join(base, "server") };
}

test("an update is not a removal: a newer version beside the vanished folder is found, an unrelated folder is not", skip, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-versions-"));
  try {
    const versions = path.join(dir, "agent-os");
    const old = await writeVersion(versions, "0.4.3");
    assert.equal(findNewerPluginApp(old.app), null, "only itself there");
    const other = await writeVersion(versions, "0.4.10");
    const noPlugin = await writeVersion(versions, "0.9.0", { plugin: false });
    await writeVersion(versions, "0.4.9");
    await rm(old.base, { recursive: true });
    assert.equal(findNewerPluginApp(old.app), other.app, "0.4.10 is newer than 0.4.9 (numbers, not text); a folder that is not a plug-in does not count");
    assert.equal(noPlugin.app.includes("0.9.0"), true);
    assert.equal(findNewerPluginApp(null), null);
    assert.equal(findNewerPluginApp(path.join(dir, "nothing", "a", "b", "c")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function hostFor({ pluginApp, alwaysReady, clock, graceMs = 5 * 60 * 1000 }) {
  const events = [];
  const host = createPluginHost({
    env: { NODE_ENV: "test", AGENT_OS_PLUGIN_APP: pluginApp },
    platform: "darwin",
    getPort: () => 4321,
    now: () => clock.t,
    exit: () => events.push("exit"),
    idleMs: 30 * 60 * 1000,
    removalGraceMs: graceMs,
    wait: async () => {},
    alwaysReady: alwaysReady && {
      isOn: async () => alwaysReady.on,
      turnOff: async () => {
        events.push("turnOff");
        alwaysReady.on = false;
      },
      findNewer: (appDir) => {
        events.push(`findNewer ${path.basename(path.dirname(path.dirname(appDir)))}`);
        return alwaysReady.newer ?? null;
      },
      remember: async (appDir) => events.push(`remember ${path.basename(path.dirname(path.dirname(appDir)))}`)
    }
  });
  return { host, events };
}

test("host, always ready on: it never ends for being idle; off again, the normal idle ending is back", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const v = await writeVersion(path.join(dir, "versions"), "0.4.3");
    const clock = { t: 1_000_000 };
    const state = { on: true };
    const { host, events } = hostFor({ pluginApp: v.app, alwaysReady: state, clock });
    clock.t += 5 * 60 * 60 * 1000;
    assert.equal(await host.tick(), "ok");
    assert.deepEqual(events, []);
    state.on = false;
    assert.equal(await host.tick(), "idle");
    assert.deepEqual(events, ["exit"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host, always ready on: a newer version beside the vanished folder means updated: nothing ends, nothing is removed, the new folder is remembered", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const versions = path.join(dir, "versions");
    const old = await writeVersion(versions, "0.4.3");
    const clock = { t: 1_000_000 };
    const state = { on: true, newer: null };
    const { host, events } = hostFor({ pluginApp: old.app, alwaysReady: state, clock });
    await rm(old.base, { recursive: true });
    state.newer = (await writeVersion(versions, "0.4.4")).app;
    assert.equal(await host.tick(), "ok");
    assert.deepEqual(events, ["findNewer 0.4.3", "remember 0.4.4"]);
    // Looking again: the folder it watches now is the new one, which is there.
    events.length = 0;
    assert.equal(await host.tick(), "ok");
    assert.deepEqual(events, []);
    assert.equal(state.on, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host, always ready on: a folder that stays gone is a removal only after a while, and the start files go before it ends", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const old = await writeVersion(path.join(dir, "versions"), "0.4.3");
    const clock = { t: 1_000_000 };
    const state = { on: true, newer: null };
    const { host, events } = hostFor({ pluginApp: old.app, alwaysReady: state, clock });
    await rm(old.base, { recursive: true });
    assert.equal(await host.tick(), "ok", "just gone: an update may be on its way");
    clock.t += 4 * 60 * 1000;
    assert.equal(await host.tick(), "ok");
    assert.equal(events.includes("exit") || events.includes("turnOff"), false);
    clock.t += 2 * 60 * 1000;
    assert.equal(await host.tick(), "plugin_removed");
    assert.deepEqual(events.filter((e) => e === "turnOff" || e === "exit"), ["turnOff", "exit"], "the entry and starter go first");
    assert.equal(state.on, false);

    // The folder comes back in time: the clock starts again.
    const again = await writeVersion(path.join(dir, "versions"), "0.4.3");
    const second = hostFor({ pluginApp: again.app, alwaysReady: { on: true }, clock });
    await rm(again.base, { recursive: true });
    assert.equal(await second.host.tick(), "ok");
    await writeVersion(path.join(dir, "versions"), "0.4.3");
    clock.t += 10 * 60 * 1000;
    assert.equal(await second.host.tick(), "ok");
    assert.equal(second.events.includes("exit"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// What Claude Code leaves behind after `claude plugin uninstall` / `update`: the folder stays, with an empty marker file.
const mark = (version) => writeFile(path.join(version.base, ".orphaned_at"), "");

test("a version marked as left behind is not a newer version; unmarked ones still are", skip, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-versions-"));
  try {
    const versions = path.join(dir, "agent-os");
    const old = await writeVersion(versions, "0.4.3");
    const marked = await writeVersion(versions, "0.4.9");
    await mark(marked);
    assert.equal(findNewerPluginApp(old.app), null, "an uninstall with two marked versions finds nothing");
    const fresh = await writeVersion(versions, "0.4.4");
    assert.equal(findNewerPluginApp(old.app), fresh.app, "an update finds the new one, not the marked one beside it");
    await rm(path.join(marked.base, ".orphaned_at"));
    assert.equal(findNewerPluginApp(old.app), marked.app, "reinstalled: the marker is gone, so it counts again");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host, always ready on, marker: an uninstall is a removal after the grace time (entry and starter first); busy is never cut off", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const old = await writeVersion(path.join(dir, "versions"), "0.4.3");
    const clock = { t: 1_000_000 };
    const state = { on: true };
    const events = [];
    const busy = { now: true };
    const host = createPluginHost({
      env: { NODE_ENV: "test", AGENT_OS_PLUGIN_APP: old.app },
      platform: "darwin",
      getPort: () => 1,
      now: () => clock.t,
      exit: () => events.push("exit"),
      removalGraceMs: 5 * 60 * 1000,
      probes: { tasks: async () => busy.now },
      alwaysReady: { isOn: async () => state.on, turnOff: async () => { events.push("turnOff"); state.on = false; }, findNewer: findNewerPluginApp, remember: async () => {} }
    });
    assert.equal(await host.tick(), "busy");
    await mark(old); // uninstalled: the folder stays, only the marker is new
    clock.t += 10 * 60 * 1000;
    assert.equal(await host.tick(), "busy", "a working task is never cut off");
    busy.now = false;
    assert.equal(await host.tick(), "ok", "just marked: it must stay so for the grace time");
    clock.t += 6 * 60 * 1000;
    assert.equal(await host.tick(), "plugin_removed");
    assert.deepEqual(events, ["turnOff", "exit"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host, always ready on, marker: an update (old marked, new beside it) moves over and removes nothing; reinstalling counts as there", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const versions = path.join(dir, "versions");
    const old = await writeVersion(versions, "0.4.3");
    const clock = { t: 1_000_000 };
    const state = { on: true };
    const events = [];
    const host = createPluginHost({
      env: { NODE_ENV: "test", AGENT_OS_PLUGIN_APP: old.app },
      platform: "darwin",
      getPort: () => 1,
      now: () => clock.t,
      exit: () => events.push("exit"),
      removalGraceMs: 0,
      alwaysReady: { isOn: async () => state.on, turnOff: async () => events.push("turnOff"), findNewer: findNewerPluginApp, remember: async (a) => events.push(`remember ${path.basename(path.dirname(path.dirname(a)))}`) }
    });
    await mark(old);
    const next = await writeVersion(versions, "0.4.4");
    assert.equal(await host.tick(), "ok");
    assert.deepEqual(events, ["remember 0.4.4"]);
    events.length = 0;
    clock.t += 60 * 60 * 1000;
    assert.equal(await host.tick(), "ok", "it now watches the new version");
    assert.deepEqual(events, []);

    // Reinstalled: a marked version whose marker is gone again is simply there.
    await mark(next);
    const other = hostFor({ pluginApp: next.app, alwaysReady: { on: true, newer: null }, clock });
    assert.equal(await other.host.tick(), "ok", "marked: the grace time starts");
    await rm(path.join(next.base, ".orphaned_at"));
    clock.t += 10 * 60 * 1000;
    assert.equal(await other.host.tick(), "ok");
    assert.equal(other.events.includes("exit"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host: a marker in a folder that is not a plug-in version is ignored", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const v = await writeVersion(path.join(dir, "versions"), "0.4.3", { plugin: false });
    await mark(v);
    const clock = { t: 1_000_000 };
    const { host, events } = hostFor({ pluginApp: v.app, alwaysReady: { on: true, newer: null }, clock });
    clock.t += 60 * 60 * 1000;
    assert.equal(await host.tick(), "ok");
    assert.deepEqual(events, [], "nothing is looked for, nothing ends");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host: busy work is never cut off, another Agent OS taking over still ends it, and with it off a vanished folder still ends at once as before", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const old = await writeVersion(path.join(dir, "versions"), "0.4.3");
    await rm(old.base, { recursive: true });
    const clock = { t: 1_000_000 };
    // busy, with it on
    const busyState = { on: true };
    const events = [];
    const busyHost = createPluginHost({
      env: { NODE_ENV: "test", AGENT_OS_PLUGIN_APP: old.app },
      platform: "darwin",
      getPort: () => 1,
      now: () => clock.t,
      exit: () => events.push("exit"),
      removalGraceMs: 0,
      probes: { tasks: async () => true },
      alwaysReady: { isOn: async () => busyState.on, turnOff: async () => events.push("turnOff"), findNewer: () => null, remember: async () => {} }
    });
    assert.equal(await busyHost.tick(), "busy");
    assert.deepEqual(events, []);
    // another Agent OS owns the connection file now: it ends although "always ready" is on
    const taken = await writeVersion(path.join(dir, "taken"), "0.4.3");
    const connection = path.join(dir, "mcp-connection.json");
    await writeFile(connection, JSON.stringify({ pid: process.pid + 1 }));
    const takenEvents = [];
    const takenHost = createPluginHost({
      env: { NODE_ENV: "test", AGENT_OS_PLUGIN_APP: taken.app },
      platform: "darwin",
      getPort: () => 1,
      now: () => clock.t,
      exit: () => takenEvents.push("exit"),
      connectionFilePath: () => connection,
      alwaysReady: { isOn: async () => true, turnOff: async () => takenEvents.push("turnOff"), findNewer: () => null, remember: async () => {} }
    });
    assert.equal(await takenHost.tick(), "taken_over");
    assert.deepEqual(takenEvents, ["exit"], "the start files stay: the next login starts a server again, which looks first");
    // off: the old behaviour, at once
    const off = hostFor({ pluginApp: old.app, alwaysReady: null, clock });
    assert.equal(await off.host.tick(), "plugin_removed");
    assert.deepEqual(off.events, ["exit"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- the starter, run the way the Mac runs it ------------------------------------------------------------------------

let bundleText = null;

async function plugInWorld() {
  bundleText ||= await bundleMcpStdio();
  const world = await makeWorld();
  const versions = path.join(world.dir, "plugins", "agent-os");
  const addVersion = async (version) => {
    const v = await writeVersion(versions, version);
    await writeFile(path.join(v.server, "agent-os-mcp.mjs"), bundleText);
    // The real server bundle carries the same program next to server.mjs (scripts/build-server-bundle.mjs), so a private copy has it too.
    await writeFile(path.join(v.app, "agent-os-mcp.mjs"), bundleText);
    return v;
  };
  const first = await addVersion("0.4.3");
  world.versions = versions;
  world.addVersion = addVersion;
  world.first = first;
  world.ar = world.make({ pluginApp: first.app });
  world.starts = async () => {
    try {
      return (await readFile(path.join(world.data, "starts.log"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  world.connectionAnswers = () => existsSync(path.join(world.data, "mcp-connection.json"));
  world.starter = path.join(world.folder, "start.mjs");
  // What the Mac does at login: run the Node with the starter, with a small clean environment, and look at what it says.
  world.runStarter = () =>
    new Promise((resolve) => {
      execFile(process.execPath, [world.starter], { env: { PATH: "/usr/bin:/bin", HOME: world.fakeHome }, timeout: 90000 }, (error, stdout, stderr) =>
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })
      );
    });
  const baseCleanup = world.cleanup;
  world.cleanup = async () => {
    for (const start of await world.starts()) {
      try {
        process.kill(start.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await baseCleanup();
  };
  world.killServers = async () => {
    for (const start of await world.starts()) {
      try {
        process.kill(start.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(path.join(world.data, "mcp-connection.json"), { force: true });
    await rm(path.join(world.data, "plugin-start.lock"), { force: true });
  };
  return world;
}

test("starter: at login it starts ONE server, says nothing, and a second and a third start (also at the same time) start no more", skip, async () => {
  const world = await plugInWorld();
  try {
    assert.equal((await world.ar.enable()).ok, true);
    const first = await world.runStarter();
    assert.deepEqual({ code: first.code, stdout: first.stdout, stderr: first.stderr }, { code: 0, stdout: "", stderr: "" });
    await waitFor(() => world.connectionAnswers());
    const started = await world.starts();
    assert.equal(started.length, 1);
    assert.equal(started[0].env.startedBy, "plugin");
    assert.equal(started[0].env.pluginApp, world.first.app, "the server watches the plug-in folder");
    assert.equal(path.dirname(path.dirname(started[0].script)), path.join(world.data, "plugin-app"), "it runs from the private copy");
    assert.deepEqual(started[0].secretNames, []);

    // Two more at once: nobody starts another.
    const [second, third] = await Promise.all([world.runStarter(), world.runStarter()]);
    assert.deepEqual([second.code, second.stdout, second.stderr, third.code, third.stdout, third.stderr], [0, "", "", 0, "", ""]);
    assert.equal((await world.starts()).length, 1);
    assert.equal((await readdir(path.join(world.data, "plugin-app"))).length, 1, "one private copy only");
  } finally {
    await world.cleanup();
  }
});

test("starter: two starters at the very same moment on a fresh data folder still start one server", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    const results = await Promise.all([world.runStarter(), world.runStarter(), world.runStarter()]);
    assert.deepEqual(results.map((r) => r.code), [0, 0, 0]);
    await waitFor(() => world.connectionAnswers());
    assert.equal((await world.starts()).length, 1);
  } finally {
    await world.cleanup();
  }
});

test("starter: the plug-in was UPDATED meanwhile: it starts from the new version beside the old folder and remembers it", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    await rm(world.first.base, { recursive: true });
    const next = await world.addVersion("0.4.4");
    const run = await world.runStarter();
    assert.equal(run.code, 0);
    await waitFor(() => world.connectionAnswers());
    const started = await world.starts();
    assert.equal(started.length, 1);
    assert.equal(started[0].version, "0.4.4");
    assert.equal(JSON.parse(await readFile(path.join(world.folder, "plugin.json"), "utf8")).pluginApp, next.app);
    assert.equal(existsSync(world.plist), true, "an update removes nothing");
  } finally {
    await world.cleanup();
  }
});

test("starter: the plug-in was UPDATED and Claude Code only marked the old folder: it starts from the new version", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    await writeFile(path.join(world.first.base, ".orphaned_at"), "");
    const next = await world.addVersion("0.4.4");
    const run = await world.runStarter();
    assert.equal(run.code, 0);
    await waitFor(() => world.connectionAnswers());
    const started = await world.starts();
    assert.equal(started.length, 1);
    assert.equal(started[0].version, "0.4.4");
    assert.equal(JSON.parse(await readFile(path.join(world.folder, "plugin.json"), "utf8")).pluginApp, next.app);
    assert.equal(existsSync(world.plist), true, "an update removes nothing");
  } finally {
    await world.cleanup();
  }
});

test("starter: the plug-in was uninstalled (folder marked, nothing else): it starts nothing and takes its own files away", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    await writeFile(path.join(world.first.base, ".orphaned_at"), "");
    const run = await world.runStarter();
    assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(await world.starts(), []);
    assert.equal(existsSync(world.plist), false);
    assert.equal(existsSync(world.folder), false);
  } finally {
    await world.cleanup();
  }
});

test("starter: the remembered folder and any newer one are gone: the newest private copy still starts it, and it makes no second copy", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    await world.runStarter();
    await waitFor(() => world.connectionAnswers());
    const copies = await readdir(path.join(world.data, "plugin-app"));
    assert.equal(copies.length, 1);
    await world.killServers();
    await rm(world.first.base, { recursive: true });

    const run = await world.runStarter();
    assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 0, stdout: "", stderr: "" });
    await waitFor(() => world.connectionAnswers());
    const started = await world.starts();
    assert.equal(started.length, 2);
    assert.equal(path.dirname(started[1].script), path.join(world.data, "plugin-app", copies[0]));
    assert.deepEqual(await readdir(path.join(world.data, "plugin-app")), copies);
    // The server is told to watch the plug-in folder that was remembered (it is gone, so it will clean up by itself).
    assert.equal(started[1].env.pluginApp, world.first.app);
    assert.equal(existsSync(world.plist), true, "the starter itself removes nothing while it can still start a server");
  } finally {
    await world.cleanup();
  }
});

test("starter: nothing at all is left to start from: it takes its own files and entry away and says nothing", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    await rm(world.first.base, { recursive: true });
    const before = (await world.launch.calls()).length;
    const run = await world.runStarter();
    assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(await left(world), [false, false]);
    assert.equal((await world.starts()).length, 0);
    assert.deepEqual((await world.launch.calls()).slice(before), [`bootout gui/501/${LABEL}`]);
  } finally {
    await world.cleanup();
  }
});

test("starter: the desktop app (or anything answering) is already there: nothing is started", skip, async () => {
  const world = await plugInWorld();
  try {
    await world.ar.enable();
    await world.runStarter();
    await waitFor(() => world.connectionAnswers());
    assert.equal((await world.starts()).length, 1);
    await writeFile(path.join(world.data, "as-app"), "");
    const run = await world.runStarter();
    assert.equal(run.code, 0);
    assert.equal((await world.starts()).length, 1);
  } finally {
    await world.cleanup();
  }
});

test("the plist and the starter are valid: plutil accepts the entry, and node accepts the starter", skip, async () => {
  const world = await makeWorld();
  try {
    await world.make().enable();
    await new Promise((resolve, reject) => execFile(process.execPath, ["--check", path.join(world.folder, "start.mjs")], (error) => (error ? reject(error) : resolve())));
    if (existsSync("/usr/bin/plutil")) {
      await new Promise((resolve, reject) => execFile("/usr/bin/plutil", ["-lint", world.plist], (error, out) => (error ? reject(new Error(out)) : resolve())));
    }
    assert.match(plistText({ node: "/a & b/<node>", starter: "/x" }), /\/a &amp; b\/&lt;node&gt;/);
  } finally {
    await world.cleanup();
  }
});

// ---- the same address and key after every restart ---------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startRealServer(home, doorPort) {
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    AGENT_OS_HOME: home,
    HOME: home,
    USERPROFILE: home,
    AGENT_OS_TOKEN: "test-always-ready-token",
    AGENT_OS_KEYSTORE: "file",
    AGENT_OS_NO_BROWSER: "1",
    HERMES_AGENT_OS_SCHEDULER: "0",
    AGENT_OS_MCP_PORT: String(doorPort),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin"
  };
  for (const name of ["HERMES_HOME", "DEMO_PUBLIC", "HERMES_AGENT_OS_PUBLIC_MODE", "HERMES_AGENT_OS_REQUIRE_AUTH", "AGENT_OS_LIVE_CHAT", "AGENT_OS_STARTED_BY"]) delete env[name];
  const child = spawn(process.execPath, ["server/index.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  await waitFor(
    async () => {
      if (child.exitCode != null) throw new Error(`server exited early (${child.exitCode}):\n${logs.slice(-1500)}`);
      try {
        return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
      } catch {
        return false;
      }
    },
    { timeoutMs: 30000, intervalMs: 200 }
  );
  const api = async (method, urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method, headers: { "x-agent-os-token": "test-always-ready-token", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const stop = async () => {
    if (child.exitCode != null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  };
  return { port, api, stop, logs: () => logs };
}

const callDoor = async (doorPort, key) => {
  const res = await fetch(`http://127.0.0.1:${doorPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
  });
  await res.text();
  return res.status;
};

test("the fixed address and the key are the same after a restart: the real server twice on one data folder, on a test port", skip, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-door-twice-"));
  const doorPort = await freePort();
  assert.notEqual(doorPort, 47329);
  let server = null;
  try {
    server = await startRealServer(home, doorPort);
    const made = await server.api("POST", "/api/mcp-access/key");
    assert.equal(made.status, 200);
    const key = made.body.key;
    assert.match(key, /\S{20,}/);
    const firstStatus = (await server.api("GET", "/api/mcp-access")).body;
    assert.equal(firstStatus.door.url, `http://127.0.0.1:${doorPort}/mcp`);
    assert.equal(await callDoor(doorPort, key), 200);
    // Not available in a test run, and said so (the switch's address works on the real server).
    assert.deepEqual((await server.api("GET", "/api/always-ready")).body, { available: false, reason: "not_plugin", on: false, problem: null });
    assert.equal(server.logs().includes(key), false, "the key never reaches the server's output");
    await server.stop();

    server = await startRealServer(home, doorPort);
    // The door opens a moment after the server listens: wait for it, not a fixed time.
    const secondStatus = await waitFor(async () => {
      const body = (await server.api("GET", "/api/mcp-access")).body;
      return body?.door?.state === "listening" ? body : null;
    }, { timeoutMs: 30000, intervalMs: 100 });
    assert.equal(secondStatus.keySet, true);
    assert.equal(secondStatus.keyCreatedAt, firstStatus.keyCreatedAt, "the key was not replaced");
    assert.equal(secondStatus.door.url, firstStatus.door.url, "the same fixed address");
    assert.equal(await callDoor(doorPort, key), 200, "the key from before the restart still opens the door");
    assert.equal(await callDoor(doorPort, `${key}x`), 401);
    assert.equal(server.logs().includes(key), false);
  } finally {
    await server?.stop();
    await rm(home, { recursive: true, force: true });
  }
});

// ---- the page's words and rules ----------------------------------------------------------------------------------------

test("the switch's words and rules (src/ui/alwaysReadyShared.ts)", async () => {
  const shared = await import("../src/ui/alwaysReadyShared.ts");
  assert.equal(shared.ALWAYS_READY_LABEL, "Always ready");
  assert.equal(
    shared.ALWAYS_READY_HELP,
    "Agent OS starts with this Mac and stays on, so apps that can't start it (such as LoopBay) always reach it. Off: it starts when Claude Code, Codex or Cursor needs it."
  );
  assert.equal(shared.usableAlwaysReady({ available: true, on: false, problem: null }), true);
  for (const bad of [null, undefined, "x", 5, [], {}, { available: "yes", on: false }, { available: true }]) assert.equal(shared.usableAlwaysReady(bad), false);
  // Not available (an older server, Linux, the desktop app): the block is not shown.
  assert.equal(shared.alwaysReadyShown(null), false);
  assert.equal(shared.alwaysReadyShown({ available: false, on: false, problem: null }), false);
  assert.equal(shared.alwaysReadyShown({ available: true, on: false, problem: null }), true);
  // A sentence only for an entry that is there.
  assert.equal(shared.alwaysReadyProblem({ available: true, on: false, problem: "x" }), null);
  assert.equal(shared.alwaysReadyProblem({ available: true, on: true, problem: "The Mac says no." }), "The Mac says no.");
  assert.equal(shared.alwaysReadyProblem({ available: true, on: true, problem: null }), null);
});
