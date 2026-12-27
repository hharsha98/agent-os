// The server the plug-in starts (server/runtime/plugin-host.js, and the one-time page address in local-session.js):
// opening the page, the notification, ending by itself, and the address that works once. Nothing real is opened:
// every opener, notifier and exit is a fake.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import http from "node:http";
import express from "express";

import {
  OPEN_NONCE_PATTERN,
  OPEN_TTL_MS,
  PAGE_KEY_HEADER,
  claimOpenHandler,
  consumeOpenNonce,
  cookieNameFor,
  cookieSecret,
  hostAllowlistMiddleware,
  localSessionGate,
  newOpenPath,
  openAddressHandler,
  originCheckMiddleware,
  pageKey,
  requestIsFromWindow
} from "../server/runtime/local-session.js";
import { localConnectIsUndecided, setMcpLocalConnect } from "../server/runtime/mcp-access.js";
import { WAITING_NOTICE, createPluginHost, noteMcpCall, notePageSeen } from "../server/runtime/plugin-host.js";

const MINUTE = 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeRun(log) {
  return (command, args, _options, callback) => {
    log.push({ command, args });
    callback?.(null);
    return { unref() {} };
  };
}

function hostOn({ env = {}, probes = {}, clock = { t: 1_000_000 }, ...rest } = {}) {
  const waits = [];
  const runs = [];
  const exits = [];
  const host = createPluginHost({
    env: { NODE_ENV: "test", AGENT_OS_OPEN_COMMAND: "/fake/open", AGENT_OS_NOTIFY_COMMAND: "/fake/notify", ...env },
    platform: "darwin",
    getPort: () => 4321,
    now: () => clock.t,
    run: fakeRun(runs),
    exit: () => exits.push(clock.t),
    probes,
    wait: async (ms) => waits.push(ms),
    ...rest
  });
  return { host, runs, exits, clock, waits };
}

test("a question that waits with no page open: the page is opened once, at a new one-time address, and at most once a minute", async () => {
  const { host, runs, clock } = hostOn();
  notePageSeen(0);
  await host.onQuestion();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].command, "/fake/open");
  assert.equal(runs[0].args.length, 1);
  assert.match(runs[0].args[0], /^http:\/\/127\.0\.0\.1:4321\/open\/[a-f0-9]{64}$/);
  clock.t += 30 * 1000;
  await host.onQuestion();
  assert.equal(runs.length, 1, "not twice within a minute");
  clock.t += 31 * 1000;
  await host.onQuestion();
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0].args[0], runs[1].args[0], "every address is new");
});

test("a question that waits while a page is open: only the fixed notification, with no task text, and no browser", async () => {
  const { host, runs, clock } = hostOn();
  notePageSeen(clock.t - 2000);
  await host.onQuestion();
  assert.deepEqual(runs, [{ command: "/fake/notify", args: [WAITING_NOTICE] }]);
  assert.equal(WAITING_NOTICE, "A question is waiting in Agent OS");
  // the page was last seen 7 seconds ago: it is not looking any more
  notePageSeen(clock.t - 7000);
  runs.length = 0;
  await host.onQuestion();
  assert.equal(runs[0].command, "/fake/open");
});

test("in a test run only a fake opener may be used, and on a system with no notification nothing is shown", async () => {
  const noFake = hostOn({ env: { AGENT_OS_OPEN_COMMAND: "", AGENT_OS_NOTIFY_COMMAND: "" } });
  notePageSeen(0);
  assert.deepEqual(await noFake.host.openPage({ explicit: true }), { opened: false, reason: "no_opener" });
  assert.equal(noFake.runs.length, 0);
  const linux = createPluginHost({ env: { NODE_ENV: "test" }, platform: "linux", getPort: () => 1, run: () => assert.fail("must not run") });
  assert.equal(await linux.notify(), false);
  // outside a test run the system's own opener is used (the fake run records it; nothing is opened)
  for (const [platform, command] of [["darwin", "/usr/bin/open"], ["linux", "xdg-open"], ["win32", "rundll32"]]) {
    const runs = [];
    const host = createPluginHost({ env: {}, platform, getPort: () => 4321, run: fakeRun(runs) });
    assert.equal((await host.openPage({ explicit: true })).opened, true);
    assert.equal(runs[0].command, command);
    assert.match(runs[0].args.at(-1), /^http:\/\/127\.0\.0\.1:4321\/open\/[a-f0-9]{64}$/);
  }
  const mac = [];
  await createPluginHost({ env: {}, platform: "darwin", getPort: () => 1, run: fakeRun(mac) }).notify();
  assert.equal(mac[0].command, "/usr/bin/osascript");
  assert.ok(mac[0].args[1].includes(WAITING_NOTICE));
});

test("the one-time address: 32 random bytes, good once and for 60 seconds", () => {
  const first = newOpenPath(1000);
  const second = newOpenPath(1000);
  assert.match(first, /^\/open\/[a-f0-9]{64}$/);
  assert.notEqual(first, second);
  const nonce = first.slice("/open/".length);
  assert.ok(OPEN_NONCE_PATTERN.test(nonce));
  assert.equal(consumeOpenNonce(nonce, 1000 + 1000), true);
  assert.equal(consumeOpenNonce(nonce, 1000 + 1001), false, "used once");
  const late = newOpenPath(5000).slice(6);
  assert.equal(consumeOpenNonce(late, 5000 + OPEN_TTL_MS), false, "after 60 seconds");
  assert.equal(OPEN_TTL_MS, 60000);
  assert.equal(consumeOpenNonce("a".repeat(64)), false);
  assert.equal(consumeOpenNonce("../../etc"), false);
});

// A little Agent OS: the same checks, the same handlers, and one protected address.
async function pageApp() {
  const app = express();
  let port = 0;
  app.use(hostAllowlistMiddleware());
  app.use(originCheckMiddleware());
  app.use(express.json());
  app.use(localSessionGate(() => port));
  app.get("/open/:nonce", openAddressHandler(() => port));
  app.post("/api/session/claim-open", claimOpenHandler(() => port));
  app.get("/api/private", (req, res) => res.json({ ok: true, window: requestIsFromWindow(req, () => port) }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  return {
    port,
    url: (p) => `http://127.0.0.1:${port}${p}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

const cookiesOf = (res) => res.headers.getSetCookie().map((line) => line.split(";")[0]);

test("/open/<nonce>: sets the session cookie, redirects to /, works once; the page key comes only against its one-time ticket", async () => {
  const app = await pageApp();
  try {
    const nonce = newOpenPath().slice(6);
    const res = await fetch(app.url(`/open/${nonce}`), { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const cookies = cookiesOf(res);
    assert.ok(cookies.some((c) => c.startsWith(`${cookieNameFor(app.port)}=`)));
    const flags = res.headers.getSetCookie().join("\n");
    assert.match(flags, /HttpOnly/);
    assert.match(flags, /SameSite=Strict/);
    // a second use of the same address: nothing
    assert.equal((await fetch(app.url(`/open/${nonce}`), { redirect: "manual" })).status, 404);
    // the cookie alone is not the page: the page key is missing
    const cookieHeader = cookies.join("; ");
    const alone = await fetch(app.url("/api/private"), { headers: { cookie: cookieHeader } });
    assert.equal(alone.status, 401, "a cookie without the page key passes nothing");
    // the ticket gives the page key once
    const claim = await fetch(app.url("/api/session/claim-open"), { method: "POST", headers: { cookie: cookieHeader, "content-type": "application/json" }, body: "{}" });
    assert.equal(claim.status, 200);
    const body = await claim.json();
    assert.equal(body.pageKey, pageKey);
    const again = await fetch(app.url("/api/session/claim-open"), { method: "POST", headers: { cookie: cookieHeader, "content-type": "application/json" }, body: "{}" });
    assert.equal(again.status, 401);
    // with the cookie AND the key the page is the window
    const window = await (await fetch(app.url("/api/private"), { headers: { cookie: `${cookieNameFor(app.port)}=${cookieSecret}`, [PAGE_KEY_HEADER]: body.pageKey } })).json();
    assert.deepEqual(window, { ok: true, window: true });
  } finally {
    await app.close();
  }
});

test("/open and claim-open are behind the Host and Origin checks, and a wrong or expired address is a plain 404", async () => {
  const app = await pageApp();
  try {
    const nonce = newOpenPath().slice(6);
    // (fetch cannot set a Host header, so this goes through node:http)
    const wrongHost = await new Promise((resolve, reject) =>
      http.get({ host: "127.0.0.1", port: app.port, path: `/open/${nonce}`, headers: { host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject)
    );
    assert.equal(wrongHost, 403);
    assert.equal(consumeOpenNonce(nonce), true, "the refused request did not use it up (consumed here instead)");
    const wrongOrigin = await fetch(app.url("/api/session/claim-open"), { method: "POST", headers: { origin: "http://127.0.0.1:1", "content-type": "application/json" }, body: "{}" });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await fetch(app.url(`/open/${"0".repeat(64)}`), { redirect: "manual" })).status, 404);
    assert.equal((await fetch(app.url("/open/not-a-nonce"), { redirect: "manual" })).status, 404);
    assert.equal((await fetch(app.url("/api/session/claim-open"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  } finally {
    await app.close();
  }
});

// ---- ending by itself ------------------------------------------------------------------------------------------------------

test("it ends after 30 minutes with nothing going on, and not before; a page, an MCP call or any work keeps it", async () => {
  const state = { busy: false };
  const { host, exits, clock } = hostOn({ probes: { tasks: async () => state.busy } });
  noteMcpCall(0);
  notePageSeen(0);
  clock.t += 29 * MINUTE;
  assert.equal(await host.tick(), "ok");
  clock.t += 2 * MINUTE;
  state.busy = true;
  assert.equal(await host.tick(), "busy", "a waiting or working task keeps it, however old");
  assert.equal(exits.length, 0);
  state.busy = false;
  noteMcpCall(clock.t);
  notePageSeen(clock.t - 20 * MINUTE);
  clock.t += 29 * MINUTE;
  assert.equal(await host.tick(), "ok", "the last MCP call was 29 minutes ago");
  noteMcpCall(clock.t);
  clock.t += 29 * MINUTE;
  assert.equal(await host.tick(), "ok", "a new call restarts the 30 minutes");
  clock.t += 2 * MINUTE;
  assert.equal(await host.tick(), "idle");
  assert.equal(exits.length, 1);
});

test("each kind of work keeps it alive: runs, live sessions and a setup job", async () => {
  for (const name of ["runs", "sessions", "setup"]) {
    const { host, exits, clock } = hostOn({ probes: { [name]: async () => true } });
    clock.t += 3 * 60 * MINUTE;
    assert.equal(await host.tick(), "busy", name);
    assert.equal(exits.length, 0);
  }
  // a probe that cannot answer counts as busy: nothing is cut off on a guess
  const { host, clock } = hostOn({ probes: { tasks: async () => { throw new Error("x"); } } });
  clock.t += 3 * 60 * MINUTE;
  assert.equal(await host.tick(), "busy");
});

test("when the plug-in's folder is gone it ends once idle, after taking away its own connection file, lock and copy", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const origin = path.join(home, "plugin-folder", "server", "app");
    await mkdir(origin, { recursive: true });
    await writeFile(path.join(origin, "server.mjs"), "x");
    const copy = path.join(home, "plugin-app", "0.4.3-abc");
    await mkdir(path.join(copy, "web"), { recursive: true });
    const removed = [];
    const state = { busy: true };
    const { host, exits } = hostOn({
      env: { AGENT_OS_PLUGIN_APP: origin, AGENT_OS_STATIC_DIR: path.join(copy, "web") },
      probes: { tasks: async () => state.busy },
      connectionFile: { remove: async () => removed.push("connection file") }
    });
    assert.equal(await host.tick(), "busy");
    await rm(path.join(home, "plugin-folder"), { recursive: true, force: true });
    assert.equal(await host.tick(), "busy", "gone, but a task still works: it is not cut off");
    assert.equal(exits.length, 0);
    state.busy = false;
    assert.equal(await host.tick(), "plugin_removed");
    assert.deepEqual(removed, ["connection file"], "its connection file goes first");
    assert.equal(exits.length, 1);
    assert.equal(host.refusal().error, "agent_os_closing", "and it takes no new task meanwhile");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Claude Code marks a removed plug-in version with .orphaned_at: it ends once idle; busy or in use is not cut off; a marker without the plug-in's shape is ignored; marker gone again means there", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const version = path.join(home, "agent-os", "0.4.3");
    const origin = path.join(version, "server", "app");
    await mkdir(origin, { recursive: true });
    await mkdir(path.join(version, ".claude-plugin"), { recursive: true });
    await writeFile(path.join(origin, "server.mjs"), "x");
    await writeFile(path.join(version, ".claude-plugin", "plugin.json"), "{}");
    const removed = [];
    // marker, but the folder is not a plug-in version (no plugin.json): ignored
    await rm(path.join(version, ".claude-plugin"), { recursive: true });
    await writeFile(path.join(version, ".orphaned_at"), "");
    const fresh = hostOn({ env: { AGENT_OS_PLUGIN_APP: origin }, probes: { tasks: async () => false } });
    fresh.clock.t += 5 * MINUTE;
    assert.equal(await fresh.host.tick(), "ok", "ignored");
    // with the plug-in's shape the marker counts; the marker removed again means it is there
    await mkdir(path.join(version, ".claude-plugin"), { recursive: true });
    await writeFile(path.join(version, ".claude-plugin", "plugin.json"), "{}");
    await rm(path.join(version, ".orphaned_at"));
    assert.equal(await fresh.host.tick(), "ok", "reinstalled: there");
    await writeFile(path.join(version, ".orphaned_at"), "");
    const busy = { v: true };
    const b = hostOn({ env: { AGENT_OS_PLUGIN_APP: origin }, probes: { tasks: async () => busy.v }, connectionFile: { remove: async () => removed.push("cf") } });
    assert.equal(await b.host.tick(), "busy", "uninstalled but a task works: not cut off");
    assert.equal(b.exits.length, 0);
    busy.v = false;
    // a page or a chat call a moment ago: a chat that is still open may have started this server; it is not ended under it
    notePageSeen(b.clock.t - 10 * 1000);
    assert.equal(await b.host.tick(), "ok");
    assert.equal(b.exits.length, 0);
    b.clock.t += 3 * MINUTE;
    assert.equal(await b.host.tick(), "plugin_removed");
    assert.equal(b.exits.length, 1);
    assert.deepEqual(removed, ["cf"], "its connection file goes first");
  } finally {
    notePageSeen(0);
    await rm(home, { recursive: true, force: true });
  }
});

test("when the connection file belongs to another Agent OS it takes no new task and ends once idle, leaving that file alone", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  try {
    const file = path.join(home, "mcp-connection.json");
    const state = { busy: true };
    const removed = [];
    const { host, exits } = hostOn({ connectionFilePath: () => file, probes: { tasks: async () => state.busy }, connectionFile: { remove: async () => removed.push(1) } });
    assert.equal(host.refusal(), null);
    await writeFile(file, JSON.stringify({ version: 1, pid: process.pid }));
    assert.equal(await host.tick(), "busy");
    assert.equal(host.refusal(), null, "its own file: nothing changes");
    await writeFile(file, JSON.stringify({ version: 1, pid: process.pid + 1 }));
    assert.equal(await host.tick(), "busy");
    assert.equal(host.refusal().error, "agent_os_closing");
    assert.equal(exits.length, 0, "busy: not ended");
    state.busy = false;
    assert.equal(await host.tick(), "taken_over");
    assert.equal(exits.length, 1);
    assert.deepEqual(removed, [], "the other app's file is not touched");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a missing connection file (the switch was turned off) is not a take-over", async () => {
  const { host } = hostOn({ connectionFilePath: () => path.join(os.tmpdir(), "agent-os-does-not-exist.json") });
  assert.equal(await host.tick(), "ok");
  assert.equal(host.refusal(), null);
});

test("'Programs on this Mac': undecided on a new computer, and a person's off stays off", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-host-"));
  const saved = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    assert.equal(await localConnectIsUndecided(), true);
    await setMcpLocalConnect(true);
    assert.equal(await localConnectIsUndecided(), false);
    await setMcpLocalConnect(false);
    assert.equal(await localConnectIsUndecided(), false, "off by the person's hand is a decision: the plug-in's server does not turn it on again");
  } finally {
    if (saved === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});

test("a question waits 3 seconds first, and then opens the page only if it is still waiting and not shown in the chat", async () => {
  notePageSeen(0);
  const a = hostOn();
  await a.host.onQuestion("task_1");
  assert.deepEqual(a.waits, [3000]);
  assert.equal(a.runs.length, 1, "still waiting and not in the chat: opened");
  const answered = hostOn({ isStillWaiting: async () => false });
  await answered.host.onQuestion("task_1");
  assert.equal(answered.runs.length, 0, "answered in the meantime: nothing");
  const asked = [];
  const inChat = hostOn({ isShownInChat: (id) => (asked.push(id), true) });
  await inChat.host.onQuestion("task_2");
  assert.deepEqual(asked, ["task_2"]);
  assert.equal(inChat.runs.length, 0, "shown in the chat: no page and no notification");
  const plain = createPluginHost({ env: { NODE_ENV: "test", AGENT_OS_OPEN_COMMAND: "/fake/open" }, getPort: () => 1, run: fakeRun([]), wait: async () => {} });
  assert.equal(typeof plain.onQuestion, "function", "the two new inputs are optional");
});

test("a pairing that waits opens the page at once, still at most once a minute and at the one-time address", async () => {
  let listener = null;
  const { host, runs, clock } = hostOn({ onPairingWaiting: (fn) => (listener = fn) });
  assert.equal(typeof listener, "function");
  notePageSeen(0);
  listener();
  await sleep(20);
  assert.equal(runs.length, 1);
  assert.match(runs[0].args[0], /^http:\/\/127\.0\.0\.1:4321\/open\/[a-f0-9]{64}$/);
  clock.t += 20 * 1000;
  listener();
  await sleep(20);
  assert.equal(runs.length, 1, "not twice within a minute");
  clock.t += 41 * 1000;
  listener();
  await sleep(20);
  assert.equal(runs.length, 2);
  void host;
});

// ---- what the local key's ping says --------------------------------------------------------------------------------------

test("only the local key's ping carries who started the server, its version and whether it is busy; and only it can ask to open the page", async () => {
  const { createMcpRouter } = await import("../server/runtime/mcp/server.js");
  const { createMcpKey, setLocalKeyHash } = await import("../server/runtime/mcp-access.js");
  const { newLocalKey } = await import("../server/runtime/mcp/connection-file.js");
  const { RUNTIME_VERSION } = await import("../server/runtime/store.js");
  const crypto = await import("node:crypto");
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-ping-"));
  const saved = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  let server;
  try {
    await setMcpLocalConnect(true);
    const localKey = newLocalKey();
    setLocalKeyHash(crypto.createHash("sha256").update(localKey).digest("hex"));
    const { key: appKey } = await createMcpKey();
    const opens = [];
    const { host } = hostOn({ probes: { tasks: async () => true }, run: (command, args, _o, cb) => (opens.push(args[0]), cb(null), { unref() {} }) });
    const app = express();
    app.use("/mcp", createMcpRouter({ manager: {}, tasks: {} }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const ask = async (key, method) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method })
      });
      return (await res.json()).result;
    };
    const local = await ask(localKey, "ping");
    assert.deepEqual(local._meta["agent-os/server"], { version: RUNTIME_VERSION, startedBy: "plugin", busy: true });
    assert.deepEqual(await ask(appKey, "ping"), {}, "the other key learns nothing");
    assert.equal(await ask(appKey, "agent-os/open-page"), undefined, "the other key gets no result (method not found)");
    const opened = await ask(localKey, "agent-os/open-page");
    assert.equal(opened.opened, true);
    assert.equal(opens.length, 1);
    assert.match(opens[0], /\/open\/[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(opened).includes("/open/"), false, "the address is not in the answer");
    void host;
  } finally {
    server?.closeAllConnections?.();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    setLocalKeyHash(null);
    if (saved === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});
