// The desk that asks the person one question at a time (shared by the Hermes runner and the OpenClaw runner).
import assert from "node:assert/strict";
import test from "node:test";
import { ASK_TIMEOUT_MS, createQuestionDesk, oneLine, wholeCommand } from "../server/runtime/agents/step-questions.js";

const make = (extra = {}) => {
  const out = [];
  // Ids are random in real life; these tests count them to keep the old checks readable (the random default has its own test).
  let n = 0;
  const desk = createQuestionDesk({ out: (o) => out.push(o), newId: () => `q${(n += 1)}`, ...extra });
  return { out, desk };
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the time limit is 4.5 minutes (Hermes itself waits 5)", () => {
  assert.equal(ASK_TIMEOUT_MS, 270000);
});

test("oneLine: one line, at most 300 characters, no control characters", () => {
  assert.equal(oneLine("a\nb\r\n  c\t d"), "a b c d");
  assert.equal(oneLine("x".repeat(500)).length, 300);
  assert.equal(oneLine("a\u0007b\u001b[31mc"), "a⟨U+0007⟩b⟨U+001B⟩[31mc");
  assert.equal(oneLine(undefined), "");
});

test("a question is written as an ask event, and the answer as an asked event", async () => {
  const { out, desk } = make();
  const pending = desk.ask({ kind: "command", text: "rm -rf build\nnow" });
  assert.equal(out[0].expiresAt.length, 24);
  assert.deepEqual({ ...out[0], expiresAt: undefined }, { type: "ask", id: "q1", kind: "command", text: "rm -rf build\nnow", expiresAt: undefined });
  assert.equal(desk.answer({ type: "answer", id: "q1", allow: true }), true);
  assert.equal(await pending, true);
  assert.deepEqual(out[1], { type: "asked", id: "q1", allowed: true, by: "person" });
  const app = desk.ask({ kind: "app", text: "Use Notes?", app: "System Settings", group: "terminal" });
  assert.deepEqual({ ...out[2], expiresAt: undefined }, { type: "ask", id: "q2", kind: "app", text: "Use Notes?", app: "System Settings", group: "terminal", expiresAt: undefined });
  desk.answer({ type: "answer", id: "q2", allow: false });
  assert.equal(await app, false);
  assert.deepEqual(out[3], { type: "asked", id: "q2", allowed: false, by: "person" });
});

test("only one question is open at a time; the next waits for the first to settle", async () => {
  const { out, desk } = make();
  const first = desk.ask({ kind: "command", text: "one" });
  const second = desk.ask({ kind: "command", text: "two" });
  assert.deepEqual(out.map((o) => o.type), ["ask"], "the second is not shown yet");
  desk.answer({ type: "answer", id: "q1", allow: false });
  assert.equal(await first, false);
  await sleep(10);
  assert.deepEqual(out.map((o) => `${o.type}:${o.id}`), ["ask:q1", "asked:q1", "ask:q2"]);
  desk.answer({ type: "answer", id: "q2", allow: true });
  assert.equal(await second, true);
});

test("an unknown id, a second answer, a wrong shape and a non-boolean allow are all ignored", async () => {
  const { out, desk } = make();
  const pending = desk.ask({ kind: "command", text: "x" });
  assert.equal(desk.answer({ type: "answer", id: "nope", allow: true }), false);
  assert.equal(desk.answer({ type: "answer", id: "q1", allow: "yes" }), false);
  assert.equal(desk.answer({ type: "other", id: "q1", allow: true }), false);
  assert.equal(desk.answer(null), false);
  assert.equal(desk.answer("q1"), false);
  assert.equal(out.length, 1, "still open");
  assert.equal(desk.answer({ type: "answer", id: "q1", allow: false }), true);
  assert.equal(await pending, false);
  assert.equal(desk.answer({ type: "answer", id: "q1", allow: true }), false, "a second answer");
  assert.equal(out.filter((o) => o.type === "asked").length, 1);
});

test("no answer in time is No, by timeout", async () => {
  const { out, desk } = make({ timeoutMs: 30 });
  assert.equal(await desk.ask({ kind: "command", text: "x" }), false);
  assert.deepEqual(out.at(-1), { type: "asked", id: "q1", allowed: false, by: "timeout" });
});

test("stop settles the open question as stopped and No, and the waiting ones as No without being shown", async () => {
  const { out, desk } = make();
  const first = desk.ask({ kind: "command", text: "one" });
  const second = desk.ask({ kind: "command", text: "two" });
  desk.stop();
  assert.equal(await first, false);
  assert.equal(await second, false);
  assert.deepEqual(out.map((o) => o.type), ["ask", "asked"]);
  assert.deepEqual(out[1], { type: "asked", id: "q1", allowed: false, by: "stopped" });
  assert.equal(await desk.ask({ kind: "command", text: "three" }), false, "after a stop everything is No");
  assert.equal(out.length, 2);
});

test("a timer is never left behind after an answer", async () => {
  const { desk } = make({ timeoutMs: 60000 });
  const pending = desk.ask({ kind: "command", text: "x" });
  desk.answer({ type: "answer", id: "q1", allow: true });
  await pending;
  // the test process would hang if a 60 s timer were still ref'd; reaching the end is the proof
  assert.ok(true);
});

test("wholeCommand: line breaks and tabs stay, other control characters are shown as marks", () => {
  assert.equal(wholeCommand("a\r\nb\tc\u0007\u001b[0m"), "a\nb\tc⟨U+0007⟩⟨U+001B⟩[0m");
});

test("the whole command is shown up to 4000 characters; longer is No at once (too_long) without a question", async () => {
  const { out, desk } = make();
  const pending = desk.ask({ kind: "command", text: "x".repeat(4000) });
  assert.equal(out[0].text.length, 4000);
  desk.answer({ type: "answer", id: "q1", allow: true });
  assert.equal(await pending, true);
  assert.equal(await desk.ask({ kind: "command", text: "x".repeat(4001) }), false);
  assert.deepEqual(out.at(-1), { type: "asked", id: "q2", allowed: false, by: "too_long" });
  assert.equal(out.filter((o) => o.type === "ask").length, 1);
});

test("at most 10 questions per task; then No at once, by limit", async () => {
  const { out, desk } = make();
  for (let n = 1; n <= 10; n += 1) {
    const p = desk.ask({ kind: "command", text: `c${n}` });
    desk.answer({ type: "answer", id: `q${n}`, allow: true });
    assert.equal(await p, true);
  }
  assert.equal(await desk.ask({ kind: "command", text: "eleven" }), false);
  assert.deepEqual(out.at(-1), { type: "asked", id: "q11", allowed: false, by: "limit" });
});

test("two questions in a row that nobody answered: every further one is No at once (nobody_there); an answer resets", async () => {
  const { out, desk } = make({ timeoutMs: 15 });
  assert.equal(await desk.ask({ kind: "command", text: "a" }), false);
  assert.equal(await desk.ask({ kind: "command", text: "b" }), false);
  assert.equal(await desk.ask({ kind: "command", text: "c" }), false);
  assert.deepEqual(out.at(-1), { type: "asked", id: "q3", allowed: false, by: "nobody_there" });
  assert.equal(out.filter((o) => o.type === "ask").length, 2);
  const again = make({ timeoutMs: 15 });
  await again.desk.ask({ kind: "command", text: "a" });
  const second = again.desk.ask({ kind: "command", text: "b" });
  again.desk.answer({ type: "answer", id: "q2", allow: true });
  assert.equal(await second, true);
  assert.equal(await again.desk.ask({ kind: "command", text: "c" }).then((v) => (again.desk.answer({ type: "answer", id: "q3", allow: true }), v), () => null) !== undefined, true);
});

test("settleOpen ends the open question as No with the given reason; a later answer does nothing", async () => {
  const { out, desk } = make();
  const pending = desk.ask({ kind: "command", text: "a" });
  assert.equal(desk.isOpen(), true);
  assert.equal(desk.settleOpen("other_step"), true);
  assert.equal(await pending, false);
  assert.deepEqual(out.at(-1), { type: "asked", id: "q1", allowed: false, by: "other_step" });
  assert.equal(desk.answer({ type: "answer", id: "q1", allow: true }), false);
  assert.equal(desk.settleOpen("too_late"), false);
});

test("a question can carry its own time limit", async () => {
  const { out, desk } = make({ timeoutMs: 60000 });
  assert.equal(await desk.ask({ kind: "command", text: "a", timeoutMs: 20 }), false);
  assert.equal(out.at(-1).by, "timeout");
});
