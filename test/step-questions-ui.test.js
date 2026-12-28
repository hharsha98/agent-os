// The Safety page's switch "Don't ask me during a full task" (src/ui/stepQuestionsShared.ts, src/ui/components/SafetyStepQuestions.tsx): its words,
// the rule that turning the questions OFF needs the confirmation and turning them ON does not, and what an error from the server shows.
// No browser here: Node strips the types of the shared file; the component is checked by reading its source (that it uses these, in this order).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as w from "../src/ui/stepQuestionsShared.ts";

test("the words are exactly the ones the owner chose", () => {
  assert.equal(w.STEP_SWITCH_LABEL, "Don't ask me during a full task");
  assert.equal(w.STEP_SWITCH_HELP, "Off: Agent OS asks you before dangerous commands, System Settings, terminals and other AI apps. On: after your one Yes the helper does these on its own.");
  assert.equal(w.STEP_CONFIRM_TITLE, "Turn the questions off?");
  assert.equal(w.STEP_CONFIRM_WORDS, "A mistake, or a trick text on a web page or in a file, could then delete files or change this Mac's settings, and nobody is asked first. Stop still works at any time.");
  assert.equal(w.STEP_KEEP_ASKING_LABEL, "Keep asking me");
  assert.equal(w.STEP_TURN_OFF_LABEL, "Turn the questions off");
});

test("the switch shows ON exactly when the server says ask:false; anything else is off (asking)", () => {
  assert.equal(w.stepSwitchChecked({ ask: false }), true);
  for (const value of [{ ask: true }, null, undefined, {}, { ask: "false" }, { ask: 0 }]) assert.equal(w.stepSwitchChecked(value), false);
});

test("turning the questions OFF opens the confirmation first and saves nothing; turning them ON saves at once, with no confirmation", () => {
  assert.deepEqual(w.onStepSwitch(true, { ask: true }), { kind: "confirm" });
  assert.deepEqual(w.onStepSwitch(true, null), { kind: "confirm" });
  assert.equal(w.onStepSwitch(true, { ask: false }), null, "already off: nothing to do");
  assert.deepEqual(w.onStepSwitch(false, { ask: false }), { kind: "save", ask: true });
  assert.equal(w.onStepSwitch(false, { ask: true }), null, "already asking: nothing to do");
});

test("the confirmed 'Turn the questions off' is the only thing that sends ask:false", () => {
  assert.deepEqual(w.confirmedBody(), { ask: false });
});

test("what the server answers is only taken when it is exactly { ask: boolean }", () => {
  assert.deepEqual(w.usableStepAnswer({ ask: false }), { ask: false });
  assert.deepEqual(w.usableStepAnswer({ ask: true, extra: 1 }), { ask: true });
  for (const bad of [null, undefined, {}, { ask: "x" }, [], "ask", 3]) assert.equal(w.usableStepAnswer(bad), null);
});

test("an error from the server shows in words: the lock has its own sentence, any other error the server's words or a plain fallback", () => {
  const lock = Object.assign(new Error("computer_task_working"), { status: 409 });
  assert.equal(w.stepErrorWords(lock, (e) => String(e.message)), w.STEP_LOCK_WORDS);
  assert.match(w.STEP_LOCK_WORDS, /full task is working/);
  assert.equal(w.stepErrorWords(new Error("boom"), () => "Boom."), "Boom.");
  assert.equal(w.stepErrorWords("x", () => ""), w.STEP_FALLBACK_ERROR);
  assert.equal(w.STEP_FALLBACK_ERROR, "Could not change that. Please try again.");
});

test("the component: switch with a label and help, confirmation through the page's own dialog, both buttons, focus back to the switch", () => {
  const source = readFileSync("src/ui/components/SafetyStepQuestions.tsx", "utf8");
  for (const name of ["STEP_SWITCH_LABEL", "STEP_SWITCH_HELP", "STEP_CONFIRM_TITLE", "STEP_CONFIRM_WORDS", "STEP_KEEP_ASKING_LABEL", "STEP_TURN_OFF_LABEL"]) assert.ok(source.includes(name), name);
  assert.ok(source.includes("SetupModal"), "the dialog the page already has");
  assert.ok(source.includes("aria-describedby"), "the help is tied to the switch for a screen reader");
  assert.ok(source.includes("focusWhenOpenerGone"), "focus goes back to the switch");
  assert.ok(source.includes('confirmTone="danger"'));
  // the only call that sends ask:false lives in the confirm handler; the switch itself only opens the dialog
  assert.equal((source.match(/setStepQuestions\(/g) || []).length, 1, "one place saves");
  assert.ok(source.includes("confirmedBody()"), "ask:false comes only from the confirmation");
  assert.equal(/saveStep\(false\)/.test(source), false);
  assert.ok(source.includes("onStepSwitch("));
  const connected = readFileSync("src/ui/components/SafetyConnectedApps.tsx", "utf8");
  assert.ok(connected.includes("<SafetyStepQuestions"), "shown in the Connected apps part");
  assert.ok(connected.indexOf("<SafetyStepQuestions") > connected.indexOf("MCP_SWITCH_HELP"), "after 'Let connected apps start runs and ask for tasks'");
});
