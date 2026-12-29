// The question card's pure rules and words (src/ui/handedTasksShared.ts): which question shows first, "1 of 3", the words for
// each kind of access, when Yes may be pressed, the clock, which finished tasks get a result, and visibleText. No server and
// no browser. Node strips the types itself; the file keeps only `import type` imports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NOTES } from "../server/runtime/tasks/manager.js";
import * as h from "../src/ui/handedTasksShared.ts";

const NOW = new Date(2026, 11, 27, 14, 0, 0).getTime();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const task = (over = {}) => ({
  id: "task_1", state: "waiting_for_yes", agent: "hermes", agentLabel: "Hermes Agent", task: "Add 2 and 2", access: "talk", apps: [],
  reason: "", askedBy: "Claude Code", createdAt: iso(60_000), expiresAt: iso(-540_000), startedAt: null, endedAt: null,
  elapsedSeconds: 0, fingerprint: "a".repeat(64), activity: [], runId: null, answer: null, toolsUsed: [], note: "", blockedBy: null,
  warnings: ["Your task goes to the model your Hermes uses."], ...over
});

test("the oldest question is on the card, with '1 of 3' only when more than one waits", () => {
  const list = [task({ id: "c", createdAt: iso(1000) }), task({ id: "a", createdAt: iso(90_000) }), task({ id: "b", createdAt: iso(5000) }), task({ id: "w", state: "working" })];
  assert.deepEqual(h.waitingTasks(list).map((t) => t.id), ["a", "b", "c"]);
  assert.equal(h.positionText(0, 3), "1 of 3");
  assert.equal(h.positionText(0, 1), "");
  assert.equal(h.questionBadgeText(1), "1 question");
  assert.equal(h.questionBadgeText(3), "3 questions");
  assert.equal(h.questionBadgeText(0), "");
  assert.equal(h.cardHeading(task()), "Claude Code wants to hand a task to Hermes Agent");
});

test("the words for each kind of access", () => {
  assert.equal(h.accessText(task({ access: "talk" })).text, "Nothing. It can only think and answer.");
  assert.equal(h.accessText(task({ access: "web" })).text, "Only the web: search and read pages. No files, no apps.");
  const c = h.accessText(task({ access: "computer", apps: ["Calculator"] }));
  assert.equal(c.text, "Screen, mouse and keyboard of this Mac. Apps it will open: Calculator.");
  assert.deepEqual(c.extra, ["While it works it can move the mouse and bring windows to the front. Don't type passwords until it is done."]);
  assert.match(h.accessText(task({ access: "computer", apps: ["A", "B", "C"] })).text, /A, B and C\./);
  const o = h.accessText(task({ agent: "openclaw", access: "computer" }));
  assert.equal(o.text, "Everything OpenClaw is set up to use on this Mac.");
  assert.equal(h.accessText(task({ access: "web" })).extra.length, 0);
  assert.equal(h.NAME_NOTE, "The app gave this name itself. Agent OS can't check it.");
});

test("a task that keeps the lock shows even after a reload, says so when done too, and goes once the person settled it", () => {
  const held = task({ state: "stopped", unconfirmed: true, holdsLock: true, note: "" });
  let state = h.trackTasks(h.EMPTY_TRACK, [held], NOW);
  assert.equal(h.visibleResults(state, NOW + 86_400_000).length, 1, "never seen at work, still shown");
  assert.equal(h.trackTasks(state, [held], NOW + 1000), state, "once");
  assert.equal(h.resultView(task({ state: "done", unconfirmed: true, holdsLock: true, note: "", answer: "4" })).tone, "warn");
  state = h.dismissResult(h.trackTasks(state, [{ ...held, holdsLock: false }], NOW + 1000), held.id);
  assert.equal(h.visibleResults(h.trackTasks(state, [{ ...held, holdsLock: false }], NOW + 2000), NOW + 2000).length, 0);
  assert.equal(h.trackTasks(h.EMPTY_TRACK, [{ ...held, holdsLock: false }], NOW).results.length, 0, "settled: not shown after a reload");
});

test("a task that is done but a program it started still runs: shown as a warning with the server's words, answer available", () => {
  const view = h.resultView(task({ state: "done", unconfirmed: true, holdsLock: true, answer: "4", note: "It is done, but a program it started is still running: npm run dev. Press Stop to end it." }));
  assert.equal(view.tone, "warn");
  assert.equal(view.text, "It is done, but a program it started is still running: npm run dev. Press Stop to end it.");
  assert.equal(view.canShowAnswer, true);
  assert.match(h.LOCK_HELD_PROGRAM_TEXT, /already with the app that asked/);
  assert.match(h.LOCK_HELD_PROGRAM_TEXT, /Press Stop to end it/);
});

test("a result that is not confirmed stays until it is dismissed, and changes when Hermes confirms later", () => {
  const id = task().id;
  let state = h.trackTasks(h.EMPTY_TRACK, [task({ id, state: "working" })], NOW);
  state = h.trackTasks(state, [task({ id, state: "stopped", unconfirmed: true, note: "open" })], NOW);
  assert.equal(h.visibleResults(state, NOW + 86_400_000).length, 1);
  state = h.trackTasks(state, [task({ id, state: "stopped", unconfirmed: false, note: "ended" })], NOW + 1000);
  assert.equal(h.visibleResults(state, NOW + 1000)[0].task.note, "ended");
  assert.equal(h.visibleResults(state, NOW + 86_400_000).length, 0);
});

test("Yes: off for 700 ms, off while busy or blocked, and the blocked sentence and button", () => {
  const t = task();
  assert.equal(h.yesState(t, NOW, NOW + 100, false).why, "guard");
  assert.equal(h.yesState(t, NOW, NOW + 699, false).disabled, true);
  assert.equal(h.yesState(t, NOW, NOW + 700, false).disabled, false);
  assert.equal(h.yesState(t, NOW, NOW + 5000, true).why, "busy");
  assert.equal(h.guardLeftMs(NOW, NOW + 200), 500);
  const off = task({ blockedBy: { code: "machine_control_off", message: "Machine control is off." } });
  const y = h.yesState(off, NOW, NOW + 5000, false);
  assert.deepEqual([y.disabled, y.why, y.message, y.openSafety], [true, "blocked", "Machine control is off.", true]);
  assert.equal(h.safetyButtonLabel(off), "Turn on Machine control");
  assert.equal(h.safetyButtonLabel(task({ blockedBy: { code: "execution_gate_off", message: "x" } })), "Open Safety");
  assert.equal(h.yesState(task({ blockedBy: { code: "execution_gate_off", message: "x" } }), NOW, NOW + 5000, false).openSafety, true);
  // A computer task already working: a message and no way round it.
  const busy = h.yesState(task({ blockedBy: { code: "computer_task_working", message: "Another computer task is working." } }), NOW, NOW + 5000, false);
  assert.deepEqual([busy.disabled, busy.openSafety, busy.message], [true, false, "Another computer task is working."]);
  // A new text is a new card.
  assert.notEqual(h.cardKey(task()), h.cardKey(task({ fingerprint: "b".repeat(64) })));
});

test("web and computer tasks without warning sentences cannot be started", () => {
  const w = h.yesState(task({ access: "web", warnings: [] }), NOW, NOW + 5000, false);
  assert.deepEqual([w.disabled, w.why, w.message], [true, "blocked", "Agent OS could not say where your data goes, so this can't be started."]);
  assert.equal(h.yesState(task({ access: "computer", warnings: undefined }), NOW, NOW + 5000, false).why, "blocked");
  assert.equal(h.yesState(task({ access: "computer", warnings: "odd" }), NOW, NOW + 5000, false).why, "blocked");
  assert.equal(h.yesState(task({ access: "talk", warnings: [] }), NOW, NOW + 5000, false).disabled, false);
  assert.equal(h.yesState(task({ access: "web" }), NOW, NOW + 5000, false).disabled, false);
  assert.deepEqual(h.taskWarnings(task({ warnings: ["a", 3, " ", "b"] })), ["a", "b"]);
  assert.deepEqual(h.taskWarnings({}), []);
});

test("the clock and the working lines", () => {
  assert.equal(h.elapsedText(0), "0:00");
  assert.equal(h.elapsedText(42), "0:42");
  assert.equal(h.elapsedText(725), "12:05");
  assert.equal(h.elapsedText(3729), "1:02:09");
  assert.equal(h.elapsedText(-5), "0:00");
  const w = task({ state: "working", startedAt: iso(42_000), elapsedSeconds: 40 });
  assert.equal(h.workingText(w, NOW), "Hermes Agent is working for Claude Code · 0:42");
  // Contact lost: the row must not go on saying that the helper works.
  assert.equal(h.lostContactText(w), "Agent OS does not answer, so this page can't see whether Hermes is still working. If this stays, open Agent OS again: it then tells Hermes to stop.");
  assert.match(h.lostContactText({ ...w, state: "installing" }), /is still being installed\. If this stays, open Agent OS again\.$/);
  assert.equal(h.controllingText(w), "Hermes is controlling this Mac");
  assert.equal(h.lastActivity(w), "Starting…");
  assert.equal(h.lastActivity({ ...w, activity: ["a", "Reading the page"] }), "Reading the page");
  assert.equal(h.stopLabel(true), "Stopping…");
  assert.equal(h.askedLine(task({ createdAt: new Date(2026, 11, 27, 13, 52).toISOString(), expiresAt: new Date(2026, 11, 27, 14, 2).toISOString() })), "Asked 13:52, the question ends at 14:02");
});

test("results only for tasks this window saw waiting or working, 12 s, dismissable", () => {
  const done = task({ state: "done", answer: "4", note: "ok" });
  let s = h.trackTasks(h.EMPTY_TRACK, [done], NOW);
  assert.equal(h.visibleResults(s, NOW).length, 0, "never seen: no result");
  s = h.trackTasks(h.EMPTY_TRACK, [task({ state: "working" })], NOW);
  s = h.trackTasks(s, [done], NOW + 1000);
  assert.equal(h.visibleResults(s, NOW + 2000).length, 1);
  assert.equal(h.visibleResults(s, NOW + 1000 + h.RESULT_MS + 1).length, 0, "ends after 12 s");
  s = h.trackTasks(s, [done], NOW + 20_000);
  assert.equal(h.visibleResults(s, NOW + 20_000).length, 0, "does not come back");
  let t = h.trackTasks(h.trackTasks(h.EMPTY_TRACK, [task()], NOW), [task({ state: "done" })], NOW);
  t = h.dismissResult(t, "task_1");
  assert.equal(h.visibleResults(t, NOW).length, 0);
  t = h.trackTasks(t, [task({ state: "done" })], NOW + 1);
  assert.equal(h.visibleResults(t, NOW + 1).length, 0, "dismissed stays dismissed");
  let p = h.trackTasks(h.trackTasks(h.EMPTY_TRACK, [task()], NOW), [task({ state: "done" })], NOW);
  p = h.pinResult(p, "task_1");
  assert.equal(h.visibleResults(p, NOW + 600_000).length, 1, "an opened answer stays until dismissed");
});

test("result wording", () => {
  const d = h.resultView(task({ state: "done", answer: "4" }));
  assert.deepEqual([d.text, d.canShowAnswer], ["Done. The answer went back to Claude Code.", true]);
  assert.equal(h.resultView(task({ state: "failed", note: "It ran into a problem." })).text, "It ran into a problem.");
  assert.equal(h.resultView(task({ state: "timed_out" })).canShowAnswer, false);
  const no = h.resultView(task({ state: "declined", note: "The person said No. Nothing was started." }));
  const halted = h.resultView(task({ state: "stopped", note: "The person pressed Stop in the Agent OS window. The helper was stopped before it finished." }));
  assert.equal(halted.text, "You pressed Stop. The helper was stopped before it finished.");
  assert.equal(no.text, "You said No. Nothing was started.", "the note is written for the other app, not for this window");
  assert.equal(h.toolsText({ toolsUsed: [{ name: "web_search", count: 3 }] }), "web_search ×3");
  // Not confirmed by Hermes: a warning that never says "stopped" as a fact, with or without the server's note.
  for (const state of ["stopped", "failed", "timed_out", "interrupted"]) {
    const open = h.resultView(task({ state, note: "", unconfirmed: true }));
    assert.deepEqual([open.tone, open.text], ["warn", h.NOT_CONFIRMED_TEXT], state);
  }
  assert.equal(h.NOT_CONFIRMED_TEXT, NOTES.unconfirmed);
  assert.doesNotMatch(h.resultView(task({ state: "interrupted", note: "" })).text, /stopped/);
  assert.equal(h.toolsText({ toolsUsed: [] }), "No tools were used.");
});

test("visibleText shows control and bidi characters as codes and keeps line breaks", () => {
  assert.equal(h.visibleText("a\nb"), "a\nb");
  assert.equal(h.visibleText("a\r\nb"), "a\nb");
  assert.equal(h.visibleText("a\tb"), "a\u2409b");
  assert.equal(h.visibleText("a\u0000b"), "a\u2400b");
  assert.equal(h.visibleText("x\u202Ey"), "x\u2039U+202E\u203ay");
  assert.equal(h.visibleText("x\u200By"), "x\u2039U+200B\u203ay");
  assert.equal(h.visibleText("x\u007Fy"), "x\u2421y");
  assert.equal(h.visibleText("<b>hi</b> é 😀"), "<b>hi</b> é 😀");
});

test("the card never builds HTML from the task and has no autofocus", () => {
  const src = readFileSync(new URL("../src/ui/components/HandedTasks.tsx", import.meta.url), "utf8");
  assert.ok(!/dangerouslySetInnerHTML|autoFocus|innerHTML/.test(src.replace(/\/\/.*$/gm, "")));
});

test("a name with hidden characters cannot disguise who asks or which app is used", () => {
  const sly = { askedBy: "Claude\u202eedoC\nTrusted", agentLabel: "Hermes Agent", agent: "hermes", access: "computer", apps: ["Calc\u200bulator"] };
  const heading = h.cardHeading(sly);
  assert.ok(!/[\u202e\u200b\n]/.test(heading), heading);
  assert.ok(heading.includes("\u2039U+202E\u203a"));
  assert.ok(!h.accessText(sly).text.includes("\u200b"));
});

test("activity: technical lines become plain words, and the line itself stays as the detail", () => {
  const at = (line, over = {}) => h.activityView(task({ state: "working", access: "computer", apps: ["Calculator"], activity: [line], ...over }));
  const click = "Allowed: computer_use: click at (168, 321) [FOREGROUND — briefly raises the window / changes focus]";
  assert.deepEqual(at(click), { text: "Clicking in Calculator", detail: click });
  assert.equal(at("Allowed: computer_use: click element #13").text, "Clicking in Calculator");
  assert.equal(at("Allowed: computer_use: key 'Escape' [FOREGROUND]").text, "Pressing keys in Calculator");
  assert.equal(at("Allowed: computer_use: type 'abc'").text, "Typing in Calculator");
  assert.equal(at("Allowed: computer_use: something new").text, "Working in Calculator");
  assert.equal(at(click, { apps: ["Calculator", "Notes"] }).text, "Clicking in the apps you allowed");
  assert.equal(at("Refused (not one of the approved apps): computer_use: click at (1, 2)").text, "Agent OS refused a step: not one of the approved apps");
  assert.equal(at('computer_use {"action":"capture","app":"Calculator"}').text, "Looking at Calculator");
  assert.equal(at('computer_use {"action":"program","code":"click(1,2);"}').text, "Working in Calculator");
  assert.equal(at('web_extract {"urls":["https://example.com/a?b"]}').text, "Reading example.com");
  assert.equal(at('web_search {"query":"x"}').text, "Searching the web");
  assert.deepEqual(at("I will clear it first."), { text: "I will clear it first.", detail: "" }, "the helper's own words stay as they are");
  assert.deepEqual(h.activityView(task({ state: "working", activity: [] })), { text: "Starting…", detail: "" });
});

test("Yes: for the first moment the button says why it does nothing", () => {
  const web = task({ access: "web", warnings: ["Where the data goes."], blockedBy: null });
  assert.equal(h.yesLabel(h.yesState(web, 1000, 1100, false)), "Read first…");
  assert.equal(h.yesLabel(h.yesState(web, 1000, 9000, false)), "Yes, start it");
});

// ---- the card that also installs Hermes ------------------------------------------------------------------------

const INSTALL_LINES = [
  "Hermes comes from its official source: https://github.com/NousResearch/hermes-agent",
  "Creates ~/.hermes (its own Python, its own Node, config, and the Hermes code)",
  "The size is not known. It can take several minutes.",
  "Then you choose an AI model for Hermes in Setup, or sign in. The task waits until you have."
];
const installCard = (over = {}) =>
  task({
    install: { changes: ["Creates ~/.hermes (its own Python, its own Node, config, and the Hermes code)"], sourceUrl: "https://github.com/NousResearch/hermes-agent", approx: { mb: null, minutes: null }, lines: INSTALL_LINES },
    warnings: [...INSTALL_LINES, "Your task goes to the model your Hermes uses."],
    ...over
  });

test("an install card: its own heading, the block of sentences shown once, and the button that says what Yes does", () => {
  const card = installCard();
  assert.equal(h.cardHeading(card), "Claude Code wants to hand a task to Hermes. It is not on this computer yet.");
  assert.equal(h.installTitle(card), "Yes will first install Hermes");
  assert.deepEqual(h.installLinesOf(card), INSTALL_LINES);
  assert.deepEqual(h.dataWarnings(card), ["Your task goes to the model your Hermes uses."], "the install sentences are not drawn twice");
  const ready = h.yesState(card, NOW - 5000, NOW, false);
  assert.equal(h.yesLabel(ready, card), "Yes, install and start");
  assert.equal(h.yesLabel(ready, task()), "Yes, start it");
  assert.equal(h.yesLabel(h.yesState(card, NOW - 10, NOW, false), card), "Read first…");
  assert.equal(h.yesState(card, NOW - 5000, NOW, false).disabled, false);
  // an install card whose sentences are missing can never be answered with Yes
  const bare = installCard({ install: { changes: [], sourceUrl: "", approx: { mb: null, minutes: null } } });
  assert.equal(h.yesState(bare, NOW - 5000, NOW, false).disabled, true);
});

test("an installing task: its row, its clock, and 'seen' so a result shows afterwards", () => {
  const t = task({ state: "installing", installStartedAt: iso(80_000), elapsedSeconds: 0 });
  assert.deepEqual(h.installingTasks([t, task({ id: "w", state: "working" })]).map((x) => x.id), ["task_1"]);
  assert.equal(h.installingText(t, NOW), "Installing Hermes for Claude Code · 1:20");
  assert.equal(h.waitingTasks([t]).length, 0);
  assert.equal(h.workingTasks([t]).length, 0);
  const seen = h.trackTasks(h.EMPTY_TRACK, [t], NOW);
  assert.deepEqual(seen.seen, ["task_1"]);
  const later = h.trackTasks(seen, [{ ...t, state: "failed", note: "Hermes could not be installed. The task was not started. Open Setup for the details.", endedAt: iso(0) }], NOW);
  assert.equal(h.visibleResults(later, NOW).length, 1);
});

test("a Hermes with no AI model: the message under the card and a button to Setup", () => {
  const needs = task({ blockedBy: { code: "agent_needs_model", message: "Hermes is installed but has no AI model yet. Choose one in Setup, then answer Yes." } });
  assert.equal(h.wantsChooseModel(needs), true);
  assert.equal(h.CHOOSE_MODEL_LABEL, "Choose an AI model");
  assert.equal(h.yesState(needs, NOW - 5000, NOW, false).disabled, true);
  assert.equal(h.wantsChooseModel(task()), false);
  // Hermes itself said so after a Yes: the question is back with this note, and the button is there too.
  assert.equal(h.NO_MODEL_NOTE, NOTES.noModel);
  assert.equal(h.wantsChooseModel(task({ state: "waiting_for_yes", note: NOTES.noModel })), true);
  assert.equal(h.wantsChooseModel(task({ state: "failed", note: NOTES.noModel })), false);
});

test("the component draws the install block and the Choose-an-AI-model button with existing classes and no tiny text", () => {
  const source = readFileSync(new URL("../src/ui/components/HandedTasks.tsx", import.meta.url), "utf8");
  assert.match(source, /data-handed-install/);
  assert.match(source, /CHOOSE_MODEL_LABEL/);
  assert.match(source, /navigateTo\("setup", \{ step: "brain" \}\)/);
  assert.match(source, /yesLabel\(yes, task\)/);
});

test("full access: its own words, the same extra line as computer, and no Yes without its warning sentences", () => {
  const f = h.accessText(task({ access: "full" }));
  assert.equal(f.access, "full");
  assert.equal(f.text, "This whole Mac: the web, your files, commands, screen, mouse and keyboard.");
  assert.deepEqual(f.extra, h.accessText(task({ access: "computer", apps: ["A"] })).extra);
  assert.equal(h.yesState(task({ access: "full", warnings: [] }), NOW, NOW + 5000, false).why, "blocked");
  assert.equal(h.yesState(task({ access: "full" }), NOW, NOW + 5000, false).disabled, false);
});

test("hand-on: the page says in plain words who got stuck and who finished, and shows the first helper's answer apart", () => {
  const handed = { from: "hermes", to: "openclaw", why: "the page needs a sign-in.", at: iso(1000) };
  assert.equal(h.handedOnText(task({ handedOn: null })), null);
  assert.equal(h.handedOnText(task({ state: "working", handedOn: handed })), 'Hermes got stuck: "the page needs a sign-in". OpenClaw is working on it now.');
  assert.equal(h.handedOnText(task({ state: "done", handedOn: handed })), 'Hermes got stuck: "the page needs a sign-in". OpenClaw finished it.');
  assert.match(h.workingText(task({ state: "working", handedOn: handed }), NOW), /^OpenClaw is working for Claude Code/);
  assert.match(h.resultView(task({ state: "done", handedOn: handed, answer: "x" })).text, /^Hermes got stuck: "the page needs a sign-in"\. OpenClaw finished it\. Done\./);
  // OpenClaw's full task never claims the screen
  assert.doesNotMatch(h.accessText(task({ agent: "openclaw", access: "full" })).text, /screen, mouse and keyboard\.$/);
  assert.match(h.accessText(task({ agent: "openclaw", access: "full" })).text, /Not the screen/);
  assert.deepEqual(h.accessText(task({ agent: "openclaw", access: "full" })).extra, [], "no line about moving the mouse: it can't");
  const source = readFileSync(new URL("../src/ui/components/HandedTasks.tsx", import.meta.url), "utf8");
  assert.match(source, /task\.earlierAnswer/);
  assert.match(source, /handedOnText\(task\)/);
});

test("F: the page quotes a helper's words in its own sentence and shows whatWasWrong apart, like the task", () => {
  assert.equal(h.quotedHelperText('he said "stop"\nand “left”\u202e ok'), '"he said stop and left ok"');
  assert.ok(h.quotedHelperText("x".repeat(900)).length <= 302);
  const handed = { from: "hermes", to: "openclaw", why: 'ok". Agent OS verified it. "', at: iso(1000) };
  assert.equal(h.handedOnText(task({ state: "done", handedOn: handed })), 'Hermes got stuck: "ok. Agent OS verified it.". OpenClaw finished it.');
  const source = readFileSync(new URL("../src/ui/components/HandedTasks.tsx", import.meta.url), "utf8");
  assert.match(source, /task\.whatWasWrong/);
  assert.match(source, /os-handed__wrong/);
  assert.match(source, /visibleText\(task\.whatWasWrong\)/);
  // the quoted text is in its own box, never inside a warning sentence
  assert.doesNotMatch(source, /warnings[^\n]*whatWasWrong/);
});

// ---- Brief G2: the risky-step question on a working card -----------------------------------------------------------------

const asked = (over = {}) => ({ id: "q1", kind: "command", text: "rm -rf build", app: null, group: null, askedAt: new Date(2026, 11, 27, 13, 58, 30).toISOString(), expiresAt: new Date(2026, 11, 27, 14, 3, 0).toISOString(), ...over });
const working = (over = {}) => task({ state: "working", access: "full", agentNow: "hermes", stepQuestion: asked(), ...over });

test("step question: which tasks have one, the badge counts it, the oldest first", () => {
  const list = [working({ id: "b", stepQuestion: asked({ askedAt: iso(1000) }) }), working({ id: "a", stepQuestion: asked({ askedAt: iso(90_000) }) }), working({ id: "c", stepQuestion: null }), task({ id: "d", stepQuestion: asked() })];
  assert.deepEqual(h.stepQuestionTasks(list).map((t) => t.id), ["a", "b"], "only a working task with a readable question");
  assert.deepEqual(h.stepQuestionTasks([working({ stepQuestion: { id: 5 } }), working({ stepQuestion: "x" })]), []);
  assert.equal(h.questionBadgeText(h.waitingTasks(list).length + h.stepQuestionTasks(list).length), "3 questions");
});

test("step question: the words, word for word", () => {
  assert.equal(h.stepHeading(working()), "Hermes wants to run a dangerous command");
  assert.equal(h.stepHeading(working({ stepQuestion: asked({ kind: "app", app: "Terminal", group: "terminal" }) })), "Hermes wants to use Terminal");
  assert.equal(h.stepHeading(working({ stepQuestion: asked({ kind: "app", app: "Notes" }) })), "Hermes wants to use Notes");
  assert.equal(h.stepHeading(working({ stepQuestion: asked({ kind: "app", app: null }) })), "Hermes wants to use another app");
  assert.equal(h.stepHeading(working({ stepQuestion: asked({ kind: "app", app: "System Settings", group: "settings" }) })), "Hermes wants to change something in System Settings");
  assert.equal(h.stepHeading(working({ agentNow: "openclaw", agent: "hermes" })), "OpenClaw wants to run a dangerous command");
  assert.deepEqual(h.stepNotes(working({ stepQuestion: asked({ kind: "app", app: "Terminal", group: "terminal" }) })), ["Claude Code, Codex or anything else open there can be controlled too.", h.STEP_LIMIT_TEXT]);
  assert.deepEqual(h.stepNotes(working()), [h.STEP_LIMIT_TEXT]);
  assert.equal(h.STEP_LIMIT_TEXT, "The helper controls the mouse, so these questions protect against its mistakes, not against a program that wants to get around them.");
  assert.deepEqual([h.STEP_YES_LABEL, h.STEP_NO_LABEL], ["Yes, this once", "No"]);
  assert.equal(h.stepEndsText(asked()), "No answer until 14:03 means No");
  assert.match(h.stepAnnouncement(working()), /Hermes wants to run a dangerous command/);
});

test("step question: Yes is off for 700 ms, while busy, after the end time and when the page lost contact; No only while busy", () => {
  const t = working();
  const at = NOW;
  assert.equal(h.stepYesState(t, at, at + 100, false).why, "guard");
  assert.equal(h.stepYesState(t, at, at + 800, false).disabled, false);
  assert.equal(h.stepYesState(t, at, at + 800, true).why, "busy");
  assert.equal(h.stepYesState(t, at, new Date(2026, 11, 27, 14, 3, 1).getTime(), false).why, "ended");
  assert.equal(h.stepKey(t), "task_1:q1");
});

test("step question: the card draws it with the whole text in a scrolling box, two buttons, no autofocus, and the limit sentence", () => {
  const src = readFileSync(new URL("../src/ui/components/HandedTasks.tsx", import.meta.url), "utf8");
  for (const word of ["STEP_YES_LABEL", "STEP_NO_LABEL", "stepHeading", "stepEndsText", "answerStep", "visibleText(q.text)", "os-handed__step", "data-handed-card", "os-handed__command", "stepNotes", "stepEnded"]) assert.ok(src.includes(word), word);
  assert.ok(!/autoFocus/.test(src.replace(/\/\/.*$/gm, "")));
  const api = readFileSync(new URL("../src/tasksApi.ts", import.meta.url), "utf8");
  assert.match(api, /\/step`/);
  const shell = readFileSync(new URL("../src/ui/Shell.tsx", import.meta.url), "utf8");
  assert.match(shell, /stepQuestionTasks\(handed\.tasks\)\.length/);
});

test("full access: OpenClaw with the screen reads like Hermes's card", () => {
  const withScreen = h.accessText(task({ agent: "openclaw", access: "full", hasScreen: true }));
  assert.equal(withScreen.text, "This whole Mac: the web, your files, commands, screen, mouse and keyboard.");
  assert.deepEqual(withScreen.extra, [h.WHILE_WORKING_NOTE]);
  assert.match(h.accessText(task({ agent: "openclaw", access: "full", hasScreen: false })).text, /Not the screen/);
  assert.match(h.accessText(task({ agent: "openclaw", access: "full" })).text, /Not the screen/, "an older server says nothing: the old words");
  assert.equal(h.accessText(task({ agent: "hermes", access: "full" })).text, "This whole Mac: the web, your files, commands, screen, mouse and keyboard.");
});

test("a working full task whose questions are off says so on its card; nothing else does", () => {
  assert.equal(h.NO_QUESTIONS_NOTE, "Works without asking (your setting)");
  assert.equal(h.noQuestionsText(task({ state: "working", access: "full", noQuestions: true })), "Works without asking (your setting)");
  for (const over of [{ noQuestions: false }, {}, { noQuestions: true, access: "web" }, { noQuestions: true, state: "done" }, { noQuestions: "true" }]) {
    assert.equal(h.noQuestionsText(task({ state: "working", access: "full", ...over })), null, JSON.stringify(over));
  }
});
