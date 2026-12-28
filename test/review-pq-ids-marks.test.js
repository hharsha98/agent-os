// P: random question ids. Q: hidden characters are made visible by ONE shared function; a too long question is No, never cut.
import assert from "node:assert/strict";
import test from "node:test";
import { markHidden } from "../server/runtime/agents/visible-marks.js";
import { createQuestionDesk, MAX_COMMAND_CHARS } from "../server/runtime/agents/step-questions.js";

test("Q: markHidden shows control, zero-width, bidirectional, format and odd space characters; line breaks and tabs stay", () => {
  assert.equal(markHidden("a\u202eb"), "a⟨U+202E⟩b");
  assert.equal(markHidden("a\u200bb\ufeffc\u00add"), "a⟨U+200B⟩b⟨U+FEFF⟩c⟨U+00AD⟩d");
  assert.equal(markHidden("x\u0007y\u0000z\u007f"), "x⟨U+0007⟩y⟨U+0000⟩z⟨U+007F⟩");
  assert.equal(markHidden("a\u2028b\u00a0c\u3164d"), "a⟨U+2028⟩b⟨U+00A0⟩c⟨U+3164⟩d");
  assert.equal(markHidden("t\u{e0041}"), "t⟨U+E0041⟩");
  assert.equal(markHidden("lone\ud800x"), "lone⟨U+D800⟩x");
  assert.equal(markHidden("a\r\nb\tc\rd"), "a\nb\tc\nd");
  assert.equal(markHidden("café ü 😀 日本"), "café ü 😀 日本");
});

test("P: question ids are random (q_ and 12 hex), never a counter", async () => {
  const out = [];
  const desk = createQuestionDesk({ out: (e) => out.push(e) });
  desk.ask({ kind: "command", text: "a" });
  desk.ask({ kind: "command", text: "b" });
  desk.refuse("other_step");
  const ids = out.map((e) => e.id);
  for (const id of ids) assert.match(id, /^q_[0-9a-f]{12}$/);
  assert.notEqual(ids[0], "q_000000000001");
  const other = createQuestionDesk({ out: (e) => out.push(e) });
  other.ask({ kind: "command", text: "a" });
  assert.notEqual(out.at(-1).id, ids[0], "a second desk does not start at the same id");
  desk.stop();
  other.stop();
});

test("Q: a command with hidden characters is shown with marks, and the length counts after marking", async () => {
  const out = [];
  const desk = createQuestionDesk({ out: (e) => out.push(e) });
  desk.ask({ kind: "command", text: "ls \u202e/tmp\u200b" });
  assert.equal(out[0].text, "ls ⟨U+202E⟩/tmp⟨U+200B⟩");
  desk.stop();
  const long = [];
  const d2 = createQuestionDesk({ out: (e) => long.push(e) });
  // 600 zero-width characters are short before marking (600) and long after (600 x 8)
  await d2.ask({ kind: "command", text: "\u200b".repeat(Math.ceil(MAX_COMMAND_CHARS / 8) + 10) });
  assert.deepEqual(long.map((e) => [e.type, e.by]), [["asked", "too_long"]]);
});

test("Q: an app question that is longer than its limit is No (too_long), never cut; marks are shown", async () => {
  const out = [];
  const desk = createQuestionDesk({ out: (e) => out.push(e) });
  desk.ask({ kind: "app", app: "System Settings", group: "settings", text: "change \u202e this" });
  assert.equal(out[0].text, "change ⟨U+202E⟩ this");
  desk.stop();
  const long = [];
  const d2 = createQuestionDesk({ out: (e) => long.push(e) });
  assert.equal(await d2.ask({ kind: "app", app: "System Settings", group: "settings", text: "x".repeat(2001) }), false);
  assert.deepEqual(long.map((e) => [e.type, e.by]), [["asked", "too_long"]]);
});
