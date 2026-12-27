// The rules and words of "Let the button in Claude Code count as your Yes?" (src/ui/chatAnswerShared.ts) and what the card
// and the Safety block do with them. No server and no browser. Node strips the types itself; the shared file keeps only
// `import type` imports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as c from "../src/ui/chatAnswerShared.ts";
import * as h from "../src/ui/handedTasksShared.ts";

const read = (file) => readFileSync(new URL(`../src/ui/${file}`, import.meta.url), "utf8");
const code = (source) => source.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

test("the words are exactly the ones the owner chose", () => {
  assert.equal(c.CHAT_CARD_HEADING, "Let the button in Claude Code count as your Yes?");
  assert.equal(
    c.CHAT_CARD_TEXT,
    "From then on, one click on Hand over in the chat starts a task, also one that uses your mouse and keyboard. You see the exact task before you click, and Stop stays here."
  );
  assert.equal(c.CHAT_CODE_BEFORE + "1234" + c.CHAT_CODE_AFTER, "Allow this only if you have just pressed Hand over and the chat shows the code 1234.");
  assert.equal(c.CHAT_ALLOW_LABEL, "Allow");
  assert.equal(c.CHAT_REFUSE_LABEL, "No");
  assert.equal(c.CHAT_SAFETY_HEADING, "The button in Claude Code may say Yes for you");
  assert.deepEqual([c.CHAT_SAFETY_OFF, c.CHAT_SAFETY_ON, c.CHAT_SAFETY_TAKE_BACK], ["Not allowed", "Allowed", "Take it back"]);
  assert.equal(c.CHAT_ANSWERED_IN_TEXT, "You said Yes in Claude Code");
});

test("only a readable status counts; a server that sends none (or junk) shows nothing", () => {
  assert.deepEqual(c.usableChatAnswer({ allowed: 0, pending: null }), { allowed: 0, pending: null });
  assert.deepEqual(c.usableChatAnswer({ allowed: 2, pending: { code: "0042" } }), { allowed: 2, pending: { code: "0042" } });
  assert.deepEqual(c.usableChatAnswer({ allowed: 1 }), { allowed: 1, pending: null });
  for (const junk of [undefined, null, 5, "x", {}, { allowed: "1" }, { allowed: -1 }, { allowed: 1, pending: { code: "12" } }, { allowed: 1, pending: { code: "<b>1</b>" } }, { allowed: 1, pending: {} }]) {
    assert.equal(c.usableChatAnswer(junk), null, JSON.stringify(junk));
  }
  assert.equal(c.showsChatCard(null), false);
  assert.equal(c.showsChatCard({ allowed: 3, pending: null }), false);
  assert.equal(c.showsChatCard({ allowed: 0, pending: { code: "1234" } }), true);
});

test("a new code is a new card (the guard starts again); no pairing has no key", () => {
  assert.equal(c.chatCardKey(null), "");
  assert.equal(c.chatCardKey({ allowed: 0, pending: null }), "");
  assert.notEqual(c.chatCardKey({ allowed: 0, pending: { code: "1111" } }), c.chatCardKey({ allowed: 0, pending: { code: "2222" } }));
});

test("Allow is off for the first 700 ms (the same guard as Yes) and while an answer is on its way", () => {
  const shownAt = 10_000;
  assert.equal(h.YES_GUARD_MS, 700);
  const at = (ms) => c.allowState(h.guardLeftMs(shownAt, shownAt + ms), false);
  assert.deepEqual(at(0), { disabled: true, why: "guard" });
  assert.equal(at(699).disabled, true);
  assert.equal(at(700).disabled, false);
  assert.equal(c.allowLabel(at(100)), "Read first…");
  assert.equal(c.allowLabel(at(900)), "Allow");
  assert.deepEqual(c.allowState(0, true), { disabled: true, why: "busy" });
});

test("the Safety block: Not allowed / Allowed, and Take it back only when something is allowed", () => {
  assert.equal(c.safetyStateText({ allowed: 0, pending: null }), "Not allowed");
  assert.equal(c.safetyStateText({ allowed: 2, pending: null }), "Allowed");
  assert.equal(c.canTakeBack({ allowed: 0, pending: null }), false);
  assert.equal(c.canTakeBack(null), false);
  assert.equal(c.canTakeBack({ allowed: 1, pending: null }), true);
});

test("a Yes given in the chat is said so on the row and the result, and only then", () => {
  assert.equal(c.answeredInText({ answeredIn: "chat" }), "You said Yes in Claude Code");
  for (const answeredIn of ["window", null, undefined]) assert.equal(c.answeredInText({ answeredIn }), "");
});

test("the card never takes focus, has no default button, builds no HTML, and is drawn above the question card", () => {
  const card = code(read("components/ChatAnswerCard.tsx"));
  assert.ok(!/dangerouslySetInnerHTML|autoFocus|innerHTML|\.focus\(/.test(card));
  assert.match(card, /guardLeftMs/);
  assert.match(card, /allowState/);
  assert.match(card, /os-handed__card/);
  assert.match(card, /os-btn os-btn--secondary os-handed__btn/);
  assert.ok(card.indexOf("CHAT_REFUSE_LABEL") < card.indexOf("allowLabel(allow)") || card.indexOf("CHAT_REFUSE_LABEL}") < card.indexOf("{allow.why"), "No comes before Allow");
  const tasks = code(read("components/HandedTasks.tsx"));
  assert.ok(tasks.indexOf("<ChatAnswerCard") > -1 && tasks.indexOf("<ChatAnswerCard") < tasks.indexOf("<Question"), "above the question card");
  assert.match(tasks, /answeredInText\(task\)/);
  const safety = code(read("components/SafetyConnectedApps.tsx"));
  assert.match(safety, /revokeChatAnswer/);
  assert.match(safety, /canTakeBack\(chat\)/);
});

test("the page reads the status with the task list, and the hook hands it on", () => {
  const hook = code(read("useHandedTasks.ts"));
  assert.match(hook, /chatAnswer/);
  assert.match(hook, /readTasks/);
  const api = code(readFileSync(new URL("../src/tasksApi.ts", import.meta.url), "utf8"));
  assert.match(api, /\/api\/chat-answer\/allow/);
  assert.match(api, /answeredIn\?:/);
});
