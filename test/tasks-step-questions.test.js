// The switch "Don't ask me during a full task" (server/runtime/tasks/step-questions.js): off by default, only an exact
// `askSteps: false` in the file turns the questions off, and the setting is one of the files held steady while a full task works.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getAskSteps, setAskSteps } from "../server/runtime/tasks/step-questions.js";
import { PERMISSION_FILES } from "../server/runtime/tasks/permission-files.js";
import { runtimePaths } from "../server/runtime/store.js";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-stepq-"));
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

const file = () => path.join(runtimePaths().config, "step-questions.json");
async function put(text) {
  await mkdir(runtimePaths().config, { recursive: true });
  await writeFile(file(), text);
}

test("no file: the helper asks", async () => {
  await withHome(async () => assert.equal(await getAskSteps(), true));
});

test("a broken or odd file asks; only the exact false turns the questions off", async () => {
  await withHome(async () => {
    for (const text of ["", "{", "null", "[]", "42", '"x"', "{}", '{"askSteps":true}', '{"askSteps":"false"}', '{"askSteps":0}', '{"askSteps":null}', '{"askSteps":[false]}', '{"AskSteps":false}']) {
      await put(text);
      assert.equal(await getAskSteps(), true, `asks for: ${text}`);
    }
    await put('{"askSteps":false}');
    assert.equal(await getAskSteps(), false);
  });
});

test("setAskSteps writes the file, reads back, and refuses anything that is not true or false", async () => {
  await withHome(async () => {
    assert.deepEqual(await setAskSteps(false), { ask: false });
    assert.equal(await getAskSteps(), false);
    assert.equal(JSON.parse(await readFile(file(), "utf8")).askSteps, false);
    assert.deepEqual(await setAskSteps(true), { ask: true });
    assert.equal(await getAskSteps(), true);
    for (const bad of [undefined, null, "false", 0, 1, {}, []]) {
      await assert.rejects(() => setAskSteps(bad), (error) => error.status === 400);
    }
    assert.equal(await getAskSteps(), true, "a refused call changes nothing");
  });
});

test("the setting file is one of the files held steady while a full task works", () => {
  assert.ok(PERMISSION_FILES.includes("step-questions.json"));
});

// ---- the routes -----------------------------------------------------------------------------------------------

import express from "express";
import { readdirSync, readFileSync } from "node:fs";
import { cookieNameFor, cookieSecret, localSessionGate, PAGE_KEY_HEADER, pageKey, requestIsFromWindow } from "../server/runtime/local-session.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { fullTaskLockGuard, entriesFor } from "../server/runtime/tasks/full-lock-guard.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { createMcpKey, setMcpAllowStart } from "../server/runtime/mcp-access.js";

async function withRoutes(fn, { guard = false } = {}) {
  await withHome(async () => {
    const app = express();
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = () => server.address().port;
    app.use(localSessionGate(port));
    if (guard) app.use(fullTaskLockGuard());
    app.use(express.json());
    // a manager that has a route "/:id/..." of its own must never swallow the settings address
    app.use("/api/tasks", createTasksRouter({ manager: { list: async () => [] }, isWindow: (req) => requestIsFromWindow(req, port) }));
    const call = async (method, urlPath, { body, headers } = {}) => {
      const res = await fetch(`http://127.0.0.1:${port()}${urlPath}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const win = () => ({ cookie: `${cookieNameFor(port())}=${cookieSecret}`, [PAGE_KEY_HEADER]: pageKey });
    try {
      await fn({ call, win });
    } finally {
      setComputerTaskWorking(null);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test("GET and PUT /api/tasks/step-questions: the answer, both directions, and 400 for anything else", async () => {
  await withRoutes(async ({ call, win }) => {
    assert.deepEqual((await call("GET", "/api/tasks/step-questions", { headers: win() })).body, { ask: true });
    const off = await call("PUT", "/api/tasks/step-questions", { headers: win(), body: { ask: false } });
    assert.deepEqual([off.status, off.body], [200, { ask: false }]);
    assert.deepEqual((await call("GET", "/api/tasks/step-questions", { headers: win() })).body, { ask: false });
    const on = await call("PUT", "/api/tasks/step-questions", { headers: win(), body: { ask: true } });
    assert.deepEqual([on.status, on.body], [200, { ask: true }]);
    for (const body of [undefined, {}, { ask: "false" }, { ask: 0 }, { ask: null }, { on: false }, [], { ask: [false] }]) {
      const res = await call("PUT", "/api/tasks/step-questions", { headers: win(), body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await call("GET", "/api/tasks/step-questions", { headers: win() })).body, { ask: true }, "refused calls change nothing");
    // the address is not taken for a task id, nor answered for other methods
    assert.notEqual((await call("POST", "/api/tasks/step-questions/answer", { headers: win(), body: { answer: "no", fingerprint: "x" } })).status, 200);
  });
});

test("questions go OFF only from the Agent OS window itself, not with the launch token alone; turning them on works for both", async () => {
  await withRoutes(async ({ call, win }) => {
    const tokenOnly = { "x-agent-os-token": (await import("../server/runtime/local-session.js")).sessionToken };
    const refused = await call("PUT", "/api/tasks/step-questions", { headers: tokenOnly, body: { ask: false } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, "window_only");
    assert.deepEqual((await call("GET", "/api/tasks/step-questions", { headers: win() })).body, { ask: true });
    assert.equal((await call("PUT", "/api/tasks/step-questions", { headers: win(), body: { ask: false } })).status, 200);
    assert.equal((await call("PUT", "/api/tasks/step-questions", { headers: tokenOnly, body: { ask: true } })).status, 200);
  });
});

test("an MCP key does not open the address (no session = 401), and the key's own door is not a way to it", async () => {
  await withRoutes(async ({ call }) => {
    const made = await createMcpKey();
    await setMcpAllowStart(true);
    for (const method of ["GET", "PUT"]) {
      const res = await call(method, "/api/tasks/step-questions", { headers: { authorization: `Bearer ${made.key}` }, body: method === "PUT" ? { ask: false } : undefined });
      assert.equal(res.status, 401, method);
      assert.equal(res.body.error, "session_required");
    }
    assert.equal(await getAskSteps(), true);
  });
});

test("a held full lock refuses PUT (and nothing in the lock table names the address)", async () => {
  await withRoutes(
    async ({ call, win }) => {
      setComputerTaskWorking("task_aaaaaaaaaaaa", { access: "full" });
      const res = await call("PUT", "/api/tasks/step-questions", { headers: win(), body: { ask: false } });
      assert.equal(res.status, 409);
      assert.equal((await call("PUT", "/api/tasks/step-questions", { headers: win(), body: { ask: true } })).status, 409, "also towards 'ask': deny by default");
      assert.equal(entriesFor("PUT", "/api/tasks/step-questions").length, 0);
      assert.equal(entriesFor("PUT", "/api/tasks/step-questions/").length, 0);
      assert.equal(entriesFor("PUT", "/API/TASKS/STEP-QUESTIONS").length, 0);
      assert.equal((await call("GET", "/api/tasks/step-questions", { headers: win() })).status, 200, "looking stays open");
      setComputerTaskWorking(null);
      assert.equal((await call("PUT", "/api/tasks/step-questions", { headers: win(), body: { ask: false } })).status, 200);
    },
    { guard: true }
  );
});

test("no tool of a connected app and no stdio program can reach the setting: no file of server/runtime/mcp or the plug-in knows its route or code", () => {
  const seen = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/\.(js|mjs|ts|tsx|json|md)$/.test(entry.name)) seen.push(full);
    }
  };
  walk(path.resolve("server/runtime/mcp"));
  walk(path.resolve("plugin"));
  assert.ok(seen.length > 3);
  for (const full of seen) {
    const text = readFileSync(full, "utf8");
    // the bundled stdio program carries the list of held files (permission-files.js), so the bare file name may be there; the route and the code may not
    assert.equal(/askSteps|AskSteps|api\/tasks\/step-questions|tasks\/step-questions\.js/.test(text), false, `${path.relative(process.cwd(), full)} must not know the setting`);
  }
});
