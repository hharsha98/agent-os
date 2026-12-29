// The live strip at the top of the screen: the program's lifetime (start, one restart, end) and the words on it.
// A fake spawner stands in for osascript, so nothing here starts a real program or opens a window.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { askerName, cleanText, createStripProcess, createWorkStrip, DONE_SHOW_MS, stepFromTool, STRIP_SCRIPT } from "../server/runtime/tasks/work-strip.js";

// ---- the program ---------------------------------------------------------------------------------------------------

function fakeSpawner({ failOn = [] } = {}) {
  const spawned = [];
  const spawn = (command, args, options) => {
    if (failOn.includes(spawned.length)) {
      spawned.push(null);
      throw new Error("no osascript");
    }
    const child = new EventEmitter();
    child.lines = [];
    child.ended = false;
    child.killed = [];
    child.stdin = Object.assign(new EventEmitter(), {
      write: (text) => {
        if (child.brokenPipe) throw new Error("EPIPE");
        child.lines.push(text);
        return true;
      },
      end: () => {
        child.ended = true;
      }
    });
    child.kill = (signal) => child.killed.push(signal);
    child.unref = () => {};
    child.command = command;
    child.args = args;
    child.options = options;
    spawned.push(child);
    return child;
  };
  return { spawn, spawned, live: () => spawned.filter(Boolean) };
}
const MAC = { platform: "darwin", env: { PATH: "/usr/bin", HOME: "/Users/x", ANOTHER_SECRET: "nope" } };

test("the program is started on the first update with osascript's own script, and every update is one JSON line", () => {
  const f = fakeSpawner();
  const proc = createStripProcess({ ...MAC, spawn: f.spawn });
  assert.equal(proc.isOpen(), false);
  assert.equal(proc.send({ title: "a", line: "b", tone: "work" }, "t1"), true);
  assert.equal(proc.send({ hide: true }, "t1"), true);
  assert.equal(f.live().length, 1, "one program for the whole server");
  const [child] = f.live();
  assert.equal(child.command, "/usr/bin/osascript");
  assert.deepEqual(child.args.slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.equal(child.args[3], STRIP_SCRIPT);
  assert.deepEqual(child.lines, ['{"title":"a","line":"b","tone":"work"}\n', '{"hide":true}\n']);
  assert.deepEqual(child.options.stdio, ["pipe", "ignore", "ignore"], "no output is kept");
  assert.deepEqual(child.options.env, { PATH: "/usr/bin", HOME: "/Users/x" }, "no other variable is passed on");
});

test("the program script says what the brief asks: not activating, click-through, ends when its input closes, cobalt and amber borders", () => {
  assert.match(STRIP_SCRIPT, /NSPanel/);
  assert.match(STRIP_SCRIPT, /128/, "non-activating panel style");
  assert.match(STRIP_SCRIPT, /ignoresMouseEvents = true/);
  assert.match(STRIP_SCRIPT, /readInBackgroundAndNotify/);
  assert.match(STRIP_SCRIPT, /finished = true/);
  assert.match(STRIP_SCRIPT, /work: \[0\.3, 0\.47, 1\]/, "cobalt #4d78ff");
  assert.match(STRIP_SCRIPT, /ask: \[1, 0\.72, 0\.2\]/, "amber");
  assert.equal(STRIP_SCRIPT.includes("`"), false);
});

test("not on a Mac, not in a test run, and a spawner that throws: nothing happens, nothing is thrown", () => {
  const f = fakeSpawner();
  assert.equal(createStripProcess({ platform: "linux", env: {}, spawn: f.spawn }).send({ title: "a" }, "t"), false);
  assert.equal(createStripProcess({ platform: "win32", env: {}, spawn: f.spawn }).send({ title: "a" }, "t"), false);
  assert.equal(f.spawned.length, 0);
  // a test run without a fake spawner never starts the real program
  for (const env of [{ NODE_ENV: "test" }, { NODE_TEST_CONTEXT: "child-v8" }]) assert.equal(createStripProcess({ platform: "darwin", env }).send({ title: "a" }, "t"), false);
  const thrower = fakeSpawner({ failOn: [0] });
  const proc = createStripProcess({ ...MAC, spawn: thrower.spawn });
  assert.equal(proc.send({ title: "a" }, "t"), false);
  assert.equal(proc.isOpen(), false);
});

test("a program that ended is started again ONCE per task; another task may start its own", () => {
  const f = fakeSpawner();
  const proc = createStripProcess({ ...MAC, spawn: f.spawn });
  assert.equal(proc.send({ title: "1" }, "task_a"), true);
  f.live()[0].emit("exit");
  assert.equal(proc.isOpen(), false);
  assert.equal(proc.send({ title: "2" }, "task_a"), true, "the one restart");
  f.live()[1].emit("exit", 1);
  assert.equal(proc.send({ title: "3" }, "task_a"), false, "no second restart for the same task");
  assert.equal(f.live().length, 2);
  assert.equal(proc.send({ title: "4" }, "task_b"), true, "a new task gets its own start");
  assert.equal(f.live().length, 3);
});

test("a broken pipe is silent: the update is dropped and the next one starts again", () => {
  const f = fakeSpawner();
  const proc = createStripProcess({ ...MAC, spawn: f.spawn });
  proc.send({ title: "a" }, "t");
  f.live()[0].brokenPipe = true;
  assert.equal(proc.send({ title: "b" }, "t"), false);
  assert.equal(proc.isOpen(), false);
  f.live()[0].stdin.emit("error", new Error("EPIPE")); // an error event on the pipe is swallowed too
  assert.equal(proc.send({ title: "c" }, "t"), true, "one restart");
});

test("close ends its input at once and sends SIGTERM only if it is still there later", async () => {
  const f = fakeSpawner();
  const proc = createStripProcess({ ...MAC, spawn: f.spawn, graceMs: 20 });
  proc.send({ title: "a" }, "t");
  const [child] = f.live();
  proc.close();
  assert.equal(child.ended, true);
  assert.equal(proc.isOpen(), false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(child.killed, ["SIGTERM"]);
  const f2 = fakeSpawner();
  const quick = createStripProcess({ ...MAC, spawn: f2.spawn, graceMs: 20 });
  quick.send({ title: "a" }, "t");
  const [other] = f2.live();
  other.once = (event, fn) => other.on(event, fn);
  quick.close();
  other.emit("exit");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(other.killed, [], "ended by itself: nobody is signalled");
  quick.close(); // closing twice is fine
});

// ---- the words -----------------------------------------------------------------------------------------------------

function makeStrip() {
  const sent = [];
  let open = false;
  const timers = [];
  const closes = [];
  const fakeProcess = {
    isOpen: () => open,
    send: (update, key) => {
      open = true;
      sent.push({ ...update, key });
      return true;
    },
    close: () => {
      open = false;
      closes.push(sent.length);
    }
  };
  const strip = createWorkStrip({
    process: fakeProcess,
    doneMs: DONE_SHOW_MS,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    }
  });
  const last = () => sent.at(-1);
  const fire = () => timers.filter((t) => !t.cleared).pop()?.fn();
  return { strip, sent, last, timers, fire, closes };
}

test("a task that starts to work shows the helper and 'getting started'; no words before the helper does anything", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "Claude Code" });
  assert.deepEqual(t.last(), { title: "Hermes is thinking", line: "Getting started · Stop it in Agent OS", tone: "work", key: "task_1" });
});

test("Hermes steps: the title names the app, the line names only the KIND of step and counts them", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "x" });
  t.strip.event("task_1", { type: "tool", name: "computer_use", text: 'computer_use {"action":"capture","app":"Calculator"}' });
  assert.equal(t.last().title, "Hermes is using the screen");
  t.strip.event("task_1", { type: "working_in", app: "Calculator" });
  assert.equal(t.last().title, "Hermes is working in Calculator");
  t.strip.event("task_1", { type: "tool", name: "computer_use", text: 'computer_use {"action":"click","element":9}' });
  assert.deepEqual([t.last().title, t.last().line], ["Hermes is working in Calculator", "Clicking · step 2 · Stop it in Agent OS"]);
  for (const [action, words] of [["type", "Typing"], ["key", "Pressing keys"], ["scroll", "Scrolling"], ["drag", "Dragging"], ["set_value", "Filling in a field"], ["capture", "Looking at the window"], ["program", "Working in the window"]]) {
    t.strip.event("task_1", { type: "tool", name: "computer_use", text: `computer_use {"action":"${action}"}` });
    assert.match(t.last().line, new RegExp(`^${words} · step \\d+ · Stop it in Agent OS$`), action);
  }
});

test("without an app the title says what the helper does; leaving the screen forgets the app", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "x" });
  t.strip.event("task_1", { type: "working_in", app: "Calculator" });
  for (const [name, title, step] of [
    ["web_search", "Hermes is searching the web", "Searching the web"],
    ["web_extract", "Hermes is reading a web page", "Reading a web page"],
    ["terminal", "Hermes is running a command", "Running a command"],
    ["execute_code", "Hermes is running a command", "Running a command"],
    ["read_file", "Hermes is working with files", "Working with files"],
    ["todo_list", "Hermes is thinking", "Thinking"],
    ["something_new", "Hermes is thinking", "Thinking"]
  ]) {
    t.strip.event("task_1", { type: "tool", name, text: `${name} {"q":"private words"}` });
    assert.equal(t.last().title, title, name);
    assert.match(t.last().line, new RegExp(`^${step} · step`), name);
  }
});

test("OpenClaw's own lines: working_in with a step counts a step; without a step it does not", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "OpenClaw", askedBy: "x" });
  t.strip.event("task_1", { type: "working_in", app: "Safari", step: "Clicking" });
  assert.deepEqual([t.last().title, t.last().line], ["OpenClaw is working in Safari", "Clicking · step 1 · Stop it in Agent OS"]);
  t.strip.event("task_1", { type: "working_in", app: "Safari", step: "Typing" });
  assert.equal(t.last().line, "Typing · step 2 · Stop it in Agent OS");
  t.strip.event("task_1", { type: "working_in", app: "Notes" });
  assert.deepEqual([t.last().title, t.last().line], ["OpenClaw is working in Notes", "Typing · step 2 · Stop it in Agent OS"]);
});

test("nothing the person typed, no command, path, address or search word ever reaches the strip", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "x" });
  const secrets = ["hunter2-password", "rm -rf /Users/someone/private", "https://secret.example.com/path?token=abc", "my secret search words"];
  t.strip.event("task_1", { type: "tool", name: "computer_use", text: `computer_use {"action":"type","text":"${secrets[0]}"}` });
  t.strip.event("task_1", { type: "tool", name: "terminal", text: `terminal {"command":"${secrets[1]}"}` });
  t.strip.event("task_1", { type: "tool", name: "web_extract", text: `web_extract {"urls":["${secrets[2]}"]}` });
  t.strip.event("task_1", { type: "tool", name: "web_search", text: `web_search {"query":"${secrets[3]}"}` });
  t.strip.event("task_1", { type: "text", text: secrets[0] });
  t.strip.event("task_1", { type: "approval", text: secrets[1], allowed: true });
  t.strip.event("task_1", { type: "system", text: secrets[2] });
  for (const word of ["hunter2", "rm -rf", "secret.example", "private words", "secret search", "Users/harsha"]) {
    assert.equal(JSON.stringify(t.sent).includes(word), false, word);
  }
});

test("a question: amber, 'Answer it in Agent OS.', and back to the work when it is settled", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "x" });
  t.strip.event("task_1", { type: "working_in", app: "Calculator", step: "Clicking" });
  t.strip.event("task_1", { type: "ask", id: "q1", kind: "app", text: "The helper wants to use the app Terminal on the screen." });
  assert.deepEqual([t.last().title, t.last().line, t.last().tone], ["Hermes has a question", "Answer it in Agent OS.", "ask"]);
  assert.equal(JSON.stringify(t.last()).includes("Terminal"), false, "the question's own words are not shown");
  t.strip.event("task_1", { type: "asked", id: "q1", allowed: true, by: "person" });
  assert.deepEqual([t.last().title, t.last().tone], ["Hermes is working in Calculator", "work"]);
  t.strip.event("task_1", { type: "asked", id: "q2", allowed: false, by: "timeout" });
  assert.equal(t.last().tone, "work", "an 'asked' without a question changes nothing");
});

test("the end: Done with the asking app for four seconds, then the strip is hidden and the program ends", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "Claude Code" });
  t.strip.end("task_1", { state: "done" });
  assert.deepEqual(t.last(), { title: "Done", line: "The answer is back in Claude Code.", tone: "done", key: "task_1" });
  assert.equal(t.timers.at(-1).ms, 4000);
  assert.equal(t.closes.length, 0, "still on the screen");
  t.fire();
  assert.deepEqual(t.sent.at(-1), { hide: true, key: "" });
  assert.equal(t.closes.length, 1);
});

test("the end: the person's own words for each way it can end; an app that gave no name is 'your chat'", () => {
  const cases = [
    [{ state: "done", askedBy: "An app that gave no name" }, { title: "Done", line: "The answer is back in your chat.", tone: "done" }],
    [{ state: "done", askedBy: "" }, { title: "Done", line: "The answer is back in your chat.", tone: "done" }],
    [{ state: "done", askedBy: `A very long app name that goes on and on ${"x".repeat(40)}` }, { title: "Done", line: `The answer is back in ${"A very long app name that goes on and on".slice(0, 30).trimEnd()}.`, tone: "done" }],
    [{ state: "stopped", askedBy: "Claude Code" }, { title: "Stopped", line: "See the chat or Agent OS.", tone: "stopped" }],
    [{ state: "failed", askedBy: "Claude Code" }, { title: "It did not work", line: "See the chat or Agent OS.", tone: "failed" }],
    [{ state: "timed_out", askedBy: "Claude Code" }, { title: "It did not work", line: "See the chat or Agent OS.", tone: "failed" }],
    [{ state: "interrupted", askedBy: "Claude Code" }, { title: "It did not work", line: "See the chat or Agent OS.", tone: "failed" }]
  ];
  for (const [{ state, askedBy }, expected] of cases) {
    const t = makeStrip();
    t.strip.begin({ id: "task_1", helper: "Hermes", askedBy });
    t.strip.end("task_1", { state });
    const { key, ...shown } = t.last();
    assert.deepEqual(shown, expected, `${state} ${askedBy.slice(0, 20)}`);
  }
});

test("two tasks: when one ends, the other's words come back after the four seconds and the program stays", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "A" });
  t.strip.begin({ id: "task_2", helper: "OpenClaw", askedBy: "B" });
  t.strip.event("task_2", { type: "working_in", app: "Safari", step: "Clicking" });
  t.strip.end("task_1", { state: "done" });
  assert.equal(t.last().title, "Done");
  t.strip.event("task_2", { type: "working_in", app: "Safari", step: "Typing" });
  assert.equal(t.last().title, "Done", "Done is not pushed away early");
  t.fire();
  assert.deepEqual([t.last().title, t.last().line], ["OpenClaw is working in Safari", "Typing · step 2 · Stop it in Agent OS"]);
  assert.equal(t.closes.length, 0);
});

test("a second helper of the same task keeps the step count and forgets the old app", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "OpenClaw", askedBy: "x" });
  t.strip.event("task_1", { type: "working_in", app: "Safari", step: "Clicking" });
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "x" });
  assert.deepEqual([t.last().title, t.last().line], ["Hermes is thinking", "Thinking · step 1 · Stop it in Agent OS"]);
});

test("names are cleaned: control characters out, app names at 40, helper at 20, the asking app at 30", () => {
  const t = makeStrip();
  t.strip.begin({ id: "task_1", helper: "Hermes\n\u0007", askedBy: "x" });
  t.strip.event("task_1", { type: "working_in", app: `Cal\ncu\tlator ${"y".repeat(100)}` });
  assert.equal(t.last().title.includes("\n"), false);
  assert.ok(t.last().title.length <= 80);
  assert.match(t.last().title, /^Hermes is working in Cal cu lator y+$/);
  assert.equal(cleanText("a\u0000b\r\nc", 10), "a b c");
  assert.equal(cleanText(undefined, 5), "");
  assert.equal(cleanText("abcdefghij", 4), "abcd");
  assert.equal(askerName("  Claude Code \n"), "Claude Code");
  assert.equal(askerName(null), "your chat");
  assert.equal(askerName("An app that gave no name"), "your chat");
});

test("events for a task that never began, odd events, and a stopped strip are ignored", () => {
  const t = makeStrip();
  t.strip.event("task_9", { type: "tool", name: "terminal" });
  t.strip.end("task_9", { state: "done" });
  t.strip.begin({});
  t.strip.begin({ id: 5 });
  assert.equal(t.sent.length, 0);
  t.strip.begin({ id: "task_1", helper: "Hermes", askedBy: "x" });
  const before = t.sent.length;
  for (const event of [null, undefined, "x", 5, {}, { type: "raised", bundle: "/Applications/Notes.app" }, { type: "mystery" }]) t.strip.event("task_1", event);
  assert.equal(t.sent.length, before, "nothing new to say");
  t.strip.stop();
  t.strip.event("task_1", { type: "tool", name: "terminal" });
  t.strip.begin({ id: "task_2", helper: "Hermes", askedBy: "x" });
  assert.equal(t.sent.length, before);
  assert.equal(t.closes.length, 1);
});

test("stepFromTool: OpenClaw's tool names and the mcp prefixes are understood too", () => {
  assert.equal(stepFromTool({ name: "mcp__web_search" }).step, "Searching the web");
  assert.equal(stepFromTool({ name: "web_fetch" }).step, "Reading a web page");
  assert.equal(stepFromTool({ name: "screen__computer", text: "" }).screen, true);
  assert.equal(stepFromTool({ name: "exec" }).step, "Running a command");
  assert.equal(stepFromTool({}).step, "Thinking");
  assert.equal(stepFromTool(null).step, "Thinking");
});
