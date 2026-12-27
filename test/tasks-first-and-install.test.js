// The first task of a server the plug-in started (E) and the install step's cross-test fixes (F3 to F6), on the same
// fakes as tasks-manager.test.js: nothing real is installed, started or opened.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import express from "express";

import { getExecutionGateStatus, setExecutionGateStatus } from "../server/runtime/execution-gate.js";
import { getMcpAccessStatus, setMcpLocalConnect } from "../server/runtime/mcp-access.js";
import { FIRST_TIME_WARNING, fingerprintOf, NOTES } from "../server/runtime/tasks/manager.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { yesLabel, YES_FIRST_INSTALL_LABEL, YES_FIRST_LABEL, YES_INSTALL_LABEL, YES_LABEL } from "../src/ui/handedTasksShared.ts";
import { ASK, makeTaskStack, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const OFFER = {
  ok: true,
  changes: ["Creates ~/.hermes (its own Python, its own Node, config, and the Hermes code)"],
  sourceUrl: "https://github.com/NousResearch/hermes-agent",
  approx: { mb: null, minutes: null }
};
const INSTALLED = { installed: true, path: "/fake/hermes", version: "1", features: {} };
const TRACE = "There is already a Hermes folder on this computer, but Agent OS can't find a working Hermes in it. Agent OS won't install over it. Open Setup to look at it.";

const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });

async function missingStack(options = {}) {
  const s = await makeTaskStack(options);
  s.hermes.detected = { installed: false };
  s.helperSetup.offerResult = OFFER;
  return s;
}

async function endInstall(s, result = { ok: true }) {
  await until(() => s.helperSetup.isWaiting());
  if (result.ok) s.hermes.detected = INSTALLED;
  s.helperSetup.finish(result);
}

// ---- E: the first task ----------------------------------------------------------------------------------------------

// A stand-in for the first-time step: `enable` does what the real one does to the person's settings (here: the fake env).
function fakeFirstTime(env, { pending = true } = {}) {
  const api = {
    pending: pending,
    enabled: 0,
    done: 0,
    async pendingNow() {
      return api.pending;
    },
    async markDone() {
      api.done += 1;
      api.pending = false;
    },
    async enable() {
      api.enabled += 1;
      env.level = 1;
      env.allowStart = true;
      api.pending = false;
    }
  };
  return { api, dep: { pending: () => api.pendingNow(), markDone: () => api.markDone(), enable: () => api.enable() } };
}

async function firstStack(options = {}) {
  const holder = { env: null };
  const first = fakeFirstTime(holder, { pending: options.pending ?? true });
  const s = await makeTaskStack({ firstTime: first.dep, ...options.stack });
  holder.level = undefined;
  Object.defineProperty(holder, "env", { value: s.env });
  // The fake first-time step changes the same env the manager reads.
  first.dep.enable = async () => {
    first.api.enabled += 1;
    s.env.level = 1;
    s.env.allowStart = true;
    first.api.pending = false;
  };
  s.env.level = 0;
  s.env.allowStart = false;
  return { s, first: first.api };
}

test("E: on a new computer the card is put in front of the person anyway, with the first-time sentence in the warnings and the fingerprint", async () => {
  const { s } = await firstStack();
  const res = await s.manager.ask(ASK);
  assert.equal(res.ok, true);
  assert.equal(res.task.state, "waiting_for_yes");
  assert.equal(res.task.firstTime, true);
  assert.equal(res.task.warnings[0], FIRST_TIME_WARNING);
  assert.equal(FIRST_TIME_WARNING, "First time: Yes also lets Agent OS run agents (level 1). You can turn that off under Safety.");
  assert.equal(res.task.blockedBy, null, "Yes is possible: it turns the level on itself");
  // the sentence is part of what the Yes covers
  const without = { ...res.task, appsResolved: [], warnings: res.task.warnings.slice(1) };
  assert.notEqual(fingerprintOf(without), res.task.fingerprint);
});

test("E: the Yes turns on the switch and level 1 in the same answer and starts the task", async () => {
  const { s, first } = await firstStack();
  const card = (await s.manager.ask(ASK)).task;
  const answered = await yes(s, card);
  assert.equal(answered.ok, true);
  assert.equal(answered.task.state, "working");
  assert.equal(first.enabled, 1);
  assert.equal(s.env.level, 1);
  assert.equal(s.env.allowStart, true);
  assert.equal(s.runManager.started.length, 1);
});

test("E: a Yes from the chat never raises the level: the first question stays in the window and nothing starts", async () => {
  const { s, first } = await firstStack();
  const card = (await s.manager.ask(ASK)).task;
  const said = await s.manager.answer(card.id, { answer: "yes", fingerprint: card.fingerprint, from: "chat" });
  assert.deepEqual([said.ok, said.error], [false, "window_only"]);
  assert.deepEqual([first.enabled, s.env.level, s.env.allowStart, s.runManager.started.length], [0, 0, false, 0]);
  assert.equal((await s.manager.get(card.id)).state, "waiting_for_yes");
  assert.equal((await yes(s, card)).task.answeredIn, "window");
});

test("E: the button words, with and without an install", () => {
  assert.equal(YES_FIRST_LABEL, "Yes, allow and start");
  assert.equal(YES_FIRST_INSTALL_LABEL, "Yes, allow, install and start");
  assert.equal(yesLabel({ why: null }, { install: null, firstTime: true }), "Yes, allow and start");
  assert.equal(yesLabel({ why: null }, { install: { changes: [], sourceUrl: "", approx: { mb: null, minutes: null }, lines: ["x"] }, firstTime: true }), "Yes, allow, install and start");
  assert.equal(yesLabel({ why: null }, { install: null }), YES_LABEL);
  assert.equal(yesLabel({ why: null }, { install: { changes: [], sourceUrl: "", approx: { mb: null, minutes: null }, lines: ["x"] } }), YES_INSTALL_LABEL);
  assert.equal(yesLabel({ why: "guard" }, { install: null, firstTime: true }), "Read first…");
});

test("E: with a missing Hermes the first card also carries the install, and one Yes does all of it", async () => {
  const { s, first } = await firstStack({ stack: {} });
  s.hermes.detected = { installed: false };
  s.helperSetup.offerResult = OFFER;
  const card = (await s.manager.ask(ASK)).task;
  assert.equal(card.firstTime, true);
  assert.ok(card.install);
  assert.equal(card.warnings[0], FIRST_TIME_WARNING);
  const answered = await yes(s, card);
  assert.equal(answered.task.state, "installing");
  assert.equal(first.enabled, 1);
  await endInstall(s);
  await until(async () => (await s.manager.get(card.id)).state === "working");
});

test("E: once the first time has happened, level 0 set by hand later is refused as before", async () => {
  const { s, first } = await firstStack();
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  assert.equal(first.pending, false);
  s.env.level = 0;
  const refused = await s.manager.ask({ ...ASK, task: "Another one" });
  assert.deepEqual([refused.ok, refused.error], [false, "execution_gate_off"]);
  s.env.level = 1;
  s.env.allowStart = false;
  assert.equal((await s.manager.ask({ ...ASK, task: "Third" })).error, "start_not_allowed");
});

test("E: a person who switched both on by themselves never sees the first-time card, and the first time counts as done", async () => {
  const { s, first } = await firstStack();
  s.env.level = 1;
  s.env.allowStart = true;
  const res = await s.manager.ask(ASK);
  assert.equal(res.task.firstTime, false);
  assert.ok(!res.task.warnings.includes(FIRST_TIME_WARNING));
  assert.equal(first.pending, false);
});

test("E: a server that was not started by the plug-in refuses at level 0 exactly as before", async () => {
  const s = await makeTaskStack();
  s.env.level = 0;
  s.env.allowStart = false;
  assert.equal((await s.manager.ask(ASK)).error, "start_not_allowed");
});

test("E: level 2 for computer tasks keeps its own step: the first Yes does not arm machine control", async () => {
  const { s, first } = await firstStack();
  s.env.machine = false;
  const card = (await s.manager.ask({ agent: "hermes", task: "Open Notes", access: "computer", apps: ["Notes"], askedBy: "Claude Code" })).task;
  assert.equal(card.blockedBy.code, "machine_control_off");
  const refused = await yes(s, card);
  assert.equal(refused.error, "machine_control_off");
  assert.equal(first.enabled, 0, "nothing was turned on by a Yes that was refused");
  assert.equal(s.env.level, 0);
});

test("E: a calling AI cannot press Yes: the route refuses a Yes that is not from the window, and nothing is turned on", async () => {
  const { s, first } = await firstStack();
  const card = (await s.manager.ask(ASK)).task;
  const app = express();
  app.use(express.json());
  app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: () => false }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks/${card.id}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer: "yes", fingerprint: card.fingerprint })
    });
    assert.equal(res.status, 403);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(first.enabled, 0);
  assert.equal(s.env.level, 0);
  assert.equal((await s.manager.get(card.id)).state, "waiting_for_yes");
});

test("E: the real first-time step turns on the switch and level 1, remembers it, and a later level 0 is refused", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-first-"));
  const saved = { home: process.env.AGENT_OS_HOME, by: process.env.AGENT_OS_STARTED_BY, exec: process.env.HERMES_AGENT_OS_ENABLE_EXEC };
  process.env.AGENT_OS_HOME = home;
  process.env.AGENT_OS_STARTED_BY = "plugin";
  delete process.env.HERMES_AGENT_OS_ENABLE_EXEC;
  try {
    await setMcpLocalConnect(true);
    assert.equal((await getExecutionGateStatus()).level, 0);
    // The real settings are read (no gate or access stand-ins), the real first-time step is used.
    const s = await makeTaskStack({ gate: undefined, access: undefined, firstTime: undefined });
    const card = (await s.manager.ask(ASK)).task;
    assert.equal(card.firstTime, true);
    assert.equal((await yes(s, card)).task.state, "working");
    assert.equal((await getExecutionGateStatus()).level, 1);
    assert.equal((await getMcpAccessStatus()).allowStart, true);
    assert.equal(JSON.parse(await readFile(path.join(home, "config", "plugin-first-task.json"), "utf8")).done, true);
    await setExecutionGateStatus({ enabled: false });
    const later = await s.manager.ask({ ...ASK, task: "Later" });
    assert.equal(later.error, "execution_gate_off");
  } finally {
    for (const [name, value] of [["AGENT_OS_HOME", saved.home], ["AGENT_OS_STARTED_BY", saved.by], ["HERMES_AGENT_OS_ENABLE_EXEC", saved.exec]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
});

// ---- F3: a task never joins an install that is being stopped ----------------------------------------------------------

// The fake installer's cancel is slow: the job stays "being stopped" until `release()`.
function slowCancel(s) {
  let release = () => {};
  const held = new Promise((resolve) => {
    release = resolve;
  });
  s.helperSetup.cancel = async (jobId) => {
    s.helperSetup.cancelCalls.push(jobId);
    await held;
  };
  return release;
}

test("F3: a task answered while the install is being stopped does not join it; afterwards it is checked from the start and refused over a trace", async () => {
  const s = await missingStack();
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask({ ...ASK, task: "Another" })).task;
  const releaseCancel = slowCancel(s);
  await yes(s, a);
  await until(() => s.helperSetup.isWaiting());
  await until(() => s.helperSetup.startCalls.length === 1);
  const stopping = s.manager.stop(a.id, { byPerson: true });
  await until(() => s.helperSetup.cancelCalls.length === 1);
  const joined = await yes(s, b);
  assert.equal(joined.task.state, "installing");
  assert.deepEqual(joined.task.activity, ["Waiting for the stopped install to end…"]);
  assert.equal(s.helperSetup.startCalls.length, 1, "no second job, and b is not on the stopped one");
  // the stopped install left a Hermes folder behind: the new check from the start finds the trace
  s.helperSetup.offerResult = { ok: false, code: "agent_not_installed", message: TRACE };
  releaseCancel();
  s.helperSetup.finish({ ok: false, cancelled: true, reason: "The install was cancelled." });
  await stopping;
  await until(async () => (await s.manager.get(b.id)).state === "failed");
  const view = await s.manager.get(b.id);
  assert.ok(view.note.startsWith(TRACE), view.note);
  assert.equal(s.runManager.started.length, 0);
  assert.equal(s.helperSetup.startCalls.length, 1);
});

test("F3: with no trace left, the waiting task starts a new install of its own", async () => {
  const s = await missingStack();
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask({ ...ASK, task: "Another" })).task;
  const releaseCancel = slowCancel(s);
  await yes(s, a);
  await until(() => s.helperSetup.isWaiting());
  await until(() => s.helperSetup.startCalls.length === 1);
  const stopping = s.manager.stop(a.id);
  await until(() => s.helperSetup.cancelCalls.length === 1);
  await yes(s, b);
  releaseCancel();
  s.helperSetup.finish({ ok: false, cancelled: true, reason: "The install was cancelled." });
  await stopping;
  await until(() => s.helperSetup.startCalls.length === 2);
  assert.equal((await s.manager.get(b.id)).state, "installing");
  await endInstall(s);
  await until(async () => (await s.manager.get(b.id)).state === "working");
});

test("F3: a task that waits for a stopped install can be stopped itself and then never starts", async () => {
  const s = await missingStack();
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask({ ...ASK, task: "Another" })).task;
  const releaseCancel = slowCancel(s);
  await yes(s, a);
  await until(() => s.helperSetup.startCalls.length === 1);
  await until(() => s.helperSetup.isWaiting());
  const stopping = s.manager.stop(a.id);
  await until(() => s.helperSetup.cancelCalls.length === 1);
  await yes(s, b);
  assert.equal((await s.manager.stop(b.id)).state, "stopped");
  releaseCancel();
  s.helperSetup.finish({ ok: false, cancelled: true, reason: "x" });
  await stopping;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(s.helperSetup.startCalls.length, 1);
  assert.equal(s.runManager.started.length, 0);
});

// ---- F4: while an install runs, a second Hermes task always joins it ---------------------------------------------------------

test("F4: the launcher is already there while the installer still works: a second task joins and starts only after it", async () => {
  const s = await missingStack();
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask({ ...ASK, task: "Another" })).task;
  await yes(s, a);
  await until(() => s.helperSetup.isWaiting());
  s.hermes.detected = INSTALLED; // detect() already finds the launcher
  const second = await yes(s, b);
  assert.equal(second.task.state, "installing", "not working: the installer is still going");
  assert.equal(s.runManager.started.length, 0);
  assert.equal(s.helperSetup.startCalls.length, 1);
  await endInstall(s);
  await until(() => s.runManager.started.length === 2);
});

test("F4: a question asked while the install runs (and the launcher is found) is put on the same install", async () => {
  const s = await missingStack();
  const a = (await s.manager.ask(ASK)).task;
  await yes(s, a);
  await until(() => s.helperSetup.isWaiting());
  s.hermes.detected = INSTALLED;
  const late = (await s.manager.ask({ ...ASK, task: "Late" })).task;
  assert.ok(late.install, "its card says the install it will join");
  assert.equal((await yes(s, late)).task.state, "installing");
  assert.equal(s.runManager.started.length, 0);
  await endInstall(s);
  await until(() => s.runManager.started.length === 2);
});

// ---- F5: another Setup job is running ---------------------------------------------------------------------------------------

test("F5: while another Setup job runs the question comes back with that reason and a fresh 10 minutes, and a new Yes installs", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  const reason = "Another Setup job is running right now, so Hermes was not installed. Answer Yes again when it is done.";
  s.helperSetup.startResult = { ok: false, code: "setup_busy", message: reason };
  s.env.clock += 60 * 1000;
  const answered = await yes(s, card);
  assert.equal(answered.task.state, "installing");
  await until(async () => (await s.manager.get(card.id)).state === "waiting_for_yes");
  const back = await s.manager.get(card.id);
  assert.equal(back.note, reason);
  assert.equal(Date.parse(back.expiresAt) - s.env.clock, 10 * 60 * 1000, "fresh 10 minutes");
  assert.ok(back.install, "the install is still part of the question");
  assert.equal(back.fingerprint, card.fingerprint, "the same words, so the same Yes");
  assert.equal(s.runManager.started.length, 0);
  // the other job is done: a new Yes starts the install
  s.helperSetup.startResult = null;
  assert.equal((await yes(s, back)).task.state, "installing");
  await endInstall(s);
  await until(async () => (await s.manager.get(card.id)).state === "working");
});

test("F5: any other refusal to start still ends the task as failed", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  s.helperSetup.startResult = { ok: false, code: "agent_not_installed", message: "Agent OS could not start the Hermes install. Open Setup." };
  await yes(s, card);
  await until(async () => (await s.manager.get(card.id)).state === "failed");
});

// ---- F6: a computer task after a long install ------------------------------------------------------------------------------

const COMPUTER = { agent: "hermes", task: "Open Notes and read the first note", access: "computer", apps: ["Notes"], askedBy: "Claude Code" };

test("F6: a computer task whose install took more than 10 minutes goes back to the person and needs a new Yes", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(COMPUTER)).task;
  await yes(s, card);
  await until(() => s.helperSetup.isWaiting());
  s.env.clock += 11 * 60 * 1000;
  await endInstall(s);
  await until(async () => (await s.manager.get(card.id)).state === "waiting_for_yes");
  const back = await s.manager.get(card.id);
  assert.equal(back.note, NOTES.longInstall);
  assert.equal(back.install, null);
  assert.ok(!back.warnings.some((line) => /official source/.test(line)));
  assert.notEqual(back.fingerprint, card.fingerprint);
  assert.equal(Date.parse(back.expiresAt) - s.env.clock, 10 * 60 * 1000);
  assert.equal(s.runManager.started.length, 0, "nothing started by itself");
  assert.equal((await yes(s, back)).task.state, "working");
});

test("F6: a computer task whose install was quick, and talk and web tasks after a long one, still start by themselves", async () => {
  const quick = await missingStack();
  const c = (await quick.manager.ask(COMPUTER)).task;
  await yes(quick, c);
  quick.env.clock += 9 * 60 * 1000;
  await endInstall(quick);
  await until(async () => (await quick.manager.get(c.id)).state === "working");
  for (const access of ["talk", "web"]) {
    const s = await missingStack();
    const t = (await s.manager.ask({ ...ASK, access })).task;
    await yes(s, t);
    s.env.clock += 30 * 60 * 1000;
    await endInstall(s);
    await until(async () => (await s.manager.get(t.id)).state === "working");
  }
});
