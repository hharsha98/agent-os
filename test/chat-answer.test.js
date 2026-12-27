// "The Yes in the chat" (server/runtime/tasks/chat-answer.js): the chat key store, /chat (what the Claude Code plug-in calls)
// and /api/chat-answer (the window's side), on a task manager with fakes and a temp Agent OS folder. One test starts the
// real server/index.js. Nothing real is ever started: no Hermes, no app, no download.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import express from "express";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  cookieNameFor,
  cookieSecret,
  PAGE_KEY_HEADER,
  pageKey,
  requestIsFromWindow,
  sessionToken
} from "../server/runtime/local-session.js";
import { createMcpKey } from "../server/runtime/mcp-access.js";
import { createDoorApp } from "../server/runtime/mcp/local-door.js";
import {
  CHAT_KEY_HEADER,
  createChatAnswer,
  createChatAnswerRouter,
  createChatRouter,
  getChatAnswer,
  isShownInChat,
  onPairingWaiting,
  PENDING_MS
} from "../server/runtime/tasks/chat-answer.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { FAKE_LOGIN_SHELL } from "./helpers/fake-agents.js";
import { ASK, makeTaskStack, sleep, until } from "./helpers/fake-tasks.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const posixSkip = { skip: process.platform === "win32" ? "POSIX only" : false };

afterEach(() => setComputerTaskWorking(null));

const sha256hex = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

// A request that may carry an Origin header (fetch may not let a script set one), answering { status, text, json }.
function raw(base, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, base);
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => {
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, text, json, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

// Everything printed while `work` runs (the console and the two output streams), so a test can look for secrets in it.
async function capturingOutput(work) {
  const lines = [];
  const saved = {};
  for (const name of ["log", "info", "warn", "error", "debug"]) {
    saved[name] = console[name];
    console[name] = (...args) => lines.push(args.map(String).join(" "));
  }
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return typeof rest[rest.length - 1] === "function" ? rest[rest.length - 1]() : true;
  };
  process.stderr.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return typeof rest[rest.length - 1] === "function" ? rest[rest.length - 1]() : true;
  };
  try {
    await work();
  } finally {
    for (const name of Object.keys(saved)) console[name] = saved[name];
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return lines.join("\n");
}

// The whole chat side on fakes. The chat's clock is `clock.t`, so a test can make 10 minutes pass at once.
async function withChat(fn, { chatOptions = {}, mountWindow = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-chat-"));
  const before = process.env.AGENT_OS_HOME;
  const beforeKeystore = process.env.AGENT_OS_KEYSTORE;
  process.env.AGENT_OS_HOME = home;
  process.env.AGENT_OS_KEYSTORE = "file";
  const s = await makeTaskStack();
  const clock = { t: Date.now() };
  const chat = createChatAnswer({ now: () => clock.t, ...chatOptions });
  const { key: mcpKey } = await createMcpKey();
  const app = express();
  app.use("/chat", createChatRouter({ manager: s.manager, chat }));
  app.use(express.json());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = () => server.address().port;
  if (mountWindow) {
    app.use("/api/chat-answer", createChatAnswerRouter({ chat, isWindow: (req) => requestIsFromWindow(req, port) }));
    app.use("/api/tasks", createTasksRouter({ manager: s.manager, chatStatus: () => chat.status(), isWindow: (req) => requestIsFromWindow(req, port) }));
  }
  const base = `http://127.0.0.1:${port()}`;
  const auth = (extra = {}) => ({ authorization: `Bearer ${mcpKey}`, "content-type": "application/json", ...extra });
  const chatCall = (method, urlPath, { body, headers = {}, key = mcpKey } = {}) =>
    raw(base, method, `/chat${urlPath}`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json", ...headers }, body });
  const windowHeaders = () => ({ cookie: `${cookieNameFor(port())}=${cookieSecret}`, [PAGE_KEY_HEADER]: pageKey, "content-type": "application/json" });
  // pair + the person's Allow in the window
  const pairAndAllow = async () => {
    const paired = await chatCall("POST", "/pair", { body: {} });
    assert.equal(paired.status, 200, paired.text);
    const allowed = await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: paired.json.code } });
    assert.equal(allowed.status, 200, allowed.text);
    return paired.json;
  };
  const yes = (taskId, task, chatKey, extra = {}) =>
    chatCall("POST", `/tasks/${taskId}/answer`, { body: { answer: "yes", fingerprint: task.fingerprint, ...extra }, headers: chatKey ? { [CHAT_KEY_HEADER]: chatKey } : {} });
  try {
    await fn({ s, chat, clock, home, base, port, mcpKey, auth, chatCall, windowHeaders, pairAndAllow, yes });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(s.dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    if (before === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = before;
    if (beforeKeystore === undefined) delete process.env.AGENT_OS_KEYSTORE;
    else process.env.AGENT_OS_KEYSTORE = beforeKeystore;
  }
}

// ---- who may say Yes ------------------------------------------------------------------------------------------

test("the MCP key alone can never say Yes: no chat key, a made-up one and the MCP key itself as chat key are all refused", async () => {
  await withChat(async ({ s, mcpKey, yes }) => {
    const { task } = await s.manager.ask(ASK);
    for (const chatKey of [undefined, "", "aos_chat_" + "A".repeat(43), mcpKey]) {
      const res = await yes(task.id, task, chatKey);
      assert.equal(res.status, 403, `chat key ${String(chatKey).slice(0, 12)}`);
      assert.equal(res.json.error, "chat_not_allowed");
    }
    assert.equal(s.runManager.started.length, 0);
    assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
  });
});

test("a No needs the MCP key only", async () => {
  await withChat(async ({ s, yes, chatCall }) => {
    const { task } = await s.manager.ask(ASK);
    const res = await chatCall("POST", `/tasks/${task.id}/answer`, { body: { answer: "no", fingerprint: task.fingerprint } });
    assert.equal(res.status, 200);
    assert.equal(res.json.task.state, "declined");
    assert.equal(res.json.task.answeredIn, null);
    assert.equal(s.runManager.started.length, 0);
    void yes;
  });
});

test("the launch token cannot allow a pairing or take it back; only the cookie plus the page key can", async () => {
  await withChat(async ({ chatCall, base, port, windowHeaders, chat }) => {
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    const script = { "x-agent-os-token": sessionToken, "content-type": "application/json" };
    // the token alone, and the token with a wrong page key
    for (const headers of [script, { ...script, [PAGE_KEY_HEADER]: "wrong" }, { cookie: `${cookieNameFor(port())}=${cookieSecret}`, "content-type": "application/json" }]) {
      const res = await raw(base, "POST", "/api/chat-answer/allow", { headers, body: { code: paired.code } });
      assert.equal(res.status, 403);
      assert.equal(res.json.error, "window_only");
    }
    assert.equal((await chat.status()).pending?.code, paired.code, "still waiting");
    assert.equal((await chat.checkKey(paired.key)), "waiting");
    // the window allows it; the script cannot take it back
    assert.equal((await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: paired.code } })).status, 200);
    const back = await raw(base, "DELETE", "/api/chat-answer", { headers: script });
    assert.equal(back.status, 403);
    assert.equal(back.json.error, "window_only");
    assert.equal((await chat.status()).allowed, 1);
    // a script may read the status and say No to a waiting pairing (that only closes a door)
    assert.equal((await raw(base, "GET", "/api/chat-answer", { headers: script })).json.allowed, 1);
    assert.equal((await raw(base, "DELETE", "/api/chat-answer", { headers: windowHeaders() })).json.allowed, 0);
  });
});

test("while a computer task works nobody can press Allow; No and Take it back still work", async () => {
  await withChat(async ({ base, chat, chatCall, windowHeaders }) => {
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    const window = (method, route, body) => raw(base, method, `/api/chat-answer${route}`, { headers: windowHeaders(), body });
    setComputerTaskWorking("task_computerone");
    try {
      const refused = await window("POST", "/allow", { code: paired.code });
      assert.deepEqual([refused.status, refused.json.error], [409, "computer_task_working"]);
      assert.equal((await chat.status()).allowed, 0);
      assert.equal((await chat.status()).pending?.code, paired.code, "the pairing waits on");
      assert.equal((await window("DELETE", "/")).status, 200);
      assert.equal((await window("POST", "/refuse", {})).status, 200);
    } finally {
      setComputerTaskWorking(null);
    }
    const again = (await chatCall("POST", "/pair", { body: {} })).json;
    assert.equal((await window("POST", "/allow", { code: again.code })).status, 200);
  });
});

test("fails closed: with no window check given, allow and DELETE are refused", async () => {
  await withChat(
    async ({ base, chatCall, chat }) => {
      const paired = (await chatCall("POST", "/pair", { body: {} })).json;
      const app = express();
      app.use(express.json());
      app.use("/x", createChatAnswerRouter({ chat }));
      const server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      const there = `http://127.0.0.1:${server.address().port}`;
      try {
        const head = { "content-type": "application/json", cookie: `${cookieNameFor(server.address().port)}=${cookieSecret}`, [PAGE_KEY_HEADER]: pageKey };
        assert.equal((await raw(there, "POST", "/x/allow", { headers: head, body: { code: paired.code } })).status, 403);
        assert.equal((await raw(there, "DELETE", "/x", { headers: head })).status, 403);
        assert.equal((await chat.status()).pending?.code, paired.code);
        void base;
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    },
    { mountWindow: false }
  );
});

test("a pending key says chat_waiting and starts nothing", async () => {
  await withChat(async ({ s, chatCall, yes }) => {
    const { task } = await s.manager.ask(ASK);
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    assert.match(paired.key, /^aos_chat_[A-Za-z0-9_-]{43}$/);
    assert.match(paired.code, /^\d{4}$/);
    const res = await yes(task.id, task, paired.key);
    assert.equal(res.status, 403);
    assert.equal(res.json.error, "chat_waiting");
    assert.equal(s.runManager.started.length, 0);
    assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
  });
});

test("a held yes: Allow lets it land at once, No ends it, and so does an answer on the page", async () => {
  await withChat(async ({ s, base, chatCall, windowHeaders }) => {
    const windowPost = (route, body) => raw(base, "POST", route, { headers: windowHeaders(), body });
    const hold = async (text) => {
      const { task } = await s.manager.ask({ ...ASK, task: text });
      const paired = (await chatCall("POST", "/pair", { body: {} })).json;
      const began = Date.now();
      const held = chatCall("POST", `/tasks/${task.id}/answer`, {
        headers: { [CHAT_KEY_HEADER]: paired.key },
        body: { answer: "yes", fingerprint: task.fingerprint, waitSeconds: 20 }
      }).then((res) => ({ ...res, ms: Date.now() - began }));
      await sleep(60);
      return { task, paired, held };
    };
    const one = await hold("one");
    assert.equal(s.runManager.started.length, 0, "nothing starts while it is held");
    await windowPost("/api/chat-answer/allow", { code: one.paired.code });
    const landed = await one.held;
    assert.deepEqual([landed.status, landed.json.task.answeredIn], [200, "chat"]);
    assert.ok(landed.ms < 5000);
    assert.equal(s.runManager.started.length, 1);
    const two = await hold("two");
    await windowPost("/api/chat-answer/refuse", {});
    assert.equal((await two.held).json.error, "chat_not_allowed");
    const three = await hold("three");
    await s.manager.answer(three.task.id, { answer: "no", fingerprint: three.task.fingerprint });
    assert.equal((await three.held).json.error, "chat_waiting");
    assert.equal(s.runManager.started.length, 1);
  });
});

test("while Allow is being written down the key is waiting or allowed, never unknown", async () => {
  await withChat(async ({ chat }) => {
    for (let round = 0; round < 5; round += 1) {
      const { key, code } = chat.pair();
      const seen = new Set();
      let done = false;
      const allowing = chat.allow(code).then((result) => ((done = true), result));
      const looks = [];
      while (!done) {
        looks.push(chat.checkKey(key).then((verdict) => seen.add(verdict)));
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal((await allowing).ok, true);
      await Promise.all(looks);
      assert.equal(seen.has("unknown"), false, `round ${round}: ${[...seen]}`);
      assert.equal(await chat.checkKey(key), "allowed");
    }
  });
});

test("a chat that goes away while its yes is held starts nothing, even when Allow comes later", async () => {
  await withChat(async ({ s, base, mcpKey, chatCall, windowHeaders }) => {
    const { task } = await s.manager.ask(ASK);
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    const gone = new AbortController();
    const held = fetch(`${base}/chat/tasks/${task.id}/answer`, {
      method: "POST",
      signal: gone.signal,
      headers: { authorization: `Bearer ${mcpKey}`, "content-type": "application/json", [CHAT_KEY_HEADER]: paired.key },
      body: JSON.stringify({ answer: "yes", fingerprint: task.fingerprint, waitSeconds: 20 })
    }).catch(() => "gone");
    await sleep(100);
    gone.abort();
    assert.equal(await held, "gone");
    await sleep(50);
    await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: paired.code } });
    await sleep(600);
    assert.equal(s.runManager.started.length, 0);
    assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
  });
});

test("after Allow the same key starts exactly one run, marked as said in the chat; a second identical request is 409", async () => {
  await withChat(async ({ s, pairAndAllow, yes }) => {
    const { task } = await s.manager.ask(ASK);
    const { key } = await pairAndAllow();
    const first = await yes(task.id, task, key);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.task.state, "working");
    assert.equal(first.json.task.answeredIn, "chat");
    const second = await yes(task.id, task, key);
    assert.equal(second.status, 409);
    assert.equal(second.json.error, "not_waiting");
    assert.equal(s.runManager.started.length, 1);
  });
});

test("a wrong fingerprint is 409 text_changed and starts nothing; a bad body is 400", async () => {
  await withChat(async ({ s, pairAndAllow, yes, chatCall }) => {
    const { task } = await s.manager.ask(ASK);
    const { key } = await pairAndAllow();
    const res = await yes(task.id, task, key, { fingerprint: "0".repeat(64) });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "text_changed");
    assert.equal(s.runManager.started.length, 0);
    for (const body of [{ answer: "maybe", fingerprint: task.fingerprint }, { answer: "yes" }, []]) {
      const bad = await chatCall("POST", `/tasks/${task.id}/answer`, { body, headers: { [CHAT_KEY_HEADER]: key } });
      assert.equal(bad.status, 400);
      assert.equal(bad.json.error, "invalid_answer");
    }
    assert.equal(s.runManager.started.length, 0);
    assert.equal((await chatCall("POST", `/tasks/task_doesnotexist1/answer`, { body: { answer: "yes", fingerprint: "0".repeat(64) }, headers: { [CHAT_KEY_HEADER]: key } })).status, 404);
  });
});

test("a question answered in the chat is no longer shown there: the page stays back after a Yes and comes when the Yes is refused", async () => {
  await withChat(async ({ s, chat, chatCall, pairAndAllow, yes }) => {
    const { key } = await pairAndAllow();
    let pageNeeded = 0;
    chat.onPairingWaiting(() => (pageNeeded += 1));
    const { task } = await s.manager.ask(ASK);
    await chatCall("POST", `/tasks/${task.id}/showing`, { body: { on: true } });
    s.env.level = 0;
    assert.equal((await yes(task.id, task, key)).status, 409);
    assert.deepEqual([chat.isShownInChat(task.id), pageNeeded], [false, 1]);
    s.env.level = 1;
    await chatCall("POST", `/tasks/${task.id}/showing`, { body: { on: true } });
    assert.equal((await yes(task.id, task, key)).status, 200);
    assert.deepEqual([chat.isShownInChat(task.id), pageNeeded], [false, 1]);
  });
});

test("the manager's own checks still decide: level 0 refuses even an allowed chat Yes, and so does the start switch; a computer task needs no level 2", async () => {
  await withChat(async ({ s, pairAndAllow, yes }) => {
    const { task } = await s.manager.ask(ASK);
    const computer = (await s.manager.ask({ ...ASK, task: "Open Notes", access: "computer", apps: ["Notes"] })).task;
    const { key } = await pairAndAllow();
    s.env.level = 0;
    const low = await yes(task.id, task, key);
    assert.equal(low.status, 409);
    assert.equal(low.json.error, "execution_gate_off");
    assert.equal(s.runManager.started.length, 0);
    s.env.level = 1;
    s.env.machine = false;
    assert.equal((await yes(computer.id, computer, key)).status, 200);
    assert.equal(s.runManager.started.length, 1);
    // the start switch: no new question, and the chat's Yes to one that already waits no longer counts
    s.env.allowStart = false;
    const off = await yes(task.id, task, key);
    assert.deepEqual([off.status, off.json.error], [409, "start_not_allowed"]);
    assert.equal(s.runManager.started.length, 1);
    assert.equal((await s.manager.ask({ ...ASK, task: "Later" })).ok, false);
    assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
  });
});

// ---- the doors of /chat ---------------------------------------------------------------------------------------

test("a request with an Origin header is refused, whatever the method, even with the right key", async () => {
  await withChat(async ({ s, base, mcpKey, pairAndAllow }) => {
    const { task } = await s.manager.ask(ASK);
    const { key } = await pairAndAllow();
    const headers = { authorization: `Bearer ${mcpKey}`, origin: "http://127.0.0.1:1", "content-type": "application/json", [CHAT_KEY_HEADER]: key };
    for (const [method, route, body] of [
      ["GET", `/chat/tasks/${task.id}`],
      ["POST", "/chat/pair", {}],
      ["POST", `/chat/tasks/${task.id}/answer`, { answer: "yes", fingerprint: task.fingerprint }]
    ]) {
      const res = await raw(base, method, route, { headers, body });
      assert.equal(res.status, 403, `${method} ${route}`);
      assert.equal(res.json.error, "origin_not_allowed");
    }
    assert.equal(s.runManager.started.length, 0);
  });
});

test("no key, a wrong key, or a malformed Authorization header: 401 bad_key; never cached", async () => {
  await withChat(async ({ base, mcpKey, chatCall }) => {
    for (const headers of [{}, { authorization: "Bearer wrong-wrong-wrong" }, { authorization: `Basic ${mcpKey}` }, { authorization: `Bearer ${mcpKey} extra` }]) {
      for (const [method, route] of [["GET", "/chat/tasks/task_doesnotexist1"], ["POST", "/chat/pair"], ["GET", "/chat/anything"]]) {
        const res = await raw(base, method, route, { headers, body: method === "POST" ? "{}" : undefined });
        assert.equal(res.status, 401, `${method} ${route}`);
        assert.deepEqual(res.json, { error: "bad_key" });
        assert.equal(res.headers["cache-control"], "no-store");
      }
    }
    assert.equal((await chatCall("GET", "/tasks/task_doesnotexist1")).headers["cache-control"], "no-store");
  });
});

test("unknown paths and methods are 404 JSON; an id that cannot be an id is 404; broken JSON is 400 and a big body is 413, never a stack", async () => {
  await withChat(async ({ s, chatCall, base, mcpKey }) => {
    const { task } = await s.manager.ask(ASK);
    for (const [method, route] of [["GET", "/nothing"], ["GET", "/pair"], ["DELETE", `/tasks/${task.id}`], ["PUT", "/pair"], ["GET", `/tasks/${task.id}/answer`], ["GET", "/"]]) {
      const res = await chatCall(method, route);
      assert.equal(res.status, 404, `${method} ${route}`);
      assert.deepEqual(res.json, { error: "not_found" });
    }
    for (const id of ["nope", "task_SHORT", "..%2F..%2Fetc", "task_" + "a".repeat(80)]) {
      assert.equal((await chatCall("GET", `/tasks/${id}`)).status, 404, id);
      assert.equal((await chatCall("POST", `/tasks/${id}/answer`, { body: { answer: "no", fingerprint: "x" } })).status, 404, id);
    }
    const broken = await raw(base, "POST", "/chat/pair", { headers: { authorization: `Bearer ${mcpKey}`, "content-type": "application/json" }, body: "{not json" });
    assert.equal(broken.status, 400);
    assert.equal(broken.json.error, "bad_json");
    assert.doesNotMatch(broken.text, /SyntaxError|at \w|node_modules/);
    const big = await raw(base, "POST", `/chat/tasks/${task.id}/answer`, {
      headers: { authorization: `Bearer ${mcpKey}`, "content-type": "application/json" },
      body: JSON.stringify({ answer: "no", fingerprint: "x".repeat(20_000) })
    });
    assert.equal(big.status, 413);
    assert.equal(big.json.error, "too_large");
  });
});

test("GET /chat/tasks/:id answers the manager's view; `showing` says that a chat shows it, for 10 minutes or until it is closed there", async () => {
  await withChat(async ({ s, chatCall, chat, clock }) => {
    const { task } = await s.manager.ask(ASK);
    assert.equal(chat.isShownInChat(task.id), false);
    const res = await chatCall("GET", `/tasks/${task.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.task.id, task.id);
    assert.equal(res.json.task.fingerprint, task.fingerprint);
    assert.equal(chat.isShownInChat(task.id), false, "reading alone does not count: the chat may leave it to the page");
    const showing = (on, id = task.id) => chatCall("POST", `/tasks/${id}/showing`, { body: { on } });
    let pageNeeded = 0;
    chat.onPairingWaiting(() => (pageNeeded += 1));
    assert.equal((await showing(false)).status, 200);
    assert.equal(pageNeeded, 0, "it was not shown, so closing it asks for nothing");
    assert.equal((await showing(true)).status, 200);
    assert.equal(chat.isShownInChat(task.id), true);
    assert.equal(pageNeeded, 0);
    await showing(false);
    assert.equal(chat.isShownInChat(task.id), false);
    assert.equal(pageNeeded, 1, "closed without an answer: the page is needed now");
    assert.equal((await showing("yes")).status, 400);
    await showing(true);
    clock.t += PENDING_MS - 1000;
    assert.equal(chat.isShownInChat(task.id), true);
    clock.t += 2000;
    assert.equal(chat.isShownInChat(task.id), false);
    // an unknown task is 404 and is not noted
    assert.equal((await chatCall("GET", "/tasks/task_doesnotexist1")).status, 404);
    assert.equal((await showing(true, "task_doesnotexist1")).status, 404);
    assert.equal(chat.isShownInChat("task_doesnotexist1"), false);
  });
});

// ---- the chat key store ---------------------------------------------------------------------------------------

test("a wrong code is 409 not_waiting and the pairing stays; a bad code is 400; five wrong codes drop the pairing", async () => {
  await withChat(async ({ chatCall, base, windowHeaders, chat }) => {
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    const wrong = paired.code === "0000" ? "1111" : "0000";
    const bad = await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: "12" } });
    assert.equal(bad.status, 400);
    const res = await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: wrong } });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "not_waiting");
    assert.equal(await chat.checkKey(paired.key), "waiting");
    for (let n = 0; n < 4; n += 1) await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: wrong } });
    assert.equal(await chat.checkKey(paired.key), "unknown");
    assert.equal((await chat.status()).pending, null);
    // with nothing waiting even the right code is 409
    assert.equal((await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: paired.code } })).status, 409);
  });
});

test("a pending pairing expires after 10 minutes: no card, no Allow, the key is unknown", async () => {
  await withChat(async ({ chatCall, base, windowHeaders, chat, clock }) => {
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    clock.t += PENDING_MS - 1000;
    assert.equal((await chat.status()).pending?.code, paired.code);
    clock.t += 2000;
    assert.equal((await chat.status()).pending, null);
    assert.equal(await chat.checkKey(paired.key), "unknown");
    assert.equal((await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: paired.code } })).status, 409);
    assert.equal((await chat.status()).allowed, 0);
  });
});

test("a new pairing replaces the pending one; No closes it", async () => {
  await withChat(async ({ chatCall, base, windowHeaders, chat }) => {
    const first = (await chatCall("POST", "/pair", { body: {} })).json;
    const second = (await chatCall("POST", "/pair", { body: {} })).json;
    assert.notEqual(first.key, second.key);
    assert.equal(await chat.checkKey(first.key), "unknown");
    assert.equal(await chat.checkKey(second.key), "waiting");
    assert.equal((await chat.status()).pending.code, second.code);
    const refused = await raw(base, "POST", "/api/chat-answer/refuse", { headers: windowHeaders(), body: {} });
    assert.equal(refused.status, 200);
    assert.deepEqual(refused.json, { allowed: 0, pending: null });
    assert.equal(await chat.checkKey(second.key), "unknown");
    // the first key can never be allowed later by someone who knows its code
    assert.equal((await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: first.code } })).status, 409);
  });
});

test("only 5 keys are kept, the oldest goes; more than 6 pairings in 10 minutes is 429", async () => {
  await withChat(async ({ chatCall, pairAndAllow, chat, clock }) => {
    const keys = [];
    for (let n = 0; n < 6; n += 1) keys.push((await pairAndAllow()).key);
    assert.equal((await chat.status()).allowed, 5);
    assert.equal(await chat.checkKey(keys[0]), "unknown");
    for (const key of keys.slice(1)) assert.equal(await chat.checkKey(key), "allowed");
    const seventh = await chatCall("POST", "/pair", { body: {} });
    assert.equal(seventh.status, 429);
    assert.equal(seventh.json.error, "too_many");
    assert.equal(seventh.text.includes("aos_chat_"), false);
    clock.t += PENDING_MS + 1000;
    assert.equal((await chatCall("POST", "/pair", { body: {} })).status, 200);
  });
});

test("after Take it back (revokeAll) a Yes is 403, and a waiting pairing is gone too", async () => {
  await withChat(async ({ s, pairAndAllow, yes, chat, chatCall }) => {
    const { task } = await s.manager.ask(ASK);
    const { key } = await pairAndAllow();
    const waiting = (await chatCall("POST", "/pair", { body: {} })).json;
    await chat.revokeAll();
    assert.deepEqual(await chat.status(), { allowed: 0, pending: null });
    const res = await yes(task.id, task, key);
    assert.equal(res.status, 403);
    assert.equal(res.json.error, "chat_not_allowed");
    assert.equal((await yes(task.id, task, waiting.key)).json.error, "chat_not_allowed");
    assert.equal(s.runManager.started.length, 0);
  });
});

test("the file holds no key in readable form, is private, and keeps working after a restart; broken contents are cleaned", async () => {
  await withChat(async ({ home, pairAndAllow, chat, clock }) => {
    const { key } = await pairAndAllow();
    const file = path.join(home, "config", "chat-answer.json");
    const text = await readFile(file, "utf8");
    assert.equal(text.includes(key), false);
    assert.equal(text.includes(key.slice("aos_chat_".length)), false);
    const saved = JSON.parse(text);
    assert.deepEqual(saved.keys.map((entry) => entry.hash), [sha256hex(key)]);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    // a second object over the same file (a restart) still knows the key
    const again = createChatAnswer({ now: () => clock.t });
    assert.equal(await again.checkKey(key), "allowed");
    assert.equal((await again.status()).pending, null, "a pending pairing is never kept on disk");
    // junk is dropped, valid entries stay, at most 5
    const good = sha256hex("a");
    await writeFile(file, JSON.stringify({ keys: [null, 5, { hash: "xyz" }, { hash: good.toUpperCase() }, { hash: good, createdAt: 1 }, "text"] }));
    assert.equal((await chat.status()).allowed, 1);
    await writeFile(file, "{ this is not json");
    assert.equal((await chat.status()).allowed, 0);
    await writeFile(file, JSON.stringify({ keys: Array.from({ length: 9 }, (_, n) => ({ hash: sha256hex(String(n)) })) }));
    assert.equal((await chat.status()).allowed, 5);
  });
});

test("nothing printed contains a key or a code", async () => {
  await withChat(async ({ s, chatCall, base, windowHeaders, yes, mcpKey }) => {
    const { task } = await s.manager.ask(ASK);
    const secrets = [];
    const printed = await capturingOutput(async () => {
      const paired = (await chatCall("POST", "/pair", { body: {} })).json;
      secrets.push(paired.key, paired.code);
      await yes(task.id, task, paired.key);
      await raw(base, "POST", "/api/chat-answer/allow", { headers: windowHeaders(), body: { code: paired.code } });
      await yes(task.id, task, paired.key);
      await chatCall("GET", `/tasks/${task.id}`);
      await raw(base, "POST", "/chat/pair", { headers: { authorization: `Bearer ${mcpKey}` }, body: "{broken" });
    });
    assert.ok(secrets[0].startsWith("aos_chat_"));
    for (const secret of [...secrets, mcpKey]) assert.equal(printed.includes(secret), false, "a secret was printed");
    assert.equal(printed.includes(task.task), false, "the task text was printed");
  });
});

test("pairing listeners hear that a pairing waits (nothing secret), can be removed, and one that throws breaks nothing", async () => {
  const chat = createChatAnswer();
  const heard = [];
  const off = chat.onPairingWaiting((...args) => heard.push(args));
  chat.onPairingWaiting(() => {
    throw new Error("listener failed");
  });
  const made = chat.pair();
  assert.equal(made.ok, true);
  assert.deepEqual(heard, [[]]);
  off();
  chat.pair();
  assert.equal(heard.length, 1);
  // the module-level helpers go to the singleton
  let calls = 0;
  const unsubscribe = onPairingWaiting(() => {
    calls += 1;
  });
  getChatAnswer().pair();
  unsubscribe();
  assert.equal(calls, 1);
  assert.equal(isShownInChat("task_nothingshown01"), false);
});

test("the shown-in-chat memory stays bounded", () => {
  const clock = { t: 1_000_000 };
  const chat = createChatAnswer({ now: () => clock.t });
  for (let n = 0; n < 1000; n += 1) {
    clock.t += 1;
    chat.noteShown(`task_${String(n).padStart(12, "0")}`);
  }
  assert.equal(chat.isShownInChat("task_000000000000"), false, "the oldest was dropped");
  assert.equal(chat.isShownInChat("task_000000000999"), true);
});

// ---- the window's list, the door, the real server --------------------------------------------------------------

test("GET /api/tasks carries chatAnswer; a status that fails gives null and the list still comes", async () => {
  await withChat(async ({ s, base, windowHeaders, chatCall }) => {
    await s.manager.ask(ASK);
    const paired = (await chatCall("POST", "/pair", { body: {} })).json;
    const res = await raw(base, "GET", "/api/tasks", { headers: windowHeaders() });
    assert.equal(res.status, 200);
    assert.equal(res.json.tasks.length, 1);
    assert.deepEqual(res.json.chatAnswer, { allowed: 0, pending: { code: paired.code } });
  });
  const s = await makeTaskStack();
  try {
    for (const chatStatus of [() => Promise.reject(new Error("boom")), () => {
      throw new Error("boom");
    }, () => undefined]) {
      const app = express();
      app.use("/api/tasks", createTasksRouter({ manager: s.manager, chatStatus }));
      const server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      try {
        const res = await raw(`http://127.0.0.1:${server.address().port}`, "GET", "/api/tasks");
        assert.equal(res.status, 200);
        assert.deepEqual(res.json, { tasks: [], chatAnswer: null });
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  } finally {
    await rm(s.dir, { recursive: true, force: true });
  }
});

test("the window's Yes says it came from the window", async () => {
  await withChat(async ({ s, base, windowHeaders }) => {
    const { task } = await s.manager.ask(ASK);
    const res = await raw(base, "POST", `/api/tasks/${task.id}/answer`, { headers: windowHeaders(), body: { answer: "yes", fingerprint: task.fingerprint } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.task.answeredIn, "window");
  });
});

test("the fixed-port door serves /mcp and nothing else: /chat is 404 with no body", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-chat-door-"));
  const before = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  process.env.AGENT_OS_KEYSTORE = "file";
  const server = createDoorApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { key } = await createMcpKey();
    for (const [method, route] of [["GET", "/chat/tasks/task_doesnotexist1"], ["POST", "/chat/pair"], ["GET", "/chat"], ["GET", "/chat/"]]) {
      const res = await raw(base, method, route, { headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      assert.equal(res.status, 404, `${method} ${route}`);
      assert.equal(res.text, "");
    }
    assert.equal((await raw(base, "POST", "/mcp", { headers: { "content-type": "application/json" }, body: "{}" })).status, 401, "/mcp is still served (and asks for its key)");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
    if (before === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = before;
  }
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

test("real server: /chat answers with the MCP key, pairing waits for the window, and a Yes is not accepted without the chat key", posixSkip, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-chat-real-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const TOKEN = "test-chat-token-456";
  const env = {
    ...process.env, PORT: String(port), HOST: "127.0.0.1", AGENT_OS_HOME: home, HOME: home, USERPROFILE: home, AGENT_OS_TOKEN: TOKEN,
    AGENT_OS_KEYSTORE: "file", AGENT_OS_NO_BROWSER: "1", HERMES_AGENT_OS_ENABLE_EXEC: "1", HERMES_AGENT_OS_SCHEDULER: "0",
    SHELL: FAKE_LOGIN_SHELL, PATH: ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter)
  };
  for (const name of ["HERMES_HOME", "DEMO_PUBLIC", "HERMES_AGENT_OS_PUBLIC_MODE", "HERMES_AGENT_OS_REQUIRE_AUTH", "AGENT_OS_LIVE_CHAT"]) delete env[name];
  const child = spawn(process.execPath, ["server/index.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  const session = { "x-agent-os-token": TOKEN, "content-type": "application/json" };
  try {
    await until(async () => {
      if (child.exitCode != null) throw new Error(`server exited early:\n${logs.slice(-2000)}`);
      try {
        return (await fetch(`${base}/api/health`)).ok;
      } catch {
        return false;
      }
    }, { timeoutMs: 20000, intervalMs: 200 });
    const made = (await raw(base, "POST", "/api/mcp-access/key", { headers: session })).json;
    const withKey = { authorization: `Bearer ${made.key}`, "content-type": "application/json" };
    // /chat needs the MCP key, no session cookie, and no Origin
    assert.equal((await raw(base, "GET", "/chat/tasks/task_doesnotexist1")).status, 401);
    assert.equal((await raw(base, "GET", "/chat/tasks/task_doesnotexist1", { headers: { ...withKey, origin: "http://evil.example" } })).status, 403);
    assert.equal((await raw(base, "GET", "/chat/tasks/task_doesnotexist1", { headers: withKey })).status, 404);
    assert.equal((await raw(base, "GET", "/chat/whatever", { headers: withKey })).json.error, "not_found", "JSON 404, not the page");
    // a pairing waits; the page's status shows it; a script with the launch token cannot allow it or take it back
    const paired = (await raw(base, "POST", "/chat/pair", { headers: withKey, body: "{}" })).json;
    assert.match(paired.key, /^aos_chat_/);
    const status = (await raw(base, "GET", "/api/chat-answer", { headers: session })).json;
    assert.deepEqual(status, { allowed: 0, pending: { code: paired.code } });
    assert.deepEqual((await raw(base, "GET", "/api/tasks", { headers: session })).json.chatAnswer, status);
    assert.equal((await raw(base, "POST", "/api/chat-answer/allow", { headers: session, body: JSON.stringify({ code: paired.code }) })).status, 403);
    assert.equal((await raw(base, "DELETE", "/api/chat-answer", { headers: session })).status, 403);
    // no chat key, a pending one and a made-up one all fail to say Yes (the 404 for the task never shows: the key is checked first)
    const yesBody = JSON.stringify({ answer: "yes", fingerprint: "0".repeat(64) });
    const route = "/chat/tasks/task_doesnotexist1/answer";
    assert.equal((await raw(base, "POST", route, { headers: withKey, body: yesBody })).json.error, "chat_not_allowed");
    assert.equal((await raw(base, "POST", route, { headers: { ...withKey, [CHAT_KEY_HEADER]: paired.key }, body: yesBody })).json.error, "chat_waiting");
    assert.equal((await raw(base, "POST", route, { headers: { ...withKey, [CHAT_KEY_HEADER]: "aos_chat_" + "A".repeat(43) }, body: yesBody })).json.error, "chat_not_allowed");
    // the MCP key still opens nothing under /api
    assert.equal((await raw(base, "GET", "/api/chat-answer", { headers: withKey })).status, 401);
    assert.equal(logs.includes(paired.key) || logs.includes(made.key), false, "no key in the server's output");
  } finally {
    if (child.exitCode == null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await rm(home, { recursive: true, force: true });
  }
});
