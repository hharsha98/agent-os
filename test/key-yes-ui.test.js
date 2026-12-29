// The page's side of "Yes for my key": the tick on the question card, the line on a started task, and the two switches on the Safety page
// (src/ui/keyYesShared.ts, src/ui/handedTasksShared.ts, src/ui/chatAnswerShared.ts and the components). No browser here: Node strips the types
// of the shared files; the components are checked by reading their source (that they use these, in this order).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as w from "../src/ui/keyYesShared.ts";
import * as h from "../src/ui/handedTasksShared.ts";
import * as c from "../src/ui/chatAnswerShared.ts";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the words are exactly the ones the owner chose", () => {
  assert.equal(h.REMEMBER_KEY_LABEL, "Don't ask here again for apps with my key");
  assert.equal(h.REMEMBER_KEY_NOTE, "The other app's own question is then the only one. You can take this back in Safety.");
  assert.equal(c.KEY_ANSWERED_IN_TEXT, "Started without a question: you allowed this for apps with your key.");
  assert.equal(w.KEY_YES_SWITCH_LABEL, "Start tasks from apps with my key without asking");
  assert.equal(w.SHOW_WORK_SWITCH_LABEL, "Show the work on my screen");
  assert.equal(w.SHOW_WORK_SWITCH_HELP, "The app a helper uses comes to the front with a blue frame, and a dot shows where it clicks. A bar at the top says what it does. When the task is done, an app it opened is closed. An app you had open stays. Mac only.");
  // the confirmation says plainly what is given away
  assert.match(w.KEY_YES_CONFIRM_WORDS, /Every app that has the key can then start a task at once/);
  assert.match(w.KEY_YES_CONFIRM_WORDS, /up to this whole Mac/);
  assert.match(w.KEY_YES_CONFIRM_WORDS, /Only the other app's own question is left/);
  assert.match(w.KEY_YES_CONFIRM_WORDS, /Making a new key turns this off/);
});

test("no sentence a person reads has an em dash", () => {
  for (const [name, text] of Object.entries({ ...w, ...h, ...c })) {
    if (typeof text === "string" && /^[A-Z_]+$/.test(name)) assert.equal(text.includes("\u2014"), false, name);
  }
});

test("the tick is offered only on a waiting question that came with the person's key", () => {
  assert.equal(h.offersRememberKey({ withKey: true, state: "waiting_for_yes" }), true);
  for (const task of [{ withKey: false, state: "waiting_for_yes" }, { state: "waiting_for_yes" }, { withKey: "true", state: "waiting_for_yes" }, { withKey: true, state: "working" }, { withKey: true, state: "declined" }]) {
    assert.equal(h.offersRememberKey(task), false, JSON.stringify(task));
  }
});

test("the card: the tick is a real label with its quiet line tied to it, never ticked at first, never focused, and only counts with Yes", () => {
  const source = read("src/ui/components/HandedTasks.tsx");
  assert.ok(source.includes("REMEMBER_KEY_LABEL") && source.includes("REMEMBER_KEY_NOTE"));
  assert.ok(source.includes('useState(false)'), "not ticked by default");
  assert.ok(source.includes("setRemember(false)"), "a new card starts unticked");
  assert.ok(/<label[^>]*>\s*<input type="checkbox"/.test(source.slice(source.indexOf("REMEMBER_KEY_LABEL") - 400)), "a real label around the checkbox");
  assert.ok(source.includes("aria-describedby={`os-handed-remember-"), "the quiet line is tied to the tick");
  assert.equal(/autoFocus/.test(source), false, "nothing autofocused");
  assert.ok(source.includes('answer === "yes" && offersRememberKey(task) && remember'), "sent only with Yes, only for a key task, only when ticked");
  assert.ok(source.indexOf("offersRememberKey(task) ? (") < source.indexOf('<div className="os-handed__acts">'), "above the buttons");
  assert.ok(source.includes("guardLeftMs"), "the 700 ms guard stays");
  assert.equal(h.YES_GUARD_MS, 700);
});

test("answerTask sends remember only together with a Yes", () => {
  const api = read("src/tasksApi.ts");
  assert.ok(api.includes('...(remember && answer === "yes" ? { remember: true } : {})'));
  assert.ok(/answeredIn\?: "chat" \| "window" \| "key" \| null/.test(api));
  assert.ok(api.includes("withKey?: boolean"));
});

test("a task that started with the key says so, on the working row and on the result; other tasks say what they said before", () => {
  assert.equal(c.answeredInText({ answeredIn: "key" }), c.KEY_ANSWERED_IN_TEXT);
  assert.equal(c.answeredInText({ answeredIn: "chat" }), c.CHAT_ANSWERED_IN_TEXT);
  for (const answeredIn of ["window", null, undefined]) assert.equal(c.answeredInText({ answeredIn }), "");
  const source = read("src/ui/components/HandedTasks.tsx");
  assert.equal((source.match(/answeredInText\(task\)/g) || []).length >= 4, true, "the working row and the result both use it");
  assert.equal(source.includes("CHAT_ANSWERED_IN_TEXT"), false, "the result no longer names the chat's words by hand");
});

test("a saved tick on the card tells an open Safety page to read the switch again", () => {
  const card = read("src/ui/components/HandedTasks.tsx");
  assert.match(card, /await answerTask\([^\n]*remembers\);\n\s*if \(remembers\) window\.dispatchEvent\(new Event\(KEY_YES_CHANGED\)\);/, "only after the server took the Yes");
  assert.match(read("src/ui/components/SafetyKeyYes.tsx"), /addEventListener\(KEY_YES_CHANGED, read\)/);
});

test("the Safety switch shows ON exactly when the server says on:true; anything else is off", () => {
  assert.equal(w.keyYesChecked({ on: true }), true);
  for (const value of [{ on: false }, null, undefined, {}, { on: "true" }, { on: 1 }]) assert.equal(w.keyYesChecked(value), false);
});

test("turning it ON opens the confirmation first and saves nothing; turning it OFF saves at once", () => {
  assert.deepEqual(w.onKeyYesSwitch(true, { on: false }), { kind: "confirm" });
  assert.deepEqual(w.onKeyYesSwitch(true, null), { kind: "confirm" });
  assert.equal(w.onKeyYesSwitch(true, { on: true }), null);
  assert.deepEqual(w.onKeyYesSwitch(false, { on: true }), { kind: "save", on: false });
  assert.equal(w.onKeyYesSwitch(false, { on: false }), null);
  assert.deepEqual(w.keyYesConfirmedBody(), { on: true });
});

test("what the server answers is only taken when it is exactly the right shape", () => {
  assert.deepEqual(w.usableKeyYesAnswer({ on: true, extra: 1 }), { on: true });
  for (const bad of [null, undefined, {}, { on: "x" }, [], "on", 3]) assert.equal(w.usableKeyYesAnswer(bad), null);
  assert.deepEqual(w.usableShowWorkAnswer({ show: false, available: true }), { show: false, available: true });
  assert.deepEqual(w.usableShowWorkAnswer({ show: true, available: false }), { show: true, available: false });
  assert.deepEqual(w.usableShowWorkAnswer({ show: true }), { show: true, available: true });
  for (const bad of [null, undefined, {}, { show: "x" }, [], "show", 3]) assert.equal(w.usableShowWorkAnswer(bad), null);
});

test("Show the work is drawn only when the server knows it and this is a Mac", () => {
  assert.equal(w.showWorkVisible({ show: true, available: true }), true);
  assert.equal(w.showWorkVisible({ show: false, available: true }), true);
  assert.equal(w.showWorkVisible({ show: true, available: false }), false);
  assert.equal(w.showWorkVisible(null), false);
});

test("an error from the server shows in words: the lock has its own sentence, any other error the server's words or a plain fallback", () => {
  const lock = Object.assign(new Error("computer_task_working"), { status: 409 });
  assert.equal(w.keyYesErrorWords(lock, (e) => String(e.message)), w.KEY_YES_LOCK_WORDS);
  assert.equal(w.keyYesErrorWords(new Error("boom"), () => "Boom."), "Boom.");
  assert.equal(w.keyYesErrorWords("x", () => ""), w.KEY_YES_FALLBACK_ERROR);
});

test("the Safety component for the key: label, help, the page's own dialog, one place saves, focus back to the switch", () => {
  const source = read("src/ui/components/SafetyKeyYes.tsx");
  for (const name of ["KEY_YES_SWITCH_LABEL", "KEY_YES_SWITCH_HELP", "KEY_YES_CONFIRM_TITLE", "KEY_YES_CONFIRM_WORDS", "KEY_YES_KEEP_ASKING_LABEL", "KEY_YES_TURN_ON_LABEL"]) assert.ok(source.includes(name), name);
  assert.ok(source.includes("SetupModal") && source.includes("focusWhenOpenerGone") && source.includes("aria-describedby"));
  assert.equal(/autoFocus/.test(source), false);
  assert.equal((source.match(/setKeyYes\(/g) || []).length, 1, "one place saves");
  assert.ok(source.includes("keyYesConfirmedBody().on"), "on:true comes only from the confirmation");
  assert.equal(/save\(true\)/.test(source), false);
  assert.ok(source.includes("[keyId]"), "read again when the key changes (the server switches it off then)");
});

test("the Safety component for Show the work: no confirmation, hidden off the Mac", () => {
  const source = read("src/ui/components/SafetyShowWork.tsx");
  assert.ok(source.includes("SHOW_WORK_SWITCH_LABEL") && source.includes("SHOW_WORK_SWITCH_HELP") && source.includes("aria-describedby"));
  assert.ok(source.includes("showWorkVisible("));
  assert.equal(source.includes("SetupModal"), false);
  assert.equal(/autoFocus/.test(source), false);
});

test("the Connected apps part shows the key switch only when a key exists, then the Show the work switch, after the step questions", () => {
  const source = read("src/ui/components/SafetyConnectedApps.tsx");
  assert.ok(source.includes("status?.keySet ? <SafetyKeyYes"), "only with a key");
  const steps = source.indexOf("<SafetyStepQuestions");
  assert.ok(steps > source.indexOf("MCP_SWITCH_HELP"));
  assert.ok(source.indexOf("<SafetyKeyYes") > steps);
  assert.ok(source.indexOf("<SafetyShowWork") > source.indexOf("<SafetyKeyYes"));
});
