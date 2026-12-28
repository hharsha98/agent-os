// "Don't ask me during a full task" in the task manager: the card (its words and fingerprint), what the record freezes, and what each helper
// is started with. The record and the setting must BOTH say off; turning the questions on again always wins. Fakes only.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { activityLine, FULL_APPS_LINE, FULL_LIMIT_LINE, HERMES_ASKS_LINE, NO_QUESTIONS_LINE, fingerprintOf, warningsFor } from "../server/runtime/tasks/manager.js";
import { handOnWarning } from "../server/runtime/tasks/hand-on.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { ASK, makeHandOnStack, makeTaskStack, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const FULL = { ...ASK, access: "full" };
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
const PROMISES_A_QUESTION = /\basks you|(?<!not )ask you before|Agent OS asks|asks about|needs its own Yes|When Hermes asks/;

// `setting.ask` is the switch as the person has it right now.
function setting(ask = true) {
  const state = { ask };
  return { state, read: async () => state.ask };
}

test("the sentence on the normal card says Hermes decides itself what is dangerous, and may delete without asking", () => {
  assert.equal(HERMES_ASKS_LINE, "Hermes decides itself which commands are dangerous, and may delete files without asking. When it does ask, Agent OS asks you.");
  const lines = warningsFor({ agent: "hermes", access: "full", screen: true });
  assert.ok(lines[1].endsWith(` ${HERMES_ASKS_LINE}`));
  assert.ok(lines.includes(FULL_APPS_LINE) && lines.includes(FULL_LIMIT_LINE));
  assert.equal(lines.includes(NO_QUESTIONS_LINE), false);
  assert.equal(lines.some((line) => /When Hermes asks about a dangerous command/.test(line)), false);
});

test("the card with the questions off: one sentence takes the place of the two app lines and of Hermes's; nothing promises a question", () => {
  assert.equal(
    NO_QUESTIONS_LINE,
    "It will not ask you again: it can delete files, run dangerous commands, change System Settings and use terminals and other AI apps on its own. You turned the questions off in Safety. It can't use password apps or Agent OS itself."
  );
  for (const [agent, screen] of [["hermes", true], ["openclaw", true]]) {
    const quiet = warningsFor({ agent, access: "full", screen, askSteps: false });
    assert.ok(quiet.includes(NO_QUESTIONS_LINE), agent);
    assert.equal(quiet.includes(FULL_APPS_LINE) || quiet.includes(FULL_LIMIT_LINE), false);
    for (const line of quiet) assert.equal(PROMISES_A_QUESTION.test(line.replace(NO_QUESTIONS_LINE, "")), false, line);
    assert.notDeepEqual(quiet, warningsFor({ agent, access: "full", screen }));
  }
  // an OpenClaw without the screen has no such questions: its card does not change
  assert.deepEqual(warningsFor({ agent: "openclaw", access: "full", screen: false, askSteps: false }), warningsFor({ agent: "openclaw", access: "full", screen: false }));
  // other kinds of access ignore the switch
  for (const access of ["talk", "web", "computer"]) assert.deepEqual(warningsFor({ agent: "hermes", access, apps: [], askSteps: false }), warningsFor({ agent: "hermes", access, apps: [] }));
});

test("the hand-on sentence: with the questions off it says the second helper will not ask either, and promises no question", () => {
  for (const fromScreen of [true, false]) {
    const quiet = handOnWarning({ from: "openclaw", to: "hermes", access: "full", fromScreen, askSteps: false });
    assert.match(quiet, /will not ask you/);
    assert.doesNotMatch(quiet, PROMISES_A_QUESTION);
    assert.notEqual(quiet, handOnWarning({ from: "openclaw", to: "hermes", access: "full", fromScreen }));
  }
  assert.equal(handOnWarning({ from: "hermes", to: "openclaw", access: "full", toScreen: true, askSteps: false }), handOnWarning({ from: "hermes", to: "openclaw", access: "full", toScreen: true }));
});

test("the two cards have different fingerprints, and the record keeps askSteps:false only for a full task", async () => {
  const on = setting(true);
  const s = await makeTaskStack({ askSteps: on.read });
  const normal = (await s.manager.ask(FULL)).task;
  assert.ok(normal.warnings.includes(FULL_APPS_LINE));
  on.state.ask = false;
  const quiet = (await s.manager.ask({ ...FULL, task: "Another task" })).task;
  assert.ok(quiet.warnings.includes(NO_QUESTIONS_LINE));
  for (const line of quiet.warnings) assert.equal(PROMISES_A_QUESTION.test(line.replace(NO_QUESTIONS_LINE, "")), false, line);
  const record = { id: quiet.id, agent: "hermes", task: "Another task", access: "full", appsResolved: [], askedBy: ASK.askedBy, reason: "" };
  assert.notEqual(fingerprintOf({ ...record, warnings: quiet.warnings }), fingerprintOf({ ...record, warnings: warningsFor({ agent: "hermes", access: "full", screen: true }) }));
  // the same question asked again while the switch changed is a NEW card, never the old one with other words
  const again = (await s.manager.ask(FULL)).task;
  assert.notEqual(again.id, normal.id);
  assert.ok(again.warnings.includes(NO_QUESTIONS_LINE));
  // a computer or web task is not touched
  const web = (await s.manager.ask({ ...ASK, access: "web", task: "web one" })).task;
  assert.deepEqual(web.warnings, warningsFor({ agent: "hermes", access: "web" }));
});

test("record off + setting off: the helper starts with askSteps:false and the card says it works without asking", async () => {
  const sw = setting(false);
  const s = await makeTaskStack({ askSteps: sw.read });
  const { task } = await s.manager.ask(FULL);
  assert.equal((await yes(s, task)).ok, true);
  assert.equal(s.hermes.builds[0].askSteps, false);
  const view = await s.manager.get(task.id);
  assert.equal(view.noQuestions, true);
});

test("the record froze 'off', the person turns the questions on before the Yes: the helper asks", async () => {
  const sw = setting(false);
  const s = await makeTaskStack({ askSteps: sw.read });
  const { task } = await s.manager.ask(FULL);
  sw.state.ask = true;
  assert.equal((await yes(s, task)).ok, true);
  assert.equal("askSteps" in s.hermes.builds[0], false);
  assert.equal((await s.manager.get(task.id)).noQuestions, false);
});

test("the record froze 'ask', the person turns the questions off before the Yes: the helper still asks", async () => {
  const sw = setting(true);
  const s = await makeTaskStack({ askSteps: sw.read });
  const { task } = await s.manager.ask(FULL);
  sw.state.ask = false;
  assert.equal((await yes(s, task)).ok, true);
  assert.equal("askSteps" in s.hermes.builds[0], false);
  assert.equal((await s.manager.get(task.id)).noQuestions, false);
});

test("an unreadable setting counts as 'ask', at the card and at the start", async () => {
  const s = await makeTaskStack({ askSteps: async () => { throw new Error("broken"); } });
  const { task } = await s.manager.ask(FULL);
  assert.ok(task.warnings.includes(FULL_APPS_LINE));
  assert.equal((await yes(s, task)).ok, true);
  assert.equal("askSteps" in s.hermes.builds[0], false);
});

test("a talk, web or computer task is never started with askSteps", async () => {
  const sw = setting(false);
  const s = await makeTaskStack({ askSteps: sw.read });
  for (const [access, apps] of [["talk", undefined], ["web", undefined], ["computer", ["Notes"]]]) {
    const { task } = await s.manager.ask({ ...ASK, access, ...(apps ? { apps } : {}), task: `t ${access}` });
    assert.equal((await yes(s, task)).ok, true, access);
    await s.manager.stop(task.id, { byPerson: true });
  }
  for (const build of s.hermes.builds) assert.equal("askSteps" in build, false);
});

test("the second helper (hand-on, OpenClaw -> Hermes): the record and the setting at THAT moment decide; turning the questions on in between always wins", async () => {
  for (const [switchBack, expected] of [[false, false], [true, undefined]]) {
    const sw = setting(false);
    const s = await makeHandOnStack({ askSteps: sw.read, fullHasScreen: () => true });
    const { task } = await s.manager.ask({ ...FULL, agent: "openclaw" });
    assert.ok(task.warnings.some((line) => /will not ask you either/.test(line)), "the card says the second helper will not ask either");
    assert.equal((await yes(s, task)).ok, true);
    assert.equal(s.openclaw.builds[0].askSteps, false);
    if (switchBack) sw.state.ask = true;
    s.runManager.finish(s.runManager.started[0].id, "succeeded", [{ type: "result", text: "Partial.\nSTUCK: no way.", data: { outcome: "completed" } }]);
    await until(() => s.runManager.started.length === 2);
    assert.equal(s.hermes.builds[0].askSteps, expected);
    assert.equal("askSteps" in s.hermes.builds[0], expected !== undefined);
  }
});

test("the lines of steps done without asking show in the card's activity, the 'more' line too", () => {
  assert.equal(
    activityLine({ type: "system", text: "Did this without asking (your setting): rm -rf build", data: { withoutAsking: true } }),
    "Did this without asking (your setting): rm -rf build"
  );
  assert.equal(activityLine({ type: "system", text: "More steps like this are not listed.", data: { withoutAskingMore: true } }), "More steps like this are not listed.");
  assert.equal(activityLine({ type: "system", text: "The helper used Terminal.", data: { terminalUsed: "Terminal" } }), "", "other notes are as before");
  assert.ok(activityLine({ type: "system", text: `Did this without asking (your setting): ${"x".repeat(900)}`, data: { withoutAsking: true } }).length <= 300);
});
