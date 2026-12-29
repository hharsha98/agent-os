// The connected-apps key and switch (server/runtime/mcp-access.js): the key's shape, that only its hash is
// kept, that a new key replaces the old one at once, that revoking also turns the start switch off, and that
// no status answer ever carries the hash or the key. Every test uses its own temp AGENT_OS_HOME.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import crypto from "node:crypto";
import express from "express";
import { pathToFileURL } from "node:url";

import { createMcpKey, getMcpAccessStatus, revokeMcpKey, setLocalKeyHash, setMcpAllowStart, setMcpLocalConnect, verifyMcpKey } from "../server/runtime/mcp-access.js";
import { runtimePaths } from "../server/runtime/store.js";
import { createMcpAccessRouter, stdioCommand } from "../server/runtime/mcp/routes.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-mcp-access-"));
  const previous = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

async function allFileTexts(dir) {
  const texts = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) texts.push(...(await allFileTexts(full)));
    else texts.push(await readFile(full, "utf8"));
  }
  return texts;
}

test("a fresh install has no key and the start switch is off", async () => {
  await withHome(async () => {
    assert.deepEqual(await getMcpAccessStatus(), { keySet: false, keyCreatedAt: null, allowStart: false, localConnect: false });
    assert.equal(await verifyMcpKey("aos_mcp_anything-at-all-here"), false);
  });
});

test("a new key has the documented shape and is returned only by createMcpKey", async () => {
  await withHome(async () => {
    const made = await createMcpKey();
    assert.match(made.key, /^aos_mcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.keySet, true);
    assert.ok(Date.parse(made.keyCreatedAt) > 0);
    const status = await getMcpAccessStatus();
    assert.deepEqual(Object.keys(status).sort(), ["allowStart", "keyCreatedAt", "keySet", "localConnect"]);
    assert.equal(JSON.stringify(status).includes(made.key), false);
  });
});

test("the config file holds only the hash: the key text is nowhere in the config folder", async () => {
  await withHome(async (home) => {
    const { key } = await createMcpKey();
    const file = JSON.parse(await readFile(path.join(runtimePaths().config, "mcp-access.json"), "utf8"));
    assert.equal(file.keyHash, crypto.createHash("sha256").update(key).digest("hex"));
    assert.match(file.keyHash, /^[0-9a-f]{64}$/);
    for (const text of await allFileTexts(home)) assert.equal(text.includes(key), false);
  });
});

test("verifyMcpKey accepts the key and refuses anything else", async () => {
  await withHome(async () => {
    const { key } = await createMcpKey();
    assert.equal(await verifyMcpKey(key), true);
    assert.equal(await verifyMcpKey(`${key}x`), false);
    assert.equal(await verifyMcpKey(key.slice(0, -1)), false);
    assert.equal(await verifyMcpKey(""), false);
    assert.equal(await verifyMcpKey("short"), false);
    assert.equal(await verifyMcpKey("x".repeat(201)), false);
    assert.equal(await verifyMcpKey(undefined), false);
    assert.equal(await verifyMcpKey(12345678), false);
    assert.equal(await verifyMcpKey(["a", "b"]), false);
  });
});

test("a new key replaces the old one at once", async () => {
  await withHome(async () => {
    const first = await createMcpKey();
    const second = await createMcpKey();
    assert.notEqual(first.key, second.key);
    assert.equal(await verifyMcpKey(first.key), false);
    assert.equal(await verifyMcpKey(second.key), true);
  });
});

test("revoking clears the key and turns the start switch off", async () => {
  await withHome(async () => {
    const { key } = await createMcpKey();
    await setMcpAllowStart(true);
    assert.equal((await getMcpAccessStatus()).allowStart, true);
    const status = await revokeMcpKey();
    assert.deepEqual(status, { keySet: false, keyCreatedAt: null, allowStart: false, localConnect: false });
    assert.equal(await verifyMcpKey(key), false);
    // A key made later starts from "read only" again.
    await createMcpKey();
    assert.equal((await getMcpAccessStatus()).allowStart, false);
  });
});

test("the start switch takes only a real true or false", async () => {
  await withHome(async () => {
    await createMcpKey();
    assert.equal((await setMcpAllowStart(true)).allowStart, true);
    assert.equal((await setMcpAllowStart(false)).allowStart, false);
    for (const bad of ["true", 1, 0, null, undefined, {}, []]) {
      await assert.rejects(() => setMcpAllowStart(bad), /on must be true or false/);
    }
    assert.equal((await getMcpAccessStatus()).allowStart, false);
  });
});

test("a slow switch change can never bring back a revoked key", async () => {
  // Started at the same moment, in both orders: afterwards there is no key, the switch is off, and the old key fails.
  for (const order of ["switch first", "revoke first"]) {
    await withHome(async () => {
      const { key } = await createMcpKey();
      const work = order === "switch first" ? [setMcpAllowStart(true), revokeMcpKey()] : [revokeMcpKey(), setMcpAllowStart(true)];
      await Promise.all(work);
      assert.deepEqual(await getMcpAccessStatus(), { keySet: false, keyCreatedAt: null, allowStart: false, localConnect: false }, order);
      assert.equal(await verifyMcpKey(key), false, order);
      const file = JSON.parse(await readFile(path.join(runtimePaths().config, "mcp-access.json"), "utf8"));
      assert.equal(file.keyHash, null, order);
      assert.equal(file.allowStart, false, order);
    });
  }
});

test("many changes at once end in a state that matches the last one asked", async () => {
  await withHome(async () => {
    const { key } = await createMcpKey();
    const results = await Promise.all([setMcpAllowStart(true), setMcpAllowStart(false), setMcpAllowStart(true), createMcpKey()]);
    const replacement = results[3].key;
    assert.equal(await verifyMcpKey(key), false);
    assert.equal(await verifyMcpKey(replacement), true);
    assert.equal((await getMcpAccessStatus()).allowStart, true);
  });
});

test("replacing the key keeps the switch where the person left it", async () => {
  await withHome(async () => {
    await createMcpKey();
    await setMcpAllowStart(true);
    await createMcpKey();
    assert.equal((await getMcpAccessStatus()).allowStart, true);
  });
});

// ---- "Programs on this Mac" (the local connection file's way in) ------------------------------------------------

const LOCAL_KEY = "aos_local_" + "A".repeat(43);
const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex");

test("the local switch starts off, takes only a real true or false, and keeps no key text", async () => {
  await withHome(async () => {
    assert.equal((await getMcpAccessStatus()).localConnect, false);
    assert.equal((await setMcpLocalConnect(true)).localConnect, true);
    assert.equal((await setMcpLocalConnect(false)).localConnect, false);
    for (const bad of ["true", 1, 0, null, undefined, {}, []]) {
      await assert.rejects(() => setMcpLocalConnect(bad), /on must be true or false/);
    }
  });
});

test("the local key is accepted only while the local switch is on", async () => {
  await withHome(async () => {
    setLocalKeyHash(hashOf(LOCAL_KEY));
    try {
      assert.equal(await verifyMcpKey(LOCAL_KEY), false, "switch still off");
      await setMcpLocalConnect(true);
      assert.equal(await verifyMcpKey(LOCAL_KEY), true);
      assert.equal(await verifyMcpKey(`${LOCAL_KEY}x`), false);
      await setMcpLocalConnect(false);
      assert.equal(await verifyMcpKey(LOCAL_KEY), false, "switch off again: the same key is dead at once");
      await setMcpLocalConnect(true);
      setLocalKeyHash(null);
      assert.equal(await verifyMcpKey(LOCAL_KEY), false, "no hash handed over: nothing to accept");
    } finally {
      setLocalKeyHash(null);
    }
  });
});

test("the local key and the HTTP key are separate: each works with its own way in", async () => {
  await withHome(async () => {
    setLocalKeyHash(hashOf(LOCAL_KEY));
    try {
      const { key } = await createMcpKey();
      assert.equal(await verifyMcpKey(key), true, "the HTTP key does not need the local switch");
      assert.equal(await verifyMcpKey(LOCAL_KEY), false);
      await revokeMcpKey();
      assert.equal(await verifyMcpKey(key), false);
    } finally {
      setLocalKeyHash(null);
    }
  });
});

test("the start switch belongs to a key OR the local switch, and goes off when neither is left", async () => {
  await withHome(async () => {
    // Nothing on: the start switch stays off.
    assert.equal((await setMcpAllowStart(true)).allowStart, false);
    // Only the local switch: it can be turned on.
    await setMcpLocalConnect(true);
    assert.equal((await setMcpAllowStart(true)).allowStart, true);
    // A key too, then the local switch off: the key still holds it.
    await createMcpKey();
    assert.equal((await setMcpLocalConnect(false)).allowStart, true);
    // Local on again, key revoked: the local switch holds it.
    await setMcpLocalConnect(true);
    assert.equal((await revokeMcpKey()).allowStart, true);
    // The last one goes: off.
    assert.deepEqual(await setMcpLocalConnect(false), { keySet: false, keyCreatedAt: null, allowStart: false, localConnect: false });
  });
});

// ---- the Safety page's routes: the status shape the window builds against ----------------------------------------

async function withRouter(fn, options = {}) {
  await withHome(async (home) => {
    const app = express();
    app.use(express.json());
    app.use("/api/mcp-access", createMcpAccessRouter({ getPort: () => server.address().port, ...options }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const call = async (method, urlPath, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${urlPath}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      await fn({ home, call, port: () => server.address().port });
    } finally {
      setComputerTaskWorking(null);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test("GET keeps every field it had and adds localConnect, connectionFile, door and command", async () => {
  await withRouter(async ({ call, port, home }) => {
    const { status, body } = await call("GET", "/api/mcp-access");
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ["allowStart", "command", "connectionFile", "door", "headerName", "keyCreatedAt", "keySet", "localConnect", "url"]);
    assert.equal(body.url, `http://127.0.0.1:${port()}/mcp`);
    assert.equal(body.headerName, "Authorization");
    assert.equal(body.localConnect, false);
    assert.deepEqual(body.connectionFile, { ok: true, problem: null });
    assert.deepEqual(body.door, { state: "off", port: null, url: null });
    assert.equal(body.command.program, process.execPath);
    assert.equal(path.isAbsolute(body.command.args[0]), true);
    assert.equal(body.command.args[0].endsWith(path.join("server", "runtime", "mcp", "stdio.mjs")), true);
    // The data folder here is not the default one, so the program is told.
    assert.deepEqual(body.command.args.slice(1), ["--home", home]);
  });
});

test("PUT /local-connect turns the switch on and off, answers with the same status, and refuses anything but true or false", async () => {
  await withRouter(async ({ call }) => {
    const on = await call("PUT", "/api/mcp-access/local-connect", { on: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.localConnect, true);
    assert.deepEqual(Object.keys(on.body).sort(), Object.keys((await call("GET", "/api/mcp-access")).body).sort());
    assert.equal((await call("GET", "/api/mcp-access")).body.localConnect, true);
    const off = await call("PUT", "/api/mcp-access/local-connect", { on: false });
    assert.equal(off.body.localConnect, false);
    for (const bad of [{ on: "true" }, { on: 1 }, { on: null }, {}, { off: true }]) {
      const res = await call("PUT", "/api/mcp-access/local-connect", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.body.error, "on must be true or false");
    }
    assert.equal((await call("GET", "/api/mcp-access")).body.localConnect, false);
  });
});

test("while a helper controls this Mac, turning the local switch ON is refused (409), turning it OFF always works", async () => {
  await withRouter(async ({ call }) => {
    assert.equal((await call("PUT", "/api/mcp-access/local-connect", { on: true })).status, 200);
    setComputerTaskWorking("task_working_000001");
    const refused = await call("PUT", "/api/mcp-access/local-connect", { on: true });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "computer_task_working");
    assert.equal(refused.body.ok, false);
    const off = await call("PUT", "/api/mcp-access/local-connect", { on: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.localConnect, false);
    // And turning it on while it is off and a helper works: refused too (it opens a way in).
    assert.equal((await call("PUT", "/api/mcp-access/local-connect", { on: true })).status, 409);
    assert.equal((await call("GET", "/api/mcp-access")).body.localConnect, false);
  });
});

test("the routes ask the connection file and the door to follow the switches", async () => {
  const log = [];
  const connectionFile = { sync: async () => { log.push("file"); }, status: () => ({ ok: false, problem: "a plain sentence" }) };
  const door = { sync: async () => { log.push("door"); }, status: () => ({ state: "port_taken", port: 47329, url: null }) };
  await withRouter(async ({ call }) => {
    await call("PUT", "/api/mcp-access/local-connect", { on: true });
    assert.deepEqual(log.splice(0), ["file", "door"]);
    await call("POST", "/api/mcp-access/key");
    assert.deepEqual(log.splice(0), ["file", "door"]);
    await call("DELETE", "/api/mcp-access/key");
    assert.deepEqual(log.splice(0), ["file", "door"]);
    const status = (await call("GET", "/api/mcp-access")).body;
    assert.deepEqual(status.connectionFile, { ok: false, problem: "a plain sentence" });
    assert.deepEqual(status.door, { state: "port_taken", port: 47329, url: null });
    // A failing helper never hides the switch's own answer.
    connectionFile.sync = async () => { throw new Error("boom"); };
    assert.equal((await call("PUT", "/api/mcp-access/local-connect", { on: false })).status, 200);
  }, { connectionFile, door });
});

test("a new key is still refused while a helper controls this Mac, and the answer never carries the local key", async () => {
  await withRouter(async ({ call }) => {
    setComputerTaskWorking("task_working_000001");
    assert.equal((await call("POST", "/api/mcp-access/key")).status, 409);
    setComputerTaskWorking(null);
    const made = await call("POST", "/api/mcp-access/key");
    assert.equal(made.status, 200);
    assert.match(made.body.key, /^aos_mcp_/);
  });
});

test("stdioCommand: this Node and the program next to server.mjs in the bundle, the source file otherwise, --home only for another folder", { skip: process.platform === "win32" ? "Mac and Linux paths" : false }, () => {
  const defaultHome = "/Users/someone/.hermes-agent-os";
  const base = { execPath: "/Applications/Agent OS.app/Contents/Resources/node/bin/node", defaultHome };
  // In the bundle: sibling of server.mjs, and the data folder is the default.
  assert.deepEqual(
    stdioCommand({ ...base, metaUrl: pathToFileURL("/Applications/Agent OS.app/Contents/Resources/server/server.mjs").href, home: defaultHome }),
    { program: base.execPath, args: ["/Applications/Agent OS.app/Contents/Resources/server/agent-os-mcp.mjs"] }
  );
  // Another data folder: told to the program.
  assert.deepEqual(
    stdioCommand({ ...base, metaUrl: pathToFileURL("/Applications/Agent OS.app/Contents/Resources/server/server.mjs").href, home: "/Volumes/Data/agent os" }).args,
    ["/Applications/Agent OS.app/Contents/Resources/server/agent-os-mcp.mjs", "--home", "/Volumes/Data/agent os"]
  );
  // From source: the source file.
  assert.deepEqual(
    stdioCommand({ ...base, metaUrl: pathToFileURL("/work/agent-os/server/runtime/mcp/routes.js").href, home: defaultHome }).args,
    ["/work/agent-os/server/runtime/mcp/stdio.mjs"]
  );
  // A trailing slash or a different spelling of the same folder is the same folder.
  assert.deepEqual(stdioCommand({ ...base, metaUrl: pathToFileURL("/work/agent-os/server/runtime/mcp/routes.js").href, home: `${defaultHome}/` }).args.length, 1);
});
