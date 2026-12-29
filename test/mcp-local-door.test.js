// "Another app with a key": the fixed-port door (server/runtime/mcp/local-door.js), and the real server/index.js
// starting and stopping both ways in. Only /mcp is served; a foreign Host or Origin is refused; a taken port is
// reported, never replaced by another; the door follows the key. Every test uses its own temp AGENT_OS_HOME.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DOOR_PORT, createLocalDoor, doorSetting, isTestRun } from "../server/runtime/mcp/local-door.js";
import { createMcpKey, revokeMcpKey } from "../server/runtime/mcp-access.js";
import { FAKE_LOGIN_SHELL } from "./helpers/fake-agents.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const posixSkip = { skip: process.platform === "win32" ? "spawns the real server (POSIX paths)" : false };
const TOKEN = "test-door-token-789";
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-door-"));
  const names = ["AGENT_OS_HOME", "HERMES_AGENT_OS_REQUIRE_AUTH", "HERMES_AGENT_OS_PUBLIC_MODE", "DEMO_PUBLIC", "HERMES_AGENT_OS_DEMO_PUBLIC"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.AGENT_OS_HOME = home;
  try {
    return await fn(home);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

function rawRequest(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const refused = (port) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(true));
  });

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

// ---- what the settings say ------------------------------------------------------------------------------------------

test("the door's port: 47329 normally, AGENT_OS_MCP_PORT replaces it, off switches it off, a test run needs it asked for", () => {
  assert.equal(DOOR_PORT, 47329);
  assert.deepEqual(doorSetting({}), { enabled: true, port: 47329 });
  assert.deepEqual(doorSetting({ AGENT_OS_MCP_PORT: "51000" }), { enabled: true, port: 51000 });
  assert.deepEqual(doorSetting({ AGENT_OS_MCP_PORT: "0" }), { enabled: true, port: 0 });
  assert.deepEqual(doorSetting({ AGENT_OS_MCP_PORT: "off" }), { enabled: false, port: null });
  assert.deepEqual(doorSetting({ AGENT_OS_MCP_PORT: "OFF" }), { enabled: false, port: null });
  for (const bad of ["abc", "-1", "70000", "12.5", "1e3"]) assert.equal(doorSetting({ AGENT_OS_MCP_PORT: bad }).enabled, false, bad);
  // A test run (NODE_ENV=test, or a child of node:test) never opens the fixed port by itself.
  assert.deepEqual(doorSetting({ NODE_ENV: "test" }), { enabled: false, port: null });
  assert.deepEqual(doorSetting({ NODE_TEST_CONTEXT: "child-v8" }), { enabled: false, port: null });
  assert.deepEqual(doorSetting({ NODE_ENV: "test", AGENT_OS_MCP_PORT: "51000" }), { enabled: true, port: 51000 });
  assert.equal(isTestRun({ NODE_ENV: "production" }), false);
});

// ---- the door itself ---------------------------------------------------------------------------------------------------

test("no key: the door stays shut. A key opens it on 127.0.0.1, and revoking the key shuts it at once", async () => {
  await withHome(async () => {
    const door = createLocalDoor({ env: { AGENT_OS_MCP_PORT: "0" } });
    try {
      assert.deepEqual(await door.sync(), { state: "off", port: null, url: null });
      const { key } = await createMcpKey();
      const open = await door.sync();
      assert.equal(open.state, "listening");
      assert.ok(open.port > 0);
      assert.equal(open.url, `http://127.0.0.1:${open.port}/mcp`);
      const res = await rawRequest(open.port, "POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: INIT });
      assert.equal(res.status, 200, res.text);
      assert.equal(JSON.parse(res.text).result.serverInfo.name, "agent-os");
      await revokeMcpKey();
      const shut = await door.sync();
      assert.equal(shut.state, "off");
      assert.equal(shut.url, null);
      assert.equal(await refused(open.port), true, "nothing listens on the old port any more");
    } finally {
      await door.close();
    }
  });
});

test("the door serves ONLY /mcp: every other path answers 404 with no body, with or without the key", async () => {
  await withHome(async () => {
    const door = createLocalDoor({ env: { AGENT_OS_MCP_PORT: "0" } });
    try {
      const { key } = await createMcpKey();
      const { port } = await door.sync();
      const auth = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
      for (const urlPath of ["/", "/api/session", "/api/mcp-access", "/api/tasks", "/hooks/x", "/mcpx", "/mcp/x", "/mcp/../api", "/MCP", "/index.html", "/oauth/openrouter/callback"]) {
        for (const method of ["GET", "POST", "PUT", "DELETE"]) {
          for (const headers of [auth, {}]) {
            const res = await rawRequest(port, method, urlPath, { headers, body: method === "POST" || method === "PUT" ? INIT : undefined });
            assert.equal(res.status, 404, `${method} ${urlPath}`);
            assert.equal(res.text, "", `${method} ${urlPath} has no body`);
          }
        }
      }
      // And /mcp still needs the key.
      const noKey = await rawRequest(port, "POST", "/mcp", { headers: { "Content-Type": "application/json" }, body: INIT });
      assert.equal(noKey.status, 401);
    } finally {
      await door.close();
    }
  });
});

test("a foreign Host or a foreign Origin is refused before the key is looked at", async () => {
  await withHome(async () => {
    const door = createLocalDoor({ env: { AGENT_OS_MCP_PORT: "0" } });
    try {
      const { key } = await createMcpKey();
      const { port } = await door.sync();
      const authed = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
      let res = await rawRequest(port, "POST", "/mcp", { headers: { ...authed, Host: "evil.test" }, body: INIT });
      assert.equal(res.status, 403);
      assert.equal(JSON.parse(res.text).error, "host_not_allowed");
      for (const origin of ["http://evil.test", `http://127.0.0.1:${port + 1}`, "null"]) {
        for (const headers of [authed, { "Content-Type": "application/json" }]) {
          res = await rawRequest(port, "POST", "/mcp", { headers: { ...headers, Origin: origin }, body: INIT });
          assert.equal(res.status, 403, origin);
          assert.equal(JSON.parse(res.text).error, "origin_not_allowed");
        }
      }
      // The door's own origin is fine (and still needs the key).
      res = await rawRequest(port, "POST", "/mcp", { headers: { ...authed, Origin: `http://127.0.0.1:${port}` }, body: INIT });
      assert.equal(res.status, 200);
    } finally {
      await door.close();
    }
  });
});

test("it listens on 127.0.0.1 only: this computer's other addresses do not answer", async () => {
  await withHome(async () => {
    const door = createLocalDoor({ env: { AGENT_OS_MCP_PORT: "0" } });
    try {
      await createMcpKey();
      const { port } = await door.sync();
      assert.equal(await refused(port), false, "127.0.0.1 answers");
      const others = Object.values(os.networkInterfaces())
        .flat()
        .filter((entry) => entry && entry.family === "IPv4" && !entry.internal)
        .map((entry) => entry.address);
      for (const address of others) {
        const closed = await new Promise((resolve) => {
          const socket = net.connect({ port, host: address });
          socket.once("connect", () => { socket.destroy(); resolve(false); });
          socket.once("error", () => resolve(true));
        });
        assert.equal(closed, true, `${address} must not reach the door`);
      }
    } finally {
      await door.close();
    }
  });
});

test("a taken port is reported as port_taken and no other port is tried; it opens once the port is free", async () => {
  await withHome(async () => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise((resolve) => holder.listen(port, "127.0.0.1", resolve));
    const door = createLocalDoor({ env: { AGENT_OS_MCP_PORT: String(port) } });
    try {
      await createMcpKey();
      const taken = await door.sync();
      assert.deepEqual(taken, { state: "port_taken", port, url: null });
      assert.deepEqual(door.status(), taken);
      await new Promise((resolve) => holder.close(resolve));
      const open = await door.sync();
      assert.deepEqual(open, { state: "listening", port, url: `http://127.0.0.1:${port}/mcp` });
    } finally {
      holder.close();
      await door.close();
    }
  });
});

test("outside local mode the door stays shut even with a key", async () => {
  await withHome(async () => {
    process.env.DEMO_PUBLIC = "1";
    const door = createLocalDoor({ env: { AGENT_OS_MCP_PORT: "0" } });
    try {
      await createMcpKey();
      assert.equal((await door.sync()).state, "off");
    } finally {
      delete process.env.DEMO_PUBLIC;
      await door.close();
    }
  });
});

test("a test run with no AGENT_OS_MCP_PORT never opens the door, even with a key", async () => {
  await withHome(async () => {
    const door = createLocalDoor({ env: { NODE_ENV: "test" } });
    try {
      await createMcpKey();
      assert.deepEqual(await door.sync(), { state: "off", port: null, url: null });
    } finally {
      await door.close();
    }
  });
});

test("the door's source never calls the tasks address: a Yes can only be given in the window", async () => {
  for (const file of ["server/runtime/mcp/local-door.js", "server/runtime/mcp/stdio.mjs"]) {
    const text = await readFile(path.join(root, file), "utf8");
    assert.equal(/api\/tasks/.test(text), false, file);
  }
});

// ---- the real server -----------------------------------------------------------------------------------------------------

async function killChild(child) {
  if (!child || child.exitCode != null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error("timed out waiting for condition");
}

async function startServer(home, extraEnv = {}) {
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    AGENT_OS_HOME: home,
    HOME: home,
    USERPROFILE: home,
    AGENT_OS_TOKEN: TOKEN,
    AGENT_OS_KEYSTORE: "file",
    AGENT_OS_NO_BROWSER: "1",
    HERMES_AGENT_OS_SCHEDULER: "0",
    SHELL: FAKE_LOGIN_SHELL,
    PATH: SYSTEM_PATH_DIRS.join(path.delimiter),
    ...extraEnv
  };
  for (const name of ["HERMES_HOME", "DEMO_PUBLIC", "HERMES_AGENT_OS_PUBLIC_MODE", "HERMES_AGENT_OS_REQUIRE_AUTH", "AGENT_OS_LIVE_CHAT"]) delete env[name];
  if (extraEnv.AGENT_OS_MCP_PORT === undefined) delete env.AGENT_OS_MCP_PORT;
  const child = spawn(process.execPath, ["server/index.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const state = { logs: "" };
  child.stdout.on("data", (chunk) => { state.logs += chunk; });
  child.stderr.on("data", (chunk) => { state.logs += chunk; });
  await waitFor(async () => {
    if (child.exitCode != null) throw new Error(`server exited early (${child.exitCode}):\n${state.logs.slice(-2000)}`);
    try {
      return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
    } catch {
      return false;
    }
  }, { timeoutMs: 20000, intervalMs: 200 });
  const session = { "x-agent-os-token": TOKEN, "Content-Type": "application/json" };
  const api = async (method, urlPath, body) => {
    const res = await rawRequest(port, method, urlPath, { headers: session, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.text ? JSON.parse(res.text) : null, text: res.text };
  };
  return { child, port, api, state };
}

test("real server: without AGENT_OS_MCP_PORT in a test run the door stays off even when a key is made", posixSkip, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-door-real-"));
  let server = null;
  try {
    server = await startServer(home);
    assert.equal((await server.api("POST", "/api/mcp-access/key")).status, 200);
    const status = (await server.api("GET", "/api/mcp-access")).body;
    assert.deepEqual(status.door, { state: "off", port: null, url: null });
    assert.deepEqual(status.connectionFile, { ok: true, problem: null });
  } finally {
    await killChild(server?.child);
    await rm(home, { recursive: true, force: true });
  }
});

test("real server: both ways in open and close with their switches and are taken away when the server quits", posixSkip, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-door-real-"));
  const file = path.join(home, "mcp-connection.json");
  let server = null;
  try {
    server = await startServer(home, { AGENT_OS_MCP_PORT: "0" });
    let status = (await server.api("GET", "/api/mcp-access")).body;
    assert.equal(status.localConnect, false);
    assert.equal(status.door.state, "off");
    assert.equal(status.door.url, null);
    // The command: this Node, the source program, and no --home (the folder is a custom one here, so there IS a pair).
    assert.equal(status.command.program, process.execPath);
    assert.deepEqual(status.command.args, [path.join(root, "server", "runtime", "mcp", "stdio.mjs"), "--home", home]);

    // "Programs on this Mac" on: the file appears with the real port, and the key in it opens /mcp.
    const on = await server.api("PUT", "/api/mcp-access/local-connect", { on: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.localConnect, true);
    assert.deepEqual(on.body.connectionFile, { ok: true, problem: null });
    const written = JSON.parse(await readFile(file, "utf8"));
    assert.equal(written.url, `http://127.0.0.1:${server.port}/mcp`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    let res = await rawRequest(server.port, "POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `Bearer ${written.key}` }, body: INIT });
    assert.equal(res.status, 200, res.text);
    for (const text of [on.text, server.state.logs]) assert.equal(String(text).includes(written.key), false, "the local key leaked into an answer or a log");

    // A key opens the door; both keys work, each on its own.
    const made = await server.api("POST", "/api/mcp-access/key");
    assert.equal(made.body.door, undefined, "the key answer is the key and the old status only");
    status = (await server.api("GET", "/api/mcp-access")).body;
    assert.equal(status.door.state, "listening");
    res = await rawRequest(status.door.port, "POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `Bearer ${made.body.key}` }, body: INIT });
    assert.equal(res.status, 200, res.text);
    // The switch off: the file is gone and its key is dead; the door stays (it follows the key).
    const off = await server.api("PUT", "/api/mcp-access/local-connect", { on: false });
    assert.equal(off.body.localConnect, false);
    assert.equal(await stat(file).then(() => true, () => false), false);
    res = await rawRequest(server.port, "POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `Bearer ${written.key}` }, body: INIT });
    assert.equal(res.status, 401);
    // On again, then the server quits normally: the file and the door go.
    await server.api("PUT", "/api/mcp-access/local-connect", { on: true });
    assert.equal(await stat(file).then(() => true, () => false), true);
    const doorPort = status.door.port;
    await killChild(server.child);
    assert.equal(await stat(file).then(() => true, () => false), false, "the file is removed on a normal quit");
    assert.equal(await refused(doorPort), true, "the door is closed on a normal quit");
    assert.deepEqual((await readdir(home)).filter((name) => name.includes("mcp-connection")), []);
  } finally {
    await killChild(server?.child);
    await rm(home, { recursive: true, force: true });
  }
});

test("real server: a restart writes a new port and a new key", posixSkip, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-door-real-"));
  const file = path.join(home, "mcp-connection.json");
  let server = null;
  try {
    server = await startServer(home);
    await server.api("PUT", "/api/mcp-access/local-connect", { on: true });
    const first = JSON.parse(await readFile(file, "utf8"));
    await killChild(server.child);
    server = await startServer(home);
    // The switch was saved: the file is written again by the start itself.
    const second = await waitFor(async () => {
      try {
        const parsed = JSON.parse(await readFile(file, "utf8"));
        return parsed.pid !== first.pid ? parsed : null;
      } catch {
        return null;
      }
    });
    assert.notEqual(second.key, first.key);
    assert.equal(second.url, `http://127.0.0.1:${server.port}/mcp`);
    let res = await rawRequest(server.port, "POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `Bearer ${first.key}` }, body: INIT });
    assert.equal(res.status, 401, "the key of the last start is dead");
    res = await rawRequest(server.port, "POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `Bearer ${second.key}` }, body: INIT });
    assert.equal(res.status, 200);
  } finally {
    await killChild(server?.child);
    await rm(home, { recursive: true, force: true });
  }
});
