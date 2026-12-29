// /api/tasks (server/runtime/tasks/routes.js) with a task manager on fakes, plus the window-only Yes
// (requestIsFromWindow in local-session.js) and the "a helper controls this Mac" lock on the connection-key routes.
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import {
  cookieNameFor,
  cookieSecret,
  PAGE_KEY_HEADER,
  pageKey,
  requestIsFromWindow,
  sessionToken
} from "../server/runtime/local-session.js";
import { createMcpAccessRouter } from "../server/runtime/mcp/routes.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { refuseTurningOnWhileComputerTaskWorks, setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { ASK, makeTaskStack } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

async function withApp(build, fn) {
  const s = await makeTaskStack();
  const app = express();
  app.use(express.json());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = () => server.address().port;
  build(app, s, port);
  const base = `http://127.0.0.1:${port()}`;
  const call = async (method, urlPath, { body, headers = {} } = {}) => {
    const res = await fetch(base + urlPath, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn({ s, call, port });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const windowHeaders = (port) => ({ cookie: `${cookieNameFor(port)}=${cookieSecret}`, [PAGE_KEY_HEADER]: pageKey });

test("GET /api/tasks lists the tasks as they are, never cached", async () => {
  await withApp(
    (app, s) => app.use("/api/tasks", createTasksRouter({ manager: s.manager })),
    async ({ s, call }) => {
      const { task } = await s.manager.ask(ASK);
      const res = await call("GET", "/api/tasks");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.body.tasks.length, 1);
      assert.equal(res.body.tasks[0].id, task.id);
      assert.deepEqual(Object.keys(res.body.tasks[0]).sort(), [
        "access", "activity", "agent", "agentLabel", "agentNow", "answer", "answeredIn", "apps", "askAgain", "askedBy", "blockedBy", "createdAt", "earlierAnswer", "elapsedSeconds", "endedAt", "expiresAt",
        "fingerprint", "firstTime", "follows", "handedOn", "hasScreen", "holdsLock", "id", "install", "installStartedAt", "noQuestions", "note", "reason", "runId", "startedAt", "state", "stepEnded", "stepQuestion", "task", "toolsUsed", "unconfirmed", "warnings", "whatWasWrong", "withKey"
      ]);
    }
  );
});

test("a Yes needs the window: with no check given, with the launch token alone, or with the cookie alone it is refused and nothing starts", async () => {
  // no check given at all: fails closed
  await withApp(
    (app, s) => app.use("/api/tasks", createTasksRouter({ manager: s.manager })),
    async ({ s, call }) => {
      const { task } = await s.manager.ask(ASK);
      const res = await call("POST", `/api/tasks/${task.id}/answer`, { body: { answer: "yes", fingerprint: task.fingerprint } });
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { error: "window_only", message: "Only the Agent OS window can say Yes." });
      assert.equal(s.runManager.started.length, 0);
      assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
    }
  );
  // the real check, as index.js builds it
  await withApp(
    (app, s, port) => app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: (req) => requestIsFromWindow(req, port) })),
    async ({ s, call, port }) => {
      const { task } = await s.manager.ask(ASK);
      const body = { answer: "yes", fingerprint: task.fingerprint };
      const url = `/api/tasks/${task.id}/answer`;
      for (const headers of [
        { "x-agent-os-token": sessionToken },
        { "x-agent-os-token": sessionToken, ...windowHeaders(port()), [PAGE_KEY_HEADER]: "wrong" },
        { cookie: `${cookieNameFor(port())}=${cookieSecret}` },
        { [PAGE_KEY_HEADER]: pageKey },
        {}
      ]) {
        const res = await call("POST", url, { body, headers });
        assert.equal(res.status, 403, JSON.stringify(Object.keys(headers)));
        assert.equal(res.body.error, "window_only");
      }
      assert.equal(s.runManager.started.length, 0);
      // the cookie AND the page key: the window
      const ok = await call("POST", url, { body, headers: windowHeaders(port()) });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.task.state, "working");
      assert.equal(s.runManager.started.length, 1);
    }
  );
});

test("'It has stopped' needs the window, like a Yes; it opens the lock and nothing else does", async () => {
  await withApp(
    (app, s, port) => {
      app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: (req) => requestIsFromWindow(req, port) }));
      app.post("/level", refuseTurningOnWhileComputerTaskWorks("enabled"), (_req, res) => res.json({ ok: true }));
    },
    async ({ s, call, port }) => {
      const { task } = await s.manager.ask({ ...ASK, access: "computer", apps: ["Notes"] });
      const url = `/api/tasks/${task.id}/ended`;
      await call("POST", `/api/tasks/${task.id}/answer`, { body: { answer: "yes", fingerprint: task.fingerprint }, headers: windowHeaders(port()) });
      s.runManager.stopRun = async (id) => s.runManager.finish(id, "stopped", [{ type: "system", text: "Hermes started working.", sessionId: "local-abc" }]);
      const stopped = await call("POST", `/api/tasks/${task.id}/stop`, { headers: windowHeaders(port()) });
      assert.deepEqual([stopped.body.task.state, stopped.body.task.holdsLock], ["stopped", true]);
      const held = await call("POST", "/level", { body: { enabled: true } });
      assert.equal(held.status, 409);
      assert.match(held.body.message, /^Hermes has not confirmed that it stopped/);
      assert.equal((await call("POST", "/level", { body: { enabled: false } })).status, 200, "lowering always works");
      for (const headers of [{}, { "x-agent-os-token": sessionToken }, { [PAGE_KEY_HEADER]: pageKey }]) {
        assert.equal((await call("POST", url, { headers })).status, 403);
      }
      assert.equal((await call("POST", "/level", { body: { enabled: true } })).status, 409, "a refused one opens nothing");
      const ok = await call("POST", url, { headers: windowHeaders(port()) });
      assert.deepEqual([ok.status, ok.body.task.holdsLock, ok.body.task.unconfirmed], [200, false, true]);
      assert.equal((await call("POST", "/level", { body: { enabled: true } })).status, 200);
      assert.equal((await call("POST", "/api/tasks/nope/ended", { headers: windowHeaders(port()) })).status, 404);
    }
  );
});

test("No and Stop work with the launch token too; bad bodies and ids are refused", async () => {
  await withApp(
    (app, s, port) => app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: (req) => requestIsFromWindow(req, port) })),
    async ({ s, call, port }) => {
      const a = (await s.manager.ask(ASK)).task;
      const b = (await s.manager.ask({ ...ASK, task: "other" })).task;
      const token = { "x-agent-os-token": sessionToken };
      let res = await call("POST", `/api/tasks/${a.id}/answer`, { body: { answer: "no", fingerprint: a.fingerprint }, headers: token });
      assert.equal(res.status, 200);
      assert.equal(res.body.task.state, "declined");
      const realStop = s.manager.stop;
      let stopOptions = null;
      s.manager.stop = (id, options) => {
        stopOptions = options;
        return realStop(id, options);
      };
      res = await call("POST", `/api/tasks/${b.id}/stop`, { headers: token });
      s.manager.stop = realStop;
      assert.deepEqual(stopOptions, { byPerson: true }, "the window's Stop counts as the person's");
      assert.equal(res.status, 200);
      assert.equal(res.body.task.state, "cancelled");
      res = await call("POST", `/api/tasks/${a.id}/answer`, { body: { answer: "no", fingerprint: a.fingerprint } });
      assert.equal(res.status, 409);
      assert.equal(res.body.error, "not_waiting");
      assert.equal(typeof res.body.message, "string");
      const c = (await s.manager.ask({ ...ASK, task: "third" })).task;
      res = await call("POST", `/api/tasks/${c.id}/answer`, { body: { answer: "no", fingerprint: "0".repeat(64) } });
      assert.equal(res.status, 409);
      assert.equal(res.body.error, "text_changed");
      for (const body of [{}, { answer: "maybe", fingerprint: c.fingerprint }, { answer: "yes" }, { answer: "no", fingerprint: 5 }]) {
        res = await call("POST", `/api/tasks/${c.id}/answer`, { body, headers: windowHeaders(port()) });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      for (const route of ["answer", "stop"]) {
        res = await call("POST", `/api/tasks/task_doesnotexist1/${route}`, { body: { answer: "no", fingerprint: "x" } });
        assert.equal(res.status, 404);
        assert.deepEqual(res.body, { error: "not_found" });
        res = await call("POST", `/api/tasks/..%2F..%2Fetc/${route}`, { body: { answer: "no", fingerprint: "x" } });
        assert.equal(res.status, 404);
      }
    }
  );
});

test("a Yes that Agent OS refuses is a 409 with the code and the plain message", async () => {
  await withApp(
    (app, s, port) => app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: (req) => requestIsFromWindow(req, port) })),
    async ({ s, call, port }) => {
      const { task } = await s.manager.ask(ASK);
      s.env.level = 0;
      const res = await call("POST", `/api/tasks/${task.id}/answer`, { body: { answer: "yes", fingerprint: task.fingerprint }, headers: windowHeaders(port()) });
      assert.equal(res.status, 409);
      assert.equal(res.body.error, "execution_gate_off");
      assert.match(res.body.message, /level 1/);
    }
  );
});

test("while a computer task works: a new key and the start switch ON are refused, and everything that lowers access still works", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-routes-"));
  const before = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    await withApp(
      (app) => app.use("/api/mcp-access", createMcpAccessRouter({ getPort: () => 1 })),
      async ({ call }) => {
        let res = await call("POST", "/api/mcp-access/key");
        assert.equal(res.status, 200, "a key can be made when no helper controls the Mac");
        res = await call("PUT", "/api/mcp-access/allow-start", { body: { on: true } });
        assert.equal(res.status, 200);
        setComputerTaskWorking("task_computerone");
        res = await call("POST", "/api/mcp-access/key");
        assert.equal(res.status, 409);
        assert.deepEqual(res.body, {
          ok: false,
          error: "computer_task_working",
          message: "A helper is controlling this Mac right now. You can change this when it is done, or stop it first."
        });
        res = await call("PUT", "/api/mcp-access/allow-start", { body: { on: true } });
        assert.equal(res.status, 409);
        assert.equal(res.body.error, "computer_task_working");
        res = await call("PUT", "/api/mcp-access/allow-start", { body: { on: false } });
        assert.equal(res.status, 200, "switching OFF always works");
        assert.equal(res.body.allowStart, false);
        res = await call("GET", "/api/mcp-access");
        assert.equal(res.status, 200);
        res = await call("DELETE", "/api/mcp-access/key");
        assert.equal(res.status, 200, "deleting the key always works");
        setComputerTaskWorking(null);
        res = await call("POST", "/api/mcp-access/key");
        assert.equal(res.status, 200, "and it is allowed again afterwards");
      }
    );
  } finally {
    if (before === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = before;
    await rm(home, { recursive: true, force: true });
  }
});

test("the safety level can go down but not up while a helper controls this Mac", async () => {
  await withApp(
    (app) => app.post("/gate", refuseTurningOnWhileComputerTaskWorks("enabled"), (_req, res) => res.json({ reached: true })),
    async ({ call }) => {
      assert.equal((await call("POST", "/gate", { body: { enabled: true } })).status, 200, "no helper at work: allowed");
      setComputerTaskWorking("task_computerone");
      // Every spelling of "on" that the handler in server/index.js accepts.
      for (const on of [true, "true", 1, "1"]) {
        const res = await call("POST", "/gate", { body: { enabled: on, confirm: true } });
        assert.equal(res.status, 409, JSON.stringify(on));
        assert.equal(res.body.error, "computer_task_working");
      }
      assert.equal((await call("POST", "/gate", { body: { enabled: false } })).status, 200, "turning it off always works");
      setComputerTaskWorking(null);
      assert.equal((await call("POST", "/gate", { body: { enabled: true } })).status, 200);
    }
  );
  // The real server puts that check in front of both switches, each with the field its handler reads.
  const index = await readFile(new URL("../server/index.js", import.meta.url), "utf8");
  assert.match(index, /app\.post\("\/api\/admin\/execution-gate", refuseTurningOnWhileComputerTaskWorks\("enabled"\),/);
  assert.match(index, /app\.post\("\/api\/admin\/machine-control", refuseTurningOnWhileComputerTaskWorks\("enable"\),/);
});
