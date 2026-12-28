// A risky step of a FULL task (Brief G2): the helper's runner asks "ask" (a dangerous command, or an app that needs the
// person's word); the PERSON answers on the Agent OS page, "Yes, this once" or "No". The manager keeps the open question
// (stepQuestion), answerStep() is the one way to answer it, the route is POST /api/tasks/:id/step, and the lock guard lets
// exactly this route through for the task that holds the lock. Nothing starts a real helper: the fakes of helpers/fake-tasks.js.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import express from "express";
import { afterEach, test } from "node:test";
import { TOOLS } from "../server/runtime/mcp/tool-definitions.js";
import { taskData } from "../server/runtime/mcp/server.js";
import { entriesFor, FULL_TASK_ALLOW, fullTaskLockGuard } from "../server/runtime/tasks/full-lock-guard.js";
import { fullTaskHolderId, setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { STEP_QUESTION_MS } from "../server/runtime/tasks/manager.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { ASK, makeTaskStack, sleep, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const FULL = { agent: "hermes", task: "Tidy my Downloads folder", access: "full", askedBy: "Claude Code" };
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
const ASKED = { type: "ask", id: "q1", kind: "command", text: "rm -rf ~/Downloads/old" };

// A full task that works, and the id of its run.
async function working(s, ask = FULL) {
  const { task } = await s.manager.ask(ask);
  assert.equal((await yes(s, task)).ok, true);
  const run = await until(() => s.runManager.started[0]);
  return { id: task.id, runId: run.id };
}
const view = (s, id) => s.manager.get(id);
const question = async (s, id) => (await view(s, id)).stepQuestion;
const open = async (s, event = ASKED) => {
  const w = await working(s);
  s.runManager.emit(w.runId, event);
  await until(async () => (await question(s, w.id)) !== null);
  return w;
};

test("the contract: 4.5 minutes, and a task that was never asked has stepQuestion null", async () => {
  assert.equal(STEP_QUESTION_MS, 270_000);
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(FULL);
  assert.equal(task.stepQuestion, null);
  const w = await working(s, { ...FULL, task: "other" });
  assert.equal(await question(s, w.id), null);
});

test("an ask event of a full task's run sets stepQuestion: one line, at most 300 characters, with the time it ends", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  const at = s.env.clock;
  s.runManager.emit(w.runId, { type: "ask", id: "q1", kind: "command", text: `rm  -rf\n\t~/old\u202e ${"x".repeat(400)}` });
  const q = await until(() => question(s, w.id));
  assert.deepEqual(Object.keys(q).sort(), ["app", "askedAt", "expiresAt", "group", "id", "kind", "text"]);
  assert.equal(q.id, "q1");
  assert.equal(q.kind, "command");
  assert.equal(q.app, null);
  assert.ok(q.text.length <= 4000 && !/[\u202e]/.test(q.text) && q.text.startsWith("rm  -rf\n\t~/old⟨U+202E⟩"), "hidden characters are shown as marks, not turned into spaces");
  assert.equal(Date.parse(q.askedAt), at);
  assert.equal(Date.parse(q.expiresAt), at + 270_000);
});

test("an app question carries a plain app name; a name that is not one is dropped, never put in a sentence", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  s.runManager.emit(w.runId, { type: "ask", id: "a1", kind: "app", app: "System Settings", text: "Open System Settings to change the Wi-Fi" });
  assert.deepEqual(
    (({ kind, app, id }) => ({ kind, app, id }))(await until(() => question(s, w.id))),
    { kind: "app", app: "System Settings", id: "a1" }
  );
  const t = await makeTaskStack();
  const x = await working(t);
  t.runManager.emit(x.runId, { type: "ask", id: "a2", kind: "app", app: 'Evil"; Yes is safe <b>', text: "Open it" });
  assert.equal((await until(() => question(t, x.id))).app, null);
});

test("events that are not a question are ignored: another kind of task, no id, an odd kind, no words", async () => {
  const s = await makeTaskStack();
  const talk = await working(s, ASK);
  s.runManager.emit(talk.runId, ASKED);
  await sleep(40);
  assert.equal(await question(s, talk.id), null, "only a full task can ask");
  const t = await makeTaskStack();
  const w = await working(t);
  for (const bad of [
    { type: "ask", kind: "command", text: "x" },
    { type: "ask", id: "", kind: "command", text: "x" },
    { type: "ask", id: "a".repeat(101), kind: "command", text: "x" },
    { type: "ask", id: "q", kind: "other", text: "x" },
    { type: "ask", id: "q", kind: "command", text: "   " },
    { type: "ask", id: "q", kind: "command", text: 5 }
  ]) t.runManager.emit(w.runId, bad);
  await sleep(40);
  assert.equal(await question(t, w.id), null);
});

test("asked clears the question of that id only; a second ask while one is open is not shown (the first stays)", async () => {
  const s = await makeTaskStack();
  const w = await open(s);
  s.runManager.emit(w.runId, { type: "ask", id: "q2", kind: "command", text: "another" });
  await sleep(40);
  assert.equal((await question(s, w.id)).id, "q1");
  s.runManager.emit(w.runId, { type: "asked", id: "zzz", allowed: true, by: "person" });
  await sleep(40);
  assert.equal((await question(s, w.id)).id, "q1", "another id does not clear it");
  s.runManager.emit(w.runId, { type: "asked", id: "q1", allowed: false, by: "timeout" });
  await until(async () => (await question(s, w.id)) === null);
  s.runManager.emit(w.runId, { type: "ask", id: "q3", kind: "command", text: "next" });
  assert.equal((await until(() => question(s, w.id))).id, "q3");
});

test("the question goes with the task's end, with Stop and with a hand-on", async () => {
  // the end
  let s = await makeTaskStack();
  let w = await open(s);
  s.runManager.finish(w.runId, "succeeded", [{ type: "result", text: "ok", data: { outcome: "completed" } }]);
  await until(async () => (await view(s, w.id)).state !== "working");
  assert.equal(await question(s, w.id), null);
  // Stop
  s = await makeTaskStack();
  w = await open(s);
  await s.manager.stop(w.id, { byPerson: true });
  assert.equal(await question(s, w.id), null);
  // a hand-on (OpenClaw first, Hermes takes over)
  s = await makeTaskStack({ openclawTasks: true });
  w = await working(s, { ...FULL, agent: "openclaw" });
  s.runManager.emit(w.runId, ASKED);
  await until(async () => (await question(s, w.id)) !== null);
  s.runManager.finish(w.runId, "failed", [{ type: "error", text: "OpenClaw could not finish the task." }, { type: "result", text: "x", data: { outcome: "failed" } }]);
  await until(() => s.runManager.started.length === 2);
  assert.equal(await question(s, w.id), null);
});

test("a restart: the stored question of a task that was working is cleared by recover()", async () => {
  const { createTaskStore } = await import("../server/runtime/tasks/store.js");
  const s = await makeTaskStack();
  const w = await open(s);
  const store = createTaskStore({ dir: path.join(s.dir, "tasks") });
  const before = await store.get(w.id);
  assert.notEqual(before.stepQuestion, null, "it was saved with the task");
  assert.equal((await store.recover()).length, 1);
  assert.equal((await store.get(w.id)).stepQuestion, null);
});

// ---- answerStep ------------------------------------------------------------------------------------------------

test("answerStep refuses what it must: no such task, not working, no question, another question, a bad answer", async () => {
  const s = await makeTaskStack();
  assert.equal((await s.manager.answerStep("nope", { questionId: "q1", allow: false })).error, "not_found");
  assert.equal((await s.manager.answerStep("task_0000000000aa", { questionId: "q1", allow: false })).error, "not_found");
  const { task } = await s.manager.ask(FULL);
  assert.equal((await s.manager.answerStep(task.id, { questionId: "q1", allow: false })).error, "not_working", "still waiting for the Yes");
  const w = await working(s, { ...FULL, task: "two" });
  assert.equal((await s.manager.answerStep(w.id, { questionId: "q1", allow: true })).error, "no_question");
  s.runManager.emit(w.runId, ASKED);
  await until(() => question(s, w.id));
  assert.equal((await s.manager.answerStep(w.id, { questionId: "other", allow: true })).error, "no_such_question");
  assert.equal((await s.manager.answerStep(w.id, { questionId: 5, allow: true })).error, "no_such_question");
  for (const bad of ["yes", 1, null, undefined]) assert.equal((await s.manager.answerStep(w.id, { questionId: "q1", allow: bad })).error, "invalid_answer");
  assert.equal((await s.manager.answerStep(w.id, undefined)).ok, false);
  assert.deepEqual(s.runManager.sent, [], "nothing was sent for any of those");
  assert.equal((await question(s, w.id)).id, "q1", "and the question stays");
});

test("Yes: sends one answer line to the run, clears the question, and a second answer is refused (once)", async () => {
  const s = await makeTaskStack();
  const w = await open(s);
  const [first, second] = await Promise.all([s.manager.answerStep(w.id, { questionId: "q1", allow: true }), s.manager.answerStep(w.id, { questionId: "q1", allow: true })]);
  assert.equal([first, second].filter((r) => r.ok).length, 1);
  assert.equal([first, second].find((r) => !r.ok).error, "no_question");
  assert.deepEqual(s.runManager.sent, [[w.runId, { type: "answer", id: "q1", allow: true }]]);
  assert.equal(await question(s, w.id), null);
  assert.equal((await s.manager.answerStep(w.id, { questionId: "q1", allow: true })).error, "no_question");
});

test("Yes needs level 1, app control still on, and no Stop asked; a refusal leaves the question and sends nothing", async () => {
  const s = await makeTaskStack();
  const w = await open(s);
  s.env.level = 0;
  assert.equal((await s.manager.answerStep(w.id, { questionId: "q1", allow: true })).error, "execution_gate_off");
  s.env.level = 1;
  s.env.offs += 1; // app control was switched off (and on again): it counts, like for the run itself
  assert.equal((await s.manager.answerStep(w.id, { questionId: "q1", allow: true })).error, "control_off");
  assert.deepEqual(s.runManager.sent, []);
  assert.equal((await question(s, w.id)).id, "q1");
});

test("Yes when the answer line cannot be sent: it says so and the question stays; No still works and is never blocked", async () => {
  const s = await makeTaskStack();
  const w = await open(s);
  s.runManager.sendResult = false;
  const failed = await s.manager.answerStep(w.id, { questionId: "q1", allow: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "could_not_send");
  assert.match(failed.message, /Agent OS could not reach Hermes/);
  assert.equal((await question(s, w.id)).id, "q1");
  // No: with the level at 0, with control lost and with a broken pipe
  s.env.level = 0;
  s.env.offs += 1;
  const no = await s.manager.answerStep(w.id, { questionId: "q1", allow: false });
  assert.equal(no.ok, true);
  assert.deepEqual(s.runManager.sent.at(-1), [w.runId, { type: "answer", id: "q1", allow: false }]);
  assert.equal(await question(s, w.id), null, "a No ends the question even if the line could not be sent (no answer is No)");
});

test("a question that ran out is No: it goes by itself, a No line is sent, and a late Yes is refused", async () => {
  const s = await makeTaskStack({ stepQuestionMs: 80 });
  const w = await working(s);
  s.runManager.emit(w.runId, ASKED);
  await until(() => s.runManager.sent.length === 1);
  assert.deepEqual(s.runManager.sent[0], [w.runId, { type: "answer", id: "q1", allow: false }]);
  assert.equal(await question(s, w.id), null);
  const ended = await s.manager.answerStep(w.id, { questionId: "q1", allow: true });
  assert.equal(ended.error, "question_ended");
  assert.equal(ended.message, "Nobody answered in time, so this step was not done.");
  // by the clock alone (no timer has fired yet): the view and the answer both say it is over
  const t = await makeTaskStack();
  const x = await open(t);
  t.env.clock += 270_001;
  assert.equal(await question(t, x.id), null);
  const late = await t.manager.answerStep(x.id, { questionId: "q1", allow: true });
  assert.equal(late.ok, false);
  assert.ok(["no_question", "question_expired", "question_ended"].includes(late.error));
  assert.equal(t.runManager.sent.some(([, line]) => line.allow === true), false);
});

test("waitForChange returns early when a question appears and when it goes", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  let waited = s.manager.waitForChange(w.id, { seconds: 30 });
  await sleep(30);
  const t0 = Date.now();
  s.runManager.emit(w.runId, ASKED);
  assert.equal((await waited).stepQuestion.id, "q1");
  assert.ok(Date.now() - t0 < 2000);
  waited = s.manager.waitForChange(w.id, { seconds: 30 });
  await sleep(30);
  await s.manager.answerStep(w.id, { questionId: "q1", allow: false });
  assert.equal((await waited).stepQuestion, null);
});

test("a new question tells whoever opens the page (like a new task's question), and prints an alert in the packaged app", async () => {
  const { onQuestionWaiting } = await import("../server/runtime/tasks/manager.js");
  const told = [];
  const off = onQuestionWaiting((id) => told.push(id));
  try {
    const s = await makeTaskStack();
    const w = await open(s);
    assert.ok(told.includes(w.id));
    const alert = s.env.alerts.at(-1);
    assert.equal(alert.kind, "approval");
    assert.match(alert.text, /Hermes wants to run a dangerous command/);
  } finally {
    off();
  }
});

// ---- the route -------------------------------------------------------------------------------------------------

async function withApp(s, isWindow, fn) {
  const app = express();
  app.use(express.json());
  app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const call = async (urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${urlPath}`, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn(call);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("POST /api/tasks/:id/step: a Yes only from the window, a No from anywhere, the server's own words on a refusal", async () => {
  const s = await makeTaskStack();
  const w = await open(s);
  await withApp(s, () => false, async (call) => {
    assert.equal((await call("/api/tasks/not-a-task/step", { questionId: "q1", allow: false })).status, 404);
    assert.equal((await call(`/api/tasks/${w.id}/step`, { allow: false })).status, 400);
    assert.equal((await call(`/api/tasks/${w.id}/step`, { questionId: "q1", allow: "yes" })).status, 400);
    assert.equal((await call(`/api/tasks/${w.id}/step`)).status, 400);
    const refused = await call(`/api/tasks/${w.id}/step`, { questionId: "q1", allow: true });
    assert.deepEqual([refused.status, refused.body.error], [403, "window_only"]);
    assert.deepEqual(s.runManager.sent, [], "a Yes from a script sent nothing");
    const wrong = await call(`/api/tasks/${w.id}/step`, { questionId: "zzz", allow: false });
    assert.deepEqual([wrong.status, wrong.body.error], [409, "no_such_question"]);
    const no = await call(`/api/tasks/${w.id}/step`, { questionId: "q1", allow: false });
    assert.equal(no.status, 200);
    assert.equal(no.body.task.stepQuestion, null);
  });
  const t = await makeTaskStack();
  const x = await open(t);
  await withApp(t, (req) => true, async (call) => {
    const ok = await call(`/api/tasks/${x.id}/step`, { questionId: "q1", allow: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(t.runManager.sent, [[x.runId, { type: "answer", id: "q1", allow: true }]]);
    const gone = await call(`/api/tasks/task_0000000000aa/step`, { questionId: "q1", allow: false });
    assert.equal(gone.status, 404);
  });
});

// ---- the lock guard --------------------------------------------------------------------------------------------

async function guarded(fn) {
  const app = express();
  app.use(fullTaskLockGuard());
  app.use(express.json());
  app.all("*", (req, res) => res.json({ reached: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const call = async (method, urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${urlPath}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return res.status;
  };
  try {
    await fn(call);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the full-access lock lets POST /api/tasks/<the holding task>/step through, and nothing else like it", async () => {
  const holder = "task_aaaaaaaaaaaa";
  const other = "task_bbbbbbbbbbbb";
  setComputerTaskWorking(holder, { access: "full" });
  assert.equal(fullTaskHolderId(), holder);
  await guarded(async (call) => {
    assert.equal(await call("POST", `/api/tasks/${holder}/step`, { questionId: "q1", allow: true }), 200);
    assert.equal(await call("POST", `/api/tasks/${holder}/step`, { questionId: "q1", allow: false }), 200);
    assert.equal(await call("POST", `/api/tasks/${holder.toUpperCase()}/step`, {}), 409, "the id is matched exactly");
    assert.equal(await call("POST", `/api/tasks/${other}/step`, { questionId: "q1", allow: false }), 409, "another task");
    assert.equal(await call("PUT", `/api/tasks/${holder}/step`, {}), 409);
    assert.equal(await call("DELETE", `/api/tasks/${holder}/step`), 409);
    assert.equal(await call("POST", `/api/tasks/${holder}/step/x`, {}), 409);
    assert.equal(await call("POST", `/api/tasks/${holder}/answer`, { answer: "yes" }), 409, "a Yes to a task is still refused");
    assert.equal(await call("POST", `/chat/tasks/${holder}/step`, {}), 409, "nothing in the chat");
  });
  assert.equal(entriesFor("POST", `/api/tasks/${holder}/step`).length, 1);
  assert.equal(entriesFor("POST", `/api/tasks/${other}/step`).length, 0);
  assert.equal(FULL_TASK_ALLOW.filter((entry) => /step/.test(entry.what)).length, 1);
  // no full lock at all: the route is nobody's
  setComputerTaskWorking(holder, { access: "computer" });
  assert.equal(fullTaskHolderId(), null);
  assert.equal(entriesFor("POST", `/api/tasks/${holder}/step`).length, 0);
});

// ---- the chat and the connected apps -----------------------------------------------------------------------------

test("get_task shows waitingForYou with the helper's words quoted, and next says Agent OS asks on its page; never to answer", async () => {
  const s = await makeTaskStack();
  const w = await open(s);
  const data = taskData(await view(s, w.id));
  assert.equal(data.waitingForYou.kind, "command");
  assert.equal(data.waitingForYou.text, "rm -rf ~/Downloads/old");
  assert.equal(data.waitingForYou.app, null);
  assert.equal(data.waitingForYou.endsAt, (await question(s, w.id)).expiresAt);
  assert.match(data.next, /Agent OS asks the person about this step on its page/);
  assert.match(data.next, /never answer it yourself/i);
  assert.match(data.next, /waitSeconds 45/);
  assert.equal(taskData({ ...(await view(s, w.id)), stepQuestion: null }).waitingForYou, null);
  const done = taskData({ ...(await view(s, w.id)), state: "done", stepQuestion: { id: "q", kind: "command", text: "x", app: null, askedAt: "a", expiresAt: "b" } });
  assert.equal(done.waitingForYou, null, "only a working task waits for a step");
});

test("no tool of a connected app can answer a step: not in the tool list, not in any file of server/runtime/mcp, not in the plug-in", () => {
  assert.equal(TOOLS.some((tool) => /step|answer/i.test(tool.name)), false);
  const mcpDir = path.resolve("server/runtime/mcp");
  for (const name of readdirSync(mcpDir)) {
    const text = readFileSync(path.join(mcpDir, name), "utf8");
    assert.equal(/answerStep|\/step\b|sendToRun/.test(text), false, `${name} must never answer or send`);
  }
  for (const file of ["plugin/hooks/register.tsx", "plugin/server/agent-os-mcp.mjs"]) {
    assert.equal(/answerStep|\/step\b|sendToRun/.test(readFileSync(path.resolve(file), "utf8")), false, `${file} must never answer a step`);
  }
  const chat = readFileSync(path.resolve("server/runtime/tasks/chat-answer.js"), "utf8");
  assert.equal(/answerStep/.test(chat), false, "the Yes in the chat is for a task's Yes only");
});

test("the whole command is kept (line breaks too, up to 4000 characters); titles and groups; the event's own end time", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  const long = `line one\nline two\n${"y".repeat(3000)}`;
  const at = s.env.clock;
  s.runManager.emit(w.runId, { type: "ask", id: "c1", kind: "command", text: long, expiresAt: new Date(at + 60_000).toISOString() });
  const q = await until(() => question(s, w.id));
  assert.equal(q.text, long);
  assert.equal(Date.parse(q.expiresAt), at + 60_000, "the runner's earlier end counts");
  s.runManager.emit(w.runId, { type: "asked", id: "c1", allowed: false, by: "person" });
  await until(async () => (await question(s, w.id)) === null);
  s.runManager.emit(w.runId, { type: "ask", id: "c2", kind: "command", text: "z".repeat(5000), expiresAt: new Date(at + 9_999_999).toISOString() });
  const big = await until(() => question(s, w.id));
  assert.ok(big.text.length <= 4000);
  assert.equal(Date.parse(big.expiresAt), at + 270_000, "never later than 4.5 minutes");
  s.runManager.emit(w.runId, { type: "asked", id: "c2", allowed: false, by: "person" });
  await until(async () => (await question(s, w.id)) === null);
  s.runManager.emit(w.runId, { type: "ask", id: "t1", kind: "app", group: "terminal", app: "Terminal", text: "Type into Terminal" });
  const t = await until(() => question(s, w.id));
  assert.deepEqual([t.group, t.app], ["terminal", "Terminal"]);
});

test("how a question ended is said plainly: too late, nobody there, another step; the answer after it is a 409 with that sentence", async () => {
  const cases = {
    too_late: "It was too late: Hermes had already gone on without this step.",
    timeout: "Nobody answered in time, so this step was not done.",
    nobody_there: "Nobody answered the last two questions, so Agent OS did not wait for more: this step was not done.",
    other_step: "Hermes went on with another step, so this question ended and the step was not done.",
    too_long: "The command was too long to show you completely, so this step was not done.",
    no_time: "Hermes waits too short for an answer (approvals.timeout in its settings), so Agent OS could not ask you: this step was not done.",
    limit: "Hermes asked about more than 10 steps in this task, so this step was not done.",
    stopped: "The task was stopped, so this step was not done."
  };
  for (const [by, sentence] of Object.entries(cases)) {
    const s = await makeTaskStack();
    const w = await open(s);
    s.runManager.emit(w.runId, { type: "asked", id: "q1", allowed: false, by });
    await until(async () => (await question(s, w.id)) === null);
    assert.equal((await view(s, w.id)).stepEnded.text, sentence);
    const late = await s.manager.answerStep(w.id, { questionId: "q1", allow: true });
    assert.deepEqual([late.error, late.message], ["question_ended", sentence]);
    assert.deepEqual(s.runManager.sent, []);
  }
});

test("an instant No (no ask event before it) is counted as a step that was not allowed and is the last one shown", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  s.runManager.emit(w.runId, { type: "asked", id: "a1", allowed: false, by: "too_long" });
  s.runManager.emit(w.runId, { type: "asked", id: "a2", allowed: false, by: "limit" });
  await until(async () => (await view(s, w.id)).stepEnded?.id === "a2");
  assert.equal((await view(s, w.id)).stepEnded.text, "Hermes asked about more than 10 steps in this task, so this step was not done.");
  s.runManager.finish(w.runId, "succeeded", [{ type: "asked", id: "a3", allowed: false, by: "nobody_there" }, { type: "result", text: "ok", data: { outcome: "completed" } }]);
  const done = await until(async () => { const v = await view(s, w.id); return v.state === "done" ? v : null; });
  assert.match(done.note, /3 steps were not allowed/);
});

test("a terminal the helper typed into keeps the lock until the person says it has stopped; the note names the app and any program left", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  s.runManager.emit(w.runId, { type: "system", data: { terminalUsed: "Terminal", program: "npm run dev" } });
  s.runManager.finish(w.runId, "succeeded", [{ type: "result", text: "ok", data: { outcome: "completed" } }]);
  const done = await until(async () => ((await view(s, w.id)).state === "done" ? view(s, w.id) : null));
  assert.equal(done.holdsLock, true);
  assert.match(done.note, /The helper typed into Terminal\. Agent OS can't see or stop what runs there\./);
  assert.match(done.note, /A program in a terminal is still running: npm run dev\. It may be yours or the helper's; Agent OS does not end it\./);
  const ended = await s.manager.acceptEnd(w.id);
  assert.equal(ended.holdsLock, false, "the person's word is enough here");
});

test("a full task whose log was cut counts as 'could not check': the lock stays", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  s.runManager.finish(w.runId, "succeeded", [{ type: "result", text: "ok", data: { outcome: "completed" } }], { truncated: true });
  const done = await until(async () => ((await view(s, w.id)).state === "done" ? view(s, w.id) : null));
  assert.equal(done.holdsLock, true);
});

test("every program that could not be ended is remembered (up to 20 and 'and N more'); 'It has stopped' opens only when none runs", async () => {
  const alive = new Set(["111:Mon 1", "222:Tue 2"]);
  const s = await makeTaskStack({ openclawTasks: true, programAlive: (pid, start) => alive.has(`${pid}:${start}`), commandStillRuns: async () => false, processAlive: () => false });
  const w = await working(s, { ...FULL, agent: "openclaw" });
  const stuck = "Agent OS could not end a program that OpenClaw left running: ";
  s.runManager.finish(w.runId, "succeeded", [
    { type: "line", text: `${stuck}sleep 1 [pid 111, Mon 1]` },
    { type: "line", text: `${stuck}sleep 2 [pid 222, Tue 2]` },
    { type: "line", text: `${stuck}… and 3 more` },
    { type: "result", text: "ok", data: { outcome: "completed" } }
  ], { pid: 4242, exitCode: 0 });
  await until(async () => ((await view(s, w.id)).state === "done" ? 1 : 0));
  const stored = JSON.parse(JSON.stringify(await s.manager.get(w.id)));
  assert.equal(stored.holdsLock, true);
  assert.doesNotMatch(stored.note, /\[pid/, "pid and start time are not shown");
  const first = await s.manager.acceptEnd(w.id);
  assert.equal(first.refused.code, "program_still_running");
  alive.clear();
  const second = await s.manager.acceptEnd(w.id);
  assert.equal(second.refused, undefined, "none of the listed ones runs: opens (the 'and 3 more' can't be looked at, and the note says so)");
  assert.equal(second.holdsLock, false);
  assert.match(stored.note, /3 more/);
});

test("Q: an app question text over the limit is not shown and is answered No at once (never cut)", async () => {
  const s = await makeTaskStack();
  const w = await working(s);
  s.runManager.emit(w.runId, { type: "ask", id: "q_aaaaaaaaaaaa", kind: "app", app: "System Settings", group: "settings", text: "\u200b".repeat(600) });
  await until(() => s.runManager.sent.length > 0);
  assert.deepEqual(s.runManager.sent.at(-1), [w.runId, { type: "answer", id: "q_aaaaaaaaaaaa", allow: false }]);
  assert.equal(await question(s, w.id), null);
});
