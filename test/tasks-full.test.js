// Full access (a handed task that may use the web, files, commands and the screen together): the manager's rules, the
// lock that refuses every change except Stop / No / switching things off, and "It has stopped".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, test } from "node:test";
import express from "express";
import { TOOLS } from "../server/runtime/mcp/tool-definitions.js";
import { entriesFor, FULL_TASK_ALLOW, fullTaskLockGuard } from "../server/runtime/tasks/full-lock-guard.js";
import { computerTaskLockBody, FULL_TASK_LOCK_MESSAGE, isComputerTaskWorking, isFullTaskHolding, setComputerTaskWorking, usesScreen } from "../server/runtime/tasks/lock.js";
import { fingerprintOf, ONE_TASK_FULL_TEXT, resultNote, warningsFor } from "../server/runtime/tasks/manager.js";
import { holdsLock } from "../server/runtime/tasks/store.js";
import { ASK, makeTaskStack, sleep, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const FULL = { agent: "hermes", task: "Tidy my Downloads folder", access: "full", askedBy: "Claude Code" };
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });

test("usesScreen: computer and full only", () => {
  assert.deepEqual(["talk", "web", "computer", "full"].map(usesScreen), [false, false, true, true]);
});

test("ask full: no apps, one to three apps; only password apps and Agent OS itself are refused; only on a Mac", async () => {
  const s = await makeTaskStack();
  const none = await s.manager.ask(FULL);
  assert.equal(none.ok, true);
  assert.deepEqual([none.task.access, none.task.apps], ["full", []]);
  assert.equal((await s.manager.ask({ ...FULL, task: "b", apps: ["Notes", "Safari", "Mail"] })).ok, true);
  assert.equal((await s.manager.ask({ ...FULL, task: "c", apps: ["Notes", "Safari", "Mail", "Maps"] })).error, "invalid_apps");
  // A full task may run commands anyway, so Terminal protects nothing: it is free. System Settings is asked about while it works.
  assert.equal((await s.manager.ask({ ...FULL, task: "d", apps: ["Terminal"] })).ok, true);
  assert.equal((await s.manager.ask({ ...FULL, task: "d2", apps: ["Sneaky"] })).ok, true, "a link to Terminal is free too");
  assert.equal((await s.manager.ask({ ...FULL, task: "e", apps: ["System Settings"] })).ok, true);
  // never: password apps and Agent OS, by the name given and by the real name behind it
  const kc = await s.manager.ask({ ...FULL, task: "f", apps: ["Keychain Access"] });
  assert.deepEqual([kc.error, kc.message], ["invalid_apps", "Keychain Access holds passwords or is Agent OS itself, so a helper can't use it."]);
  assert.equal((await s.manager.ask({ ...FULL, task: "g", apps: ["1Password 7"] })).error, "invalid_apps");
  assert.equal((await s.manager.ask({ ...FULL, task: "h", apps: ["Sneakier"] })).error, "invalid_apps", "a link whose real name is Passwords");
  // a computer task is as strict as before
  assert.equal((await s.manager.ask({ ...ASK, access: "computer", task: "i", apps: ["Terminal"] })).error, "invalid_apps");
  assert.equal((await s.manager.ask({ ...ASK, access: "computer", task: "j", apps: ["System Settings"] })).error, "invalid_apps");
  const other = await makeTaskStack({ platform: "linux" });
  const refused = await other.manager.ask(FULL);
  assert.equal(refused.error, "mac_only");
  assert.equal(refused.message, "Full access works only on a Mac for now. Use talk or web instead.");
  const bad = await s.manager.ask({ ...FULL, access: "everything" });
  assert.equal(bad.message, "The access must be talk, web, computer or full.");
  assert.match((await s.manager.ask({ ...ASK, apps: ["Notes"] })).message, /Only a computer or full task can name apps/);
});

test("a full task whose app turned into a password app before the Yes is refused at the Yes", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask({ ...FULL, apps: ["Notes"] });
  s.apps.notes.realName = "Keychain Access";
  const refused = await yes(s, task);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "app_not_found");
  assert.equal(s.runManager.started.length, 0);
});

test("warnings for full: Hermes and OpenClaw with the screen, four lines then a browser line; part of the fingerprint", async () => {
  const hermes = warningsFor({ agent: "hermes", access: "full", apps: [], screen: true });
  assert.deepEqual(hermes, [
    "This lets Hermes use this whole Mac for this one task, until it ends (30 minutes at most): the web, your files, commands, and the screen, mouse and keyboard.",
    "It can read, change and delete your files, and use websites you are signed in to. A web page or file could try to mislead it. Hermes decides itself which commands are dangerous, and may delete files without asking. When it does ask, Agent OS asks you.",
    "It can't use password apps or Agent OS itself. It asks you before it uses a terminal window, another AI app or System Settings.",
    "The helper controls the mouse, so these questions protect against its mistakes, not against a program that wants to get around them.",
    "What it reads, in files and on the screen, goes to the AI model Hermes uses."
  ]);
  const claw = warningsFor({ agent: "openclaw", access: "full", apps: [], screen: true });
  assert.equal(claw[0], "This lets OpenClaw use this whole Mac for this one task, until it ends (30 minutes at most): the web, your files, commands, and the screen, mouse and keyboard.");
  assert.match(claw[1], /It does not check commands for danger first, and nothing stops it from opening places that hold keys or passwords\./);
  assert.equal(claw[2], hermes[2], "the same line for both helpers");
  assert.equal(claw[4], "What it reads, in files and on the screen, goes to the AI model OpenClaw uses.");
  // an OpenClaw without the screen still says the truth
  const blind = warningsFor({ agent: "openclaw", access: "full", apps: [], screen: false });
  assert.match(blind[0], /the web, your files and commands\. It can't use the screen, mouse or keyboard\.$/);
  assert.equal(blind.length, 3, "no app questions and no mouse for an OpenClaw without the screen");
  assert.equal(blind[2], "What it reads, in files and on web pages, goes to the AI model OpenClaw uses.");
  const withBrowser = warningsFor({ agent: "hermes", access: "full", apps: [{ name: "Notes" }, { name: "Safari" }], screen: true });
  assert.equal(withBrowser.length, 6);
  assert.match(withBrowser[5], /^Safari is a browser/);
  const s = await makeTaskStack({ fullHasScreen: () => true });
  const { task } = await s.manager.ask(FULL);
  assert.deepEqual(task.warnings, hermes);
  assert.equal(task.hasScreen, true);
  const record = { id: task.id, agent: "hermes", task: FULL.task, access: "full", appsResolved: [], askedBy: "Claude Code", reason: "", warnings: task.warnings };
  assert.equal(fingerprintOf(record), task.fingerprint);
  assert.notEqual(fingerprintOf({ ...record, warnings: task.warnings.slice(0, 2) }), task.fingerprint);
  assert.notEqual(fingerprintOf({ ...record, warnings: task.warnings.filter((line) => !/password apps/.test(line)) }), task.fingerprint, "the new line is part of what the Yes covers");
});

test("an OpenClaw full task with the screen may be given apps and reads like Hermes's; without it the old refusal stands", async () => {
  const seeing = await makeTaskStack({ openclawTasks: true, fullHasScreen: () => true });
  const ok = await seeing.manager.ask({ ...FULL, agent: "openclaw", apps: ["Notes"] });
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual([ok.task.apps, ok.task.hasScreen], [["Notes"], true]);
  assert.match(ok.task.warnings[0], /^This lets OpenClaw use this whole Mac for this one task.*screen, mouse and keyboard\.$/);
  // the Yes to it is its own permission, like Hermes's: level 2 is not needed
  seeing.env.machine = false;
  assert.equal((await yes(seeing, ok.task)).ok, true);
  const blind = await makeTaskStack({ openclawTasks: true, fullHasScreen: () => false });
  const refused = await blind.manager.ask({ ...FULL, agent: "openclaw", apps: ["Notes"] });
  assert.equal(refused.error, "invalid_apps");
  assert.equal((await blind.manager.ask({ ...FULL, agent: "openclaw" })).task.hasScreen, false);
});

test("the Yes to a full task is its own permission; without its sentence level 2 is needed", async () => {
  const s = await makeTaskStack();
  s.env.machine = false;
  const { task } = await s.manager.ask(FULL);
  assert.equal(task.blockedBy, null);
  assert.equal((await yes(s, task)).ok, true);
  await sleep(60);
  assert.equal((await s.manager.get(task.id)).state, "working");
  assert.equal(s.hermes.builds[0].access, "full");
  await s.manager.stop(task.id, { byPerson: true });
});

test("the lock: a full task working or unconfirmed holds it as FULL; every other Yes waits; it is released at the end", async () => {
  const calls = [];
  const s = await makeTaskStack({ lock: (id, options) => { calls.push([id, options]); setComputerTaskWorking(id, options); } });
  const full = (await s.manager.ask(FULL)).task;
  const talk = (await s.manager.ask(ASK)).task;
  assert.equal((await yes(s, full)).ok, true);
  assert.equal(isComputerTaskWorking(), true);
  assert.equal(isFullTaskHolding(), true);
  assert.equal(computerTaskLockBody().message, FULL_TASK_LOCK_MESSAGE);
  assert.equal((await yes(s, talk)).error, "computer_task_working");
  assert.equal((await s.manager.get(talk.id)).blockedBy.code, "computer_task_working");
  await s.manager.stop(full.id);
  assert.equal(isFullTaskHolding(), false);
  assert.equal((await yes(s, talk)).ok, true);
  assert.equal(calls.at(-1)[0], null, "released when it ends");
});

test("a computer task's lock is not the full lock", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask({ agent: "hermes", task: "x", access: "computer", apps: ["Notes"], askedBy: "Claude Code" });
  assert.equal((await yes(s, task)).ok, true);
  assert.equal(isComputerTaskWorking(), true);
  assert.equal(isFullTaskHolding(), false);
  await s.manager.stop(task.id);
});

test("an unconfirmed full task keeps the lock after a restart; computer's store rule is unchanged", () => {
  const over = { state: "stopped", unconfirmed: true };
  assert.equal(holdsLock({ ...over, access: "full" }), true);
  assert.equal(holdsLock({ ...over, access: "computer" }), true);
  assert.equal(holdsLock({ ...over, access: "web" }), false);
  assert.equal(holdsLock({ ...over, access: "full", endAccepted: true }), false);
});

test("result notes for full: a leftover program is said, a stop never claims it is clean", () => {
  assert.match(resultNote({ state: "done", access: "full", leftover: "npm run dev" }), /It is done, but a program it started is still running: npm run dev\. Press Stop to end it\./);
  assert.match(resultNote({ state: "done", access: "full", leftoverUnchecked: true }), /It is done, but Agent OS could not check whether a program it started is still running\. Press Stop to end it\./);
  assert.match(resultNote({ state: "failed", access: "full", leftover: "npm run dev" }), /A program it started is still running: npm run dev\. Press Stop to end it\./);
  assert.doesNotMatch(resultNote({ state: "done", access: "web", leftover: "npm run dev" }), /still running/, "only a full task lists programs");
  assert.equal(resultNote({ state: "done", access: "full" }), "Agent OS did not check this answer itself.");
  for (const state of ["stopped", "timed_out", "interrupted"]) {
    assert.match(resultNote({ state, access: "full" }), /A program that detached itself may still be running\./);
    assert.doesNotMatch(resultNote({ state, access: "computer" }), /detached/);
  }
  assert.doesNotMatch(resultNote({ state: "stopped", access: "web" }), /detached/);
});

// A full task whose run ended normally while Hermes lists a command as running (or could not be asked).
async function endedWithProgram(data) {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(FULL);
  await yes(s, task);
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.emit(runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  s.runManager.emit(runId, { type: "system", text: "A program it started is still running: npm run dev", data });
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "All tidy.", data: { outcome: "completed" } }]);
  const done = await until(async () => {
    const view = await s.manager.get(task.id);
    return view.state === "done" ? view : null;
  });
  return { s, task, done };
}

test("a finished full task with a listed command: the answer goes out at once, the lock stays, the card says what to press", async () => {
  const { s, task, done } = await endedWithProgram({ leftover: "npm run dev" });
  assert.equal(done.answer, "All tidy.");
  assert.equal(done.holdsLock, true);
  assert.equal(done.unconfirmed, true);
  assert.equal(isFullTaskHolding(), true);
  assert.match(done.note, /It is done, but a program it started is still running: npm run dev\. Press Stop to end it\./);
  assert.equal((await yes(s, (await s.manager.ask({ ...FULL, task: "another" })).task)).error, "computer_task_working");
  // Stop runs the process.stop path (interruptTask with the full access) and, when Hermes says it is over, the lock opens
  let asked = null;
  s.hermes.interruptTask = async (args) => {
    asked = args;
    return { ended: true };
  };
  const view = await s.manager.stop(task.id, { byPerson: true });
  assert.equal(asked.access, "full");
  assert.equal(asked.sessionId, "sess1");
  assert.equal(view.holdsLock, false);
  assert.equal(view.state, "done");
  assert.equal(isFullTaskHolding(), false);
  assert.match(view.note, /The programs it started were ended\./);
});

test("a listed command that Stop could not end keeps the lock; 'It has stopped' passes Hermes's own check or is refused", async () => {
  const { s, task } = await endedWithProgram({ leftover: "npm run dev" });
  s.hermes.interruptTask = async () => ({ ended: false });
  assert.equal((await s.manager.stop(task.id, { byPerson: true })).holdsLock, true);
  assert.equal((await s.manager.acceptEnd(task.id)).refused.code, "hermes_still_working");
  assert.equal(isFullTaskHolding(), true);
  s.hermes.interruptTask = async () => ({ ended: true });
  assert.equal((await s.manager.acceptEnd(task.id)).holdsLock, false);
  assert.equal(isFullTaskHolding(), false);
});

test("a full task that could not be checked for programs keeps the lock the same way", async () => {
  const { done } = await endedWithProgram({ leftoverUnchecked: true });
  assert.equal(done.holdsLock, true);
  assert.match(done.note, /It is done, but Agent OS could not check whether a program it started is still running\. Press Stop to end it\./);
  assert.equal(done.answer, "All tidy.");
});

test("a task that is done and lists nothing does not keep the lock", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(FULL);
  await yes(s, task);
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "ok", data: { outcome: "completed" } }]);
  const done = await until(async () => {
    const view = await s.manager.get(task.id);
    return view.state === "done" ? view : null;
  });
  assert.equal(done.holdsLock, false);
  assert.equal(isFullTaskHolding(), false);
});

// ---- "It has stopped" -------------------------------------------------------------------------------------------

async function unconfirmedFull(answer) {
  const s = await makeTaskStack();
  s.hermes.interruptTask = async () => (typeof answer === "function" ? answer() : answer);
  const { task } = await s.manager.ask(FULL);
  await yes(s, task);
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.emit(runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  s.hermes.interruptTask = async () => ({ ended: false });
  await s.manager.stop(task.id, { byPerson: true });
  s.hermes.interruptTask = async () => (typeof answer === "function" ? answer() : answer);
  await until(async () => (await s.manager.get(task.id)).holdsLock);
  return { s, task };
}

test("'It has stopped' for full: released when Hermes says it is over; refused when it still works or does not answer; released when no gateway answers", async () => {
  const still = await unconfirmedFull({ ended: false });
  const refusedStill = await still.s.manager.acceptEnd(still.task.id);
  assert.equal(refusedStill.refused.message, "Hermes says it is still working on this. Press Stop again.");
  assert.equal(isFullTaskHolding(), true);

  const silent = await unconfirmedFull({ ended: false, error: "Hermes could not attach" });
  assert.equal((await silent.s.manager.acceptEnd(silent.task.id)).refused.message, "Hermes did not answer, so Agent OS can't tell. Quit Hermes, then press this again.");
  assert.equal(isFullTaskHolding(), true);

  const over = await unconfirmedFull({ ended: true });
  const view = await over.s.manager.acceptEnd(over.task.id);
  assert.equal(view.holdsLock, false);
  assert.equal(isFullTaskHolding(), false);

  const gone = await unconfirmedFull({ ended: false, error: "x", noGateway: true });
  const goneView = await gone.s.manager.acceptEnd(gone.task.id);
  assert.equal(goneView.holdsLock, false);
  assert.match(goneView.note, /Hermes is not running, so Agent OS could not check\. Programs it started may still be running\./);
  assert.equal(isFullTaskHolding(), false);
});

test("'It has stopped': a Hermes that detect() calls 'not installed' does NOT release (it may still run); it is not asked to stop either", async () => {
  const s = await unconfirmedFull({ ended: true });
  s.s.hermes.detected = { installed: false };
  let asked = 0;
  s.s.hermes.interruptTask = async () => {
    asked += 1;
    return { ended: true };
  };
  const refused = await s.s.manager.acceptEnd(s.task.id);
  assert.equal(refused.refused.message, "Hermes did not answer, so Agent OS can't tell. Quit Hermes, then press this again.");
  assert.equal(isFullTaskHolding(), true);
  assert.equal(asked, 0);
});

// ---- the lock refuses every change except a short list --------------------------------------------------------

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function call(server, method, url, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method, path: url, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(payload || undefined);
  });
}

// An app that answers 200 to everything that gets past the guard, and shows whether the body arrived parsed.
async function guarded() {
  const app = express();
  app.use(fullTaskLockGuard());
  app.use(express.json({ strict: false, type: () => true }));
  app.all("*", (req, res) => res.json({ ok: true, body: req.body ?? null }));
  return listen(app);
}

const TASK = "task_abcdef1234567890";

test("while a full task holds the lock: Yes by window, Yes by chat, pairing, gate on, machine control on, allow-start on, a new key, give_task and start_run are all refused", async () => {
  setComputerTaskWorking("task_x", { access: "full" });
  const server = await guarded();
  try {
    for (const [method, url, body] of [
      ["POST", `/api/tasks/${TASK}/answer`, { answer: "yes", fingerprint: "x" }],
      ["POST", `/chat/tasks/${TASK}/answer`, { answer: "yes", fingerprint: "x" }],
      ["POST", `/api/tasks/${TASK}/answer`, {}],
      ["POST", `/chat/pair`, {}],
      ["POST", `/chat/tasks/${TASK}/showing`, { on: true }],
      ["POST", `/api/chat-answer/allow`, {}],
      ["POST", `/api/admin/execution-gate`, { enabled: true, confirm: true }],
      ["POST", `/api/admin/execution-gate`, {}],
      ["POST", `/api/admin/machine-control`, { enable: true }],
      ["PUT", `/api/mcp-access/allow-start`, { on: true }],
      ["PUT", `/api/mcp-access/local-connect`, { on: true }],
      ["POST", `/api/mcp-access/key`, {}],
      ["POST", `/api/session/other`, {}],
      ["POST", `/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "give_task", arguments: {} } }],
      ["POST", `/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_run", arguments: {} } }],
      ["POST", `/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_agent_os", arguments: {} } }],
      ["POST", `/mcp`, { jsonrpc: "2.0", id: 1, method: "agent-os/open-page" }],
      ["POST", `/hooks/sessions/abc/other`, {}],
      ["POST", `/hooks/anything`, {}],
      ["PUT", `/hooks/sessions/abc`, {}],
      ["POST", `/API/TASKS/${TASK}/answer`, { answer: "yes" }],
      ["POST", `/api/tasks/${TASK}/answer`, "not json"]
    ]) {
      const res = await call(server, method, url, body);
      assert.equal(res.status, 409, `${method} ${url} ${JSON.stringify(body)}`);
      assert.equal(JSON.parse(res.text).message, FULL_TASK_LOCK_MESSAGE);
    }
    // Reading stays open.
    for (const url of ["/api/tasks", "/api/execution-gate", "/api/mcp-access"]) assert.equal((await call(server, "GET", url)).status, 200);
  } finally {
    server.close();
  }
});

test("while a full task holds the lock: Stop, No, switching things off and the page's own sign-in still work", async () => {
  setComputerTaskWorking("task_x", { access: "full" });
  const server = await guarded();
  try {
    for (const [method, url, body] of [
      ["POST", `/api/tasks/${TASK}/stop`, {}],
      ["POST", `/api/tasks/${TASK}/answer`, { answer: "no", fingerprint: "x" }],
      ["POST", `/chat/tasks/${TASK}/answer`, { answer: "no", fingerprint: "x" }],
      ["POST", `/api/tasks/${TASK}/ended`, {}],
      ["POST", `/api/runs/run_abc123/stop`, {}],
      ["POST", `/api/sessions/s1/stop`, {}],
      ["POST", `/api/admin/execution-gate`, { enabled: false }],
      ["POST", `/api/admin/machine-control`, { enable: false }],
      ["PUT", `/api/mcp-access/allow-start`, { on: false }],
      ["PUT", `/api/mcp-access/local-connect`, { on: false }],
      ["DELETE", `/api/mcp-access/key`],
      ["POST", `/api/chat-answer/refuse`, {}],
      ["DELETE", `/api/chat-answer`],
      ["POST", `/api/session/claim`, {}],
      ["POST", `/api/session/claim-open`, {}],
      ["DELETE", `/mcp`],
      ["POST", `/hooks/sessions/abc`, { hook_event_name: "Stop" }],
      ["POST", `/hooks/sessions/abc_1/status`, { model: {} }],
      ...["initialize", "ping", "tools/list", "notifications/initialized"].map((method) => ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method }]),
      ...["get_task", "stop_task", "stop_run", "list_agents", "get_safety_level", "list_runs", "get_run"].map((name) => ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }])
    ]) {
      const res = await call(server, method, url, body);
      assert.equal(res.status, 200, `${method} ${url} ${JSON.stringify(body)}`);
      if (body !== undefined) assert.deepEqual(JSON.parse(res.text).body, body, "the route still finds the body, parsed");
    }
  } finally {
    server.close();
  }
});

// Found live (2026-12-28): the server was started anew while the end of a full task was not confirmed. The page was locked, and
// opening it was refused as well, so nobody could say "It has stopped".
test("a full task that is over but not confirmed: the plug-in's program may open the page; everything else stays refused", async () => {
  setComputerTaskWorking("task_x", { access: "full", unconfirmed: true });
  const server = await guarded();
  try {
    const mcp = (rest) => call(server, "POST", "/mcp", { jsonrpc: "2.0", id: 1, ...rest });
    assert.equal((await mcp({ method: "agent-os/open-page" })).status, 200);
    assert.equal((await mcp({ method: "tools/call", params: { name: "give_task", arguments: {} } })).status, 409);
    assert.equal((await call(server, "POST", `/api/tasks/${TASK}/answer`, { answer: "yes" })).status, 409);
  } finally {
    server.close();
  }
});

test("when the task is over, or for a computer task, nothing is refused by this guard", async () => {
  const server = await guarded();
  try {
    for (const lock of [() => setComputerTaskWorking(null), () => setComputerTaskWorking("task_x", { access: "computer" }), () => setComputerTaskWorking("task_x", { access: "full", unconfirmed: true })]) {
      lock();
      const res = await call(server, "POST", `/api/tasks/${TASK}/answer`, { answer: "yes" });
      assert.equal(res.status, lock.toString().includes("full") ? 409 : 200);
    }
    setComputerTaskWorking(null);
    assert.equal((await call(server, "POST", "/mcp", { method: "tools/call", params: { name: "give_task" } })).status, 200);
  } finally {
    server.close();
  }
});

test("every non-GET route of the app is refused while a full task holds the lock, unless it is in the table", async () => {
  const source = readFileSync(path.resolve("server/index.js"), "utf8");
  const routes = [...source.matchAll(/^\s*app\.(post|put|patch|delete)\(\s*"([^"]+)"/gm)].map((m) => [m[1].toUpperCase(), m[2]]);
  const mounts = [...source.matchAll(/^\s*app\.use\(\s*"(\/[^"]*)"/gm)].map((m) => m[1]);
  assert.ok(routes.length > 50 && mounts.length > 10, "the scan found the routes");
  const cases = [
    ...routes,
    ...mounts.flatMap((mount) => ["POST", "PUT", "PATCH", "DELETE"].flatMap((method) => [[method, mount], [method, `${mount}/new-route`], [method, `${mount}/x/y/z`]]))
  ].map(([method, route]) => [method, route.replace(/:[A-Za-z]+/g, "abc123")]);
  setComputerTaskWorking("task_x", { access: "full" });
  const server = await guarded();
  try {
    let allowed = 0;
    for (const key of new Set(cases.map((c) => `${c[0]} ${c[1]}`))) {
      const [method, url] = key.split(" ");
      const res = await call(server, method, url, {});
      if (entriesFor(method, url).length > 0) allowed += 1;
      else assert.equal(res.status, 409, `${key} must be refused by default`);
    }
    assert.ok(allowed >= 3, "some of the app's own routes are in the table (stop, execution gate, machine control)");
  } finally {
    server.close();
  }
});

test("the table is short, every entry says what it is for, and give_task is not in it", () => {
  assert.ok(FULL_TASK_ALLOW.length <= 21);
  for (const entry of FULL_TASK_ALLOW) assert.ok(entry.what && entry.method && entry.path instanceof RegExp);
  assert.ok(!JSON.stringify(FULL_TASK_ALLOW.map((entry) => entry.what)).match(/give|start run/i));
});

test("tool definitions: give_task offers full, with its help sentence, and apps are optional for it", () => {
  const give = TOOLS.find((tool) => tool.name === "give_task");
  assert.deepEqual(give.inputSchema.properties.access.enum, ["talk", "web", "computer", "full"]);
  const help = give.inputSchema.properties.access.description;
  assert.match(help, /full: the normal choice for every task that is more than thinking or reading the web: the helper may use this whole Mac, the web, files, commands, screen, mouse and keyboard\./);
  assert.match(help, /locks Agent OS until it is done/);
  assert.match(help, /works only on a Mac: on another system it is refused and the answer says so/);
  assert.match(help, /talk, web or computer only when that is clearly enough, or the person asked for less/);
  assert.match(give.inputSchema.properties.apps.description, /Optional for full/);
  assert.equal(ONE_TASK_FULL_TEXT("Hermes").includes("30 minutes at most"), true);
});

// ---- Claude Code's hints (/hooks) pass; nothing that answers or starts does ---------------------------------------

test("hooks: only the two hint posts are in the table, and nothing a hook does can answer a permission or start something", () => {
  const hooks = FULL_TASK_ALLOW.filter((entry) => /hooks/.test(entry.path.source));
  assert.equal(hooks.length, 2);
  const router = readFileSync(path.resolve("server/runtime/sessions/hooks.js"), "utf8");
  assert.deepEqual([...router.matchAll(/router\.(post|get|put|delete|patch|all)\("([^"]+)"/g)].map((m) => `${m[1]} ${m[2]}`), ["post /sessions/:id", "post /sessions/:id/status"]);
  const manager = readFileSync(path.resolve("server/runtime/sessions/manager.js"), "utf8");
  for (const name of ["onHook", "onStatusLine"]) {
    const from = manager.indexOf(`  function ${name}(`);
    const body = manager.slice(from, manager.indexOf("\n  }\n", from));
    assert.ok(body.length > 100, name);
    for (const bad of ["typeInto", "write(", "startRun", "answer(", "create(", "resume(", "restart(", "spawn", "exec"]) assert.ok(!body.includes(bad), `${name} must not call ${bad}`);
  }
  // the mapped events only carry signals, a label, a limit hint and a few flags
  const mapped = readFileSync(path.resolve("server/runtime/sessions/hooks.js"), "utf8");
  assert.ok(!/typeInto|startRun|\.answer\(/.test(mapped));
});

test("the manager learns from the helper's own adapter whether it has the screen in a full task, and keeps it on the task", async () => {
  const s = await makeTaskStack({ openclawTasks: true });
  s.openclaw.taskSupport = (_detected, access) => (access === "full" ? { ok: true, screen: true } : { ok: true });
  const { task } = await s.manager.ask({ ...FULL, agent: "openclaw", apps: ["Notes"] });
  assert.equal(task.hasScreen, true);
  assert.match(task.warnings[0], /screen, mouse and keyboard\.$/);
  s.openclaw.taskSupport = () => ({ ok: true, screen: false });
  assert.equal((await s.manager.get(task.id)).hasScreen, true, "what the card showed stays");
});
