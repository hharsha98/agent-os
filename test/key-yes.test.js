// "Yes for my key" (server/runtime/tasks/key-yes.js): the setting file, the task manager's rule, the routes, the way the /mcp server marks
// a call that came with the person's own key, and the places where it switches itself off. Fakes and temp folders only: nothing real starts.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { cookieNameFor, cookieSecret, localSessionGate, PAGE_KEY_HEADER, pageKey, requestIsFromWindow, sessionToken } from "../server/runtime/local-session.js";
import { createMcpKey, dropAfterUncleanStop, revokeMcpKey, setLocalKeyHash, setMcpAllowStart, setMcpLocalConnect } from "../server/runtime/mcp-access.js";
import { createMcpRouter } from "../server/runtime/mcp/server.js";
import { runtimePaths } from "../server/runtime/store.js";
import { entriesFor, fullTaskLockGuard } from "../server/runtime/tasks/full-lock-guard.js";
import { getKeyYes, KEY_YES_FILE, setKeyYes, switchKeyYesOff } from "../server/runtime/tasks/key-yes.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { createPermissionFiles, PERMISSION_FILES } from "../server/runtime/tasks/permission-files.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { SHOW_WORK_FILE } from "../server/runtime/tasks/show-work.js";
import { ASK, makeTaskStack, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-keyyes-"));
  const previous = process.env.AGENT_OS_HOME;
  const previousStore = process.env.AGENT_OS_KEYSTORE;
  process.env.AGENT_OS_HOME = home;
  process.env.AGENT_OS_KEYSTORE = "file";
  try {
    return await fn(home);
  } finally {
    setLocalKeyHash(null);
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    if (previousStore === undefined) delete process.env.AGENT_OS_KEYSTORE;
    else process.env.AGENT_OS_KEYSTORE = previousStore;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const file = () => path.join(runtimePaths().config, KEY_YES_FILE);
async function put(text) {
  await mkdir(runtimePaths().config, { recursive: true });
  await writeFile(file(), text);
}

// ---- the setting file -------------------------------------------------------------------------------------------

test("no file: off. A broken or odd file is off. Only an exact true is on", async () => {
  await withHome(async () => {
    assert.equal(await getKeyYes(), false);
    for (const text of ["", "{", "null", "[]", "42", '"x"', "{}", '{"on":false}', '{"on":"true"}', '{"on":1}', '{"on":null}', '{"on":[true]}', '{"On":true}']) {
      await put(text);
      assert.equal(await getKeyYes(), false, `off for: ${text}`);
    }
    await put('{"on":true}');
    assert.equal(await getKeyYes(), true);
  });
});

test("setKeyYes writes the file, reads back, and refuses anything that is not true or false", async () => {
  await withHome(async () => {
    assert.deepEqual(await setKeyYes(true), { on: true });
    assert.equal(await getKeyYes(), true);
    assert.equal(JSON.parse(await readFile(file(), "utf8")).on, true);
    assert.deepEqual(await setKeyYes(false), { on: false });
    for (const bad of [undefined, null, "true", 1, 0, {}, []]) await assert.rejects(() => setKeyYes(bad), (error) => error.status === 400);
    assert.equal(await getKeyYes(), false);
  });
});

test("the file is held steady while a full task works, and its name is in the list of held files", async () => {
  assert.equal(KEY_YES_FILE, "key-yes.json");
  assert.ok(PERMISSION_FILES.includes(KEY_YES_FILE));
  assert.ok(PERMISSION_FILES.includes(SHOW_WORK_FILE), "the show-work file is held too");
  await withHome(async () => {
    const held = createPermissionFiles({ configDir: runtimePaths().config });
    held.remember();
    try {
      await put('{"on":true}'); // a helper writes it behind Agent OS's back
      assert.equal(await getKeyYes(), false, "memory wins over the disk");
    } finally {
      assert.deepEqual(held.release().changed, [KEY_YES_FILE]);
    }
    assert.equal(await getKeyYes(), false, "the changed file was put back (it was absent)");
  });
});

// ---- it switches itself off -------------------------------------------------------------------------------------

test("a new key, a removed key and an unclean stop each switch it off; a switch that is off writes nothing", async () => {
  await withHome(async () => {
    await switchKeyYesOff();
    await assert.rejects(() => readFile(file(), "utf8"), { code: "ENOENT" });
    await createMcpKey();
    await assert.rejects(() => readFile(file(), "utf8"), { code: "ENOENT" }, "a new key writes no file when it was off");
    for (const [what, act] of [
      ["a new key", () => createMcpKey()],
      ["a removed key", () => revokeMcpKey()],
      ["an unclean stop", () => dropAfterUncleanStop()]
    ]) {
      await setKeyYes(true);
      assert.equal(await getKeyYes(), true);
      await act();
      assert.equal(await getKeyYes(), false, what);
    }
  });
});

test("removing the key while a full task holds the files: the switch-off is Agent OS's own write, so it stays", async () => {
  await withHome(async () => {
    await createMcpKey();
    await setKeyYes(true);
    const held = createPermissionFiles({ configDir: runtimePaths().config });
    held.remember();
    try {
      await revokeMcpKey();
      assert.equal(await getKeyYes(), false);
    } finally {
      assert.equal(held.release().ok, true);
    }
    assert.equal(await getKeyYes(), false, "still off after the lock opened");
  });
});

// ---- the task manager --------------------------------------------------------------------------------------------

const WITH_KEY = { ...ASK, withKey: true };
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
function sw(on = true) {
  const state = { on };
  return { state, read: async () => state.on };
}
const OFFER = { ok: true, changes: ["Creates ~/.hermes"], sourceUrl: "https://example.org/hermes", approx: { mb: null, minutes: null } };

test("the switch is on and the task came with the person's key: it starts at once, through the normal Yes path", async () => {
  const on = sw(true);
  const s = await makeTaskStack({ keyYes: on.read });
  const res = await s.manager.ask(WITH_KEY);
  assert.equal(res.ok, true);
  assert.equal(res.task.state, "working");
  assert.equal(res.task.answeredIn, "key");
  assert.equal(res.task.withKey, true);
  assert.equal(s.runManager.started.length, 1);
  assert.equal(s.env.alerts.length, 0, "no alert asks for an answer that is not needed");
  assert.equal((await s.manager.get(res.task.id)).answeredIn, "key");
  // the record kept how it started, and a second, identical ask is a new task (the first one is no longer waiting)
  assert.equal((await s.manager.list())[0].answeredIn, "key");
});

test("a full task from the key starts too: the person allowed everything the task asks for", async () => {
  const s = await makeTaskStack({ keyYes: sw(true).read });
  const res = await s.manager.ask({ ...WITH_KEY, access: "full" });
  assert.equal(res.task.state, "working");
  assert.equal(res.task.answeredIn, "key");
  assert.equal(s.runManager.started.length, 1);
});

test("the switch is off: the question waits, even for a task with the key", async () => {
  const s = await makeTaskStack({ keyYes: sw(false).read });
  const res = await s.manager.ask(WITH_KEY);
  assert.equal(res.task.state, "waiting_for_yes");
  assert.equal(res.task.withKey, true);
  assert.equal(res.task.answeredIn, null);
  assert.equal(s.runManager.started.length, 0);
  assert.equal(s.env.alerts.length, 1);
});

test("the switch is on but the task did NOT come with the person's key (the local key, the plug-in): the question waits", async () => {
  for (const withKey of [undefined, false, "true", 1, {}, null]) {
    const s = await makeTaskStack({ keyYes: sw(true).read });
    const res = await s.manager.ask({ ...ASK, withKey });
    assert.equal(res.task.state, "waiting_for_yes", String(withKey));
    assert.equal(res.task.withKey, false);
    assert.equal(s.runManager.started.length, 0);
  }
});

test("an unreadable setting counts as off", async () => {
  const s = await makeTaskStack({
    keyYes: async () => {
      throw new Error("broken");
    }
  });
  assert.equal((await s.manager.ask(WITH_KEY)).task.state, "waiting_for_yes");
  const odd = await makeTaskStack({ keyYes: async () => "true" });
  assert.equal((await odd.manager.ask(WITH_KEY)).task.state, "waiting_for_yes", "only an exact true counts");
});

test("a blocked task still shows its question (another computer task works)", async () => {
  const s = await makeTaskStack({ keyYes: sw(true).read });
  const first = (await s.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "first" })).task;
  assert.equal((await yes(s, first)).ok, true);
  const second = (await s.manager.ask({ ...WITH_KEY, access: "computer", apps: ["Safari"], task: "second" })).task;
  assert.equal(second.state, "waiting_for_yes");
  assert.equal(second.blockedBy?.code, "computer_task_working");
  assert.equal(s.runManager.started.length, 1);
});

test("a task that needs an install still shows its question", async () => {
  const s = await makeTaskStack({ keyYes: sw(true).read });
  s.hermes.detected = { installed: false };
  s.helperSetup.offerResult = OFFER;
  const res = await s.manager.ask(WITH_KEY);
  assert.equal(res.task.state, "waiting_for_yes");
  assert.ok(res.task.install);
  assert.equal(s.helperSetup.startCalls.length, 0);
});

test("the first task of a plug-in's server (it raises the safety level) still shows its question", async () => {
  let enabled = 0;
  const s = await makeTaskStack({ keyYes: sw(true).read, firstTime: { pending: async () => true, markDone: async () => {}, enable: async () => { enabled += 1; } } });
  s.env.level = 0;
  s.env.allowStart = false;
  const res = await s.manager.ask(WITH_KEY);
  assert.equal(res.task.state, "waiting_for_yes");
  assert.equal(res.task.firstTime, true);
  assert.equal(enabled, 0);
  assert.equal(s.runManager.started.length, 0);
});

test("a task that follows another one (a new question of its own) still shows its question", async () => {
  const s = await makeTaskStack({ keyYes: sw(true).read, openclawTasks: true });
  // the first task is asked without the key, so it waits for the person's Yes in the window
  const first = (await s.manager.ask({ ...ASK, access: "full" })).task;
  assert.equal((await yes(s, first)).ok, true);
  s.runManager.finish(s.runManager.started[0].id, "succeeded", [{ type: "result", text: "Half.\nSTUCK: no access", data: { outcome: "completed" } }]);
  await until(async () => (await s.manager.get(first.id)).state === "failed");
  const again = await s.manager.ask({ ...WITH_KEY, access: "full", agent: "openclaw", follows: first.id, whatWasWrong: "no access" });
  assert.equal(again.ok, true, again.message);
  assert.equal(again.task.state, "waiting_for_yes");
  assert.equal(s.runManager.started.length, 1);
});

test("answer(from key) is refused for a question that did not come with the key, when the switch is off, and for a wrong fingerprint", async () => {
  const on = sw(false);
  const s = await makeTaskStack({ keyYes: on.read });
  const local = (await s.manager.ask(ASK)).task;
  const refused = await s.manager.answer(local.id, { answer: "yes", fingerprint: local.fingerprint, from: "key" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "window_only");
  const keyed = (await s.manager.ask({ ...WITH_KEY, task: "keyed" })).task;
  const off = await s.manager.answer(keyed.id, { answer: "yes", fingerprint: keyed.fingerprint, from: "key" });
  assert.deepEqual([off.ok, off.error], [false, "key_yes_off"]);
  on.state.on = true;
  const wrong = await s.manager.answer(keyed.id, { answer: "yes", fingerprint: "not it", from: "key" });
  assert.deepEqual([wrong.ok, wrong.error], [false, "text_changed"]);
  s.env.allowStart = false;
  const stopped = await s.manager.answer(keyed.id, { answer: "yes", fingerprint: keyed.fingerprint, from: "key" });
  assert.deepEqual([stopped.ok, stopped.error], [false, "start_not_allowed"]);
  s.env.allowStart = true;
  assert.equal(s.runManager.started.length, 0);
  assert.equal((await s.manager.get(keyed.id)).state, "waiting_for_yes");
  // the person's own Yes in the window still works afterwards
  const window = await yes(s, keyed);
  assert.equal(window.ok, true);
  assert.equal(window.task.answeredIn, "window");
});

test("the same question from the key and from the local key are two cards, never one", async () => {
  const s = await makeTaskStack({ keyYes: sw(false).read });
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask(WITH_KEY)).task;
  assert.notEqual(a.id, b.id);
  assert.equal((await s.manager.ask(ASK)).task.id, a.id, "the same local question is still one card");
  assert.equal((await s.manager.ask(WITH_KEY)).task.id, b.id);
});

test("the fingerprint does not depend on how the task came or on the switch", async () => {
  const s = await makeTaskStack({ keyYes: sw(false).read });
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask(WITH_KEY)).task;
  assert.deepEqual(a.warnings, b.warnings);
});

// ---- the /mcp server: "came with the person's key" is set from the verified key --------------------------------------

async function withMcp(fn, { keyYes = true } = {}) {
  await withHome(async () => {
    const s = await makeTaskStack({ keyYes: sw(keyYes).read });
    const { key } = await createMcpKey();
    await setMcpAllowStart(true);
    // the key of "Programs on this Mac": its hash is what the server keeps in memory
    const localKey = `aos_local_${crypto.randomBytes(24).toString("base64url")}`;
    await setMcpLocalConnect(true);
    setLocalKeyHash(crypto.createHash("sha256").update(localKey).digest("hex"));
    const app = express();
    app.use("/mcp", createMcpRouter({ manager: s.runManager, tasks: s.manager, adapters: { hermes: s.hermes, openclaw: s.openclaw } }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    let id = 0;
    const give = async (token, args = { agent: "hermes", task: "Find the capital of France", access: "talk" }, headers = {}, clientName = "claude-code") => {
      id += 1;
      const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "give_task", arguments: args }, ...(clientName ? {} : {}) })
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };
    try {
      await fn({ s, key, localKey, give });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await rm(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}

test("give_task with the person's key and the switch on: the task starts, and the answer says so and says to call get_task", async () => {
  await withMcp(async ({ s, key, give }) => {
    const result = await give(key);
    const [sentence] = result.content[0].text.split("\n\n");
    assert.match(sentence, /has started without a question/);
    assert.doesNotMatch(result.content[0].text, /waits for|until they say Yes/i);
    assert.equal(result.structuredContent.state, "working");
    assert.match(result.structuredContent.next, /get_task/);
    assert.equal(s.runManager.started.length, 1);
  });
});

test("give_task with the LOCAL key asks the person even with the switch on, whatever name or header the client sends", async () => {
  await withMcp(async ({ s, localKey, give }) => {
    for (const headers of [{}, { "x-agent-os-client": "LoopBay" }, { "x-agent-os-client": "agent-os plug-in", "x-agent-os-key": "yes", "x-agent-os-with-key": "true" }]) {
      const result = await give(localKey, { agent: "hermes", task: `Task ${JSON.stringify(headers).length}`, access: "talk", withKey: true }, headers);
      assert.equal(result.structuredContent.state, "waiting_for_yes", JSON.stringify(headers));
    }
    assert.equal(s.runManager.started.length, 0);
  });
});

test("an app cannot claim to come with the key: a withKey argument or a client name changes nothing", async () => {
  await withMcp(
    async ({ s, key, give }) => {
      const result = await give(key, { agent: "hermes", task: "Claim", access: "talk", withKey: true, keyYes: true });
      assert.equal(result.structuredContent.state, "waiting_for_yes", "the switch is off: the key alone does not start it");
      assert.equal(s.runManager.started.length, 0);
    },
    { keyYes: false }
  );
});

// ---- the routes -------------------------------------------------------------------------------------------------

async function withRoutes(fn, { guard = false, platform = "darwin", keyYes } = {}) {
  await withHome(async () => {
    const s = await makeTaskStack(keyYes ? { keyYes } : {});
    const app = express();
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = () => server.address().port;
    app.use(localSessionGate(port));
    if (guard) app.use(fullTaskLockGuard());
    app.use(express.json());
    app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: (req) => requestIsFromWindow(req, port), platform }));
    const call = async (method, urlPath, { body, headers } = {}) => {
      const res = await fetch(`http://127.0.0.1:${port()}${urlPath}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const win = () => ({ cookie: `${cookieNameFor(port())}=${cookieSecret}`, [PAGE_KEY_HEADER]: pageKey });
    const token = () => ({ "x-agent-os-token": sessionToken });
    try {
      await fn({ s, call, win, token });
    } finally {
      setComputerTaskWorking(null);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await rm(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}

test("GET and PUT /api/tasks/key-yes: the answer, both directions, and 400 for anything else", async () => {
  await withRoutes(async ({ call, win }) => {
    assert.deepEqual((await call("GET", "/api/tasks/key-yes", { headers: win() })).body, { on: false });
    const on = await call("PUT", "/api/tasks/key-yes", { headers: win(), body: { on: true } });
    assert.deepEqual([on.status, on.body], [200, { on: true }]);
    assert.deepEqual((await call("GET", "/api/tasks/key-yes", { headers: win() })).body, { on: true });
    const off = await call("PUT", "/api/tasks/key-yes", { headers: win(), body: { on: false } });
    assert.deepEqual([off.status, off.body], [200, { on: false }]);
    for (const body of [undefined, {}, { on: "true" }, { on: 1 }, { on: null }, { ask: true }, [], { on: [true] }]) {
      assert.equal((await call("PUT", "/api/tasks/key-yes", { headers: win(), body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await call("GET", "/api/tasks/key-yes", { headers: win() })).body, { on: false });
  });
});

test("it goes ON only from the Agent OS window, not with the launch token alone; off works from both", async () => {
  await withRoutes(async ({ call, win, token }) => {
    const refused = await call("PUT", "/api/tasks/key-yes", { headers: token(), body: { on: true } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, "window_only");
    assert.equal(await getKeyYes(), false);
    assert.equal((await call("PUT", "/api/tasks/key-yes", { headers: win(), body: { on: true } })).status, 200);
    assert.equal((await call("PUT", "/api/tasks/key-yes", { headers: token(), body: { on: false } })).status, 200);
    assert.equal(await getKeyYes(), false);
  });
});

test("a key alone does not open the address (no session = 401)", async () => {
  await withRoutes(async ({ call }) => {
    const { key } = await createMcpKey();
    for (const method of ["GET", "PUT"]) {
      const res = await call(method, "/api/tasks/key-yes", { headers: { authorization: `Bearer ${key}` }, body: method === "PUT" ? { on: true } : undefined });
      assert.equal(res.status, 401, method);
    }
    assert.equal(await getKeyYes(), false);
  });
});

test("while a full task holds the lock, key-yes and show-work cannot be changed (deny by default), and looking stays open", async () => {
  await withRoutes(
    async ({ call, win }) => {
      setComputerTaskWorking("task_aaaaaaaaaaaa", { access: "full" });
      assert.equal((await call("PUT", "/api/tasks/key-yes", { headers: win(), body: { on: true } })).status, 409);
      assert.equal((await call("PUT", "/api/tasks/key-yes", { headers: win(), body: { on: false } })).status, 409);
      assert.equal((await call("PUT", "/api/tasks/show-work", { headers: win(), body: { show: false } })).status, 409);
      assert.equal((await call("PUT", "/api/tasks/show-work", { headers: win(), body: { show: true } })).status, 409);
      for (const address of ["/api/tasks/key-yes", "/api/tasks/show-work"]) {
        assert.equal(entriesFor("PUT", address).length, 0, address);
        assert.equal((await call("GET", address, { headers: win() })).status, 200, `looking at ${address} stays open`);
      }
      setComputerTaskWorking(null);
      assert.equal((await call("PUT", "/api/tasks/key-yes", { headers: win(), body: { on: true } })).status, 200);
    },
    { guard: true }
  );
});

test("GET and PUT /api/tasks/show-work: default on, any let-in caller may change it, 400 for anything else", async () => {
  await withRoutes(async ({ call, win, token }) => {
    assert.deepEqual((await call("GET", "/api/tasks/show-work", { headers: win() })).body, { show: true, available: true });
    assert.deepEqual((await call("PUT", "/api/tasks/show-work", { headers: win(), body: { show: false } })).body, { show: false, available: true });
    assert.deepEqual((await call("GET", "/api/tasks/show-work", { headers: win() })).body, { show: false, available: true });
    assert.equal((await call("PUT", "/api/tasks/show-work", { headers: token(), body: { show: true } })).status, 200, "the launch token may change it: it only decides what is shown");
    for (const body of [undefined, {}, { show: "false" }, { show: 0 }, { show: null }, { on: false }, []]) {
      assert.equal((await call("PUT", "/api/tasks/show-work", { headers: win(), body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await call("GET", "/api/tasks/show-work", { headers: win() })).body, { show: true, available: true });
  });
});

test("show-work says it is not available off the Mac, so the page does not show the switch", async () => {
  for (const platform of ["win32", "linux"]) {
    await withRoutes(
      async ({ call, win }) => {
        assert.deepEqual((await call("GET", "/api/tasks/show-work", { headers: win() })).body, { show: true, available: false });
      },
      { platform }
    );
  }
});

test("a Yes with remember:true for a task that came with the key turns the switch on, after the Yes went through", async () => {
  await withRoutes(async ({ s, call, win }) => {
    const card = (await s.manager.ask(WITH_KEY)).task;
    assert.equal(card.state, "waiting_for_yes");
    const res = await call("POST", `/api/tasks/${card.id}/answer`, { headers: win(), body: { answer: "yes", fingerprint: card.fingerprint, remember: true } });
    assert.equal(res.status, 200);
    assert.equal(res.body.task.state, "working");
    assert.equal(res.body.task.answeredIn, "window");
    assert.equal(res.body.remembered, true);
    assert.equal(await getKeyYes(), true);
  });
});

test("remember does nothing for a task that did not come with the key, for a No, for a refused Yes, or without the window", async () => {
  await withRoutes(async ({ s, call, win, token }) => {
    // not from the key
    const local = (await s.manager.ask({ ...ASK, task: "local" })).task;
    const a = await call("POST", `/api/tasks/${local.id}/answer`, { headers: win(), body: { answer: "yes", fingerprint: local.fingerprint, remember: true } });
    assert.equal(a.status, 200);
    assert.equal("remembered" in a.body, false);
    // a No
    const no = (await s.manager.ask({ ...WITH_KEY, task: "no" })).task;
    const b = await call("POST", `/api/tasks/${no.id}/answer`, { headers: win(), body: { answer: "no", fingerprint: no.fingerprint, remember: true } });
    assert.equal(b.status, 200);
    assert.equal("remembered" in b.body, false);
    // a Yes that is refused (wrong fingerprint)
    const wrong = (await s.manager.ask({ ...WITH_KEY, task: "wrong" })).task;
    const c = await call("POST", `/api/tasks/${wrong.id}/answer`, { headers: win(), body: { answer: "yes", fingerprint: "x", remember: true } });
    assert.equal(c.status, 409);
    // a Yes without the window
    const alone = (await s.manager.ask({ ...WITH_KEY, task: "alone" })).task;
    const d = await call("POST", `/api/tasks/${alone.id}/answer`, { headers: token(), body: { answer: "yes", fingerprint: alone.fingerprint, remember: true } });
    assert.equal(d.status, 403);
    // anything but an exact true
    const odd = (await s.manager.ask({ ...WITH_KEY, task: "odd" })).task;
    const e = await call("POST", `/api/tasks/${odd.id}/answer`, { headers: win(), body: { answer: "yes", fingerprint: odd.fingerprint, remember: "true" } });
    assert.equal(e.status, 200);
    assert.equal("remembered" in e.body, false);
    assert.equal(await getKeyYes(), false);
  });
});

test("remember is saved for a full task too: written before the Yes, because the file is held steady from then on", async () => {
  await withRoutes(async ({ s, call, win }) => {
    const card = (await s.manager.ask({ ...WITH_KEY, access: "full" })).task;
    const res = await call("POST", `/api/tasks/${card.id}/answer`, { headers: win(), body: { answer: "yes", fingerprint: card.fingerprint, remember: true } });
    assert.equal(res.status, 200);
    assert.equal(res.body.remembered, true);
    assert.equal(await getKeyYes(), true);
  });
});
