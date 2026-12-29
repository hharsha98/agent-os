// "Don't ask me during a full task", OpenClaw's side: the screen gate allows what would be a question and tells the runner (a note), the runner
// writes one line per step (200 at most), and the refused things stay refused. Fakes only: no real OpenClaw, no real screen program.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { createGate } from "../server/runtime/agents/openclaw-screen-gate.mjs";
import { createAppJudge } from "../server/runtime/agents/app-judge.js";
import { openQuestionChannel, parseJobLine } from "../server/runtime/agents/openclaw-task-runner.mjs";
import { fullScreenOverride, buildTaskRun } from "../server/runtime/agents/openclaw-task.js";
import { askEventFromObject, readEventLine, askEventLine } from "../server/runtime/agents/openclaw-ask-line.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const COMM = {
  100: "/Applications/Safari.app/Contents/MacOS/Safari",
  101: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  102: "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
  103: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
  104: "/Applications/Claude.app/Contents/MacOS/Claude"
};
const PREFIX = "Did this without asking (your setting): ";

function makeGate({ askSteps, answers = [], windows = [], rows = [] } = {}) {
  const toClient = [];
  const toDriver = [];
  const asked = [];
  const notes = [];
  const gate = createGate({
    toClient: (m) => toClient.push(m),
    toDriver: (m) => toDriver.push(m),
    judge: createAppJudge({ psComm: async (pid) => COMM[pid] || "", platform: "darwin", remember: false }),
    ask: (q) => {
      asked.push(q);
      const allow = answers.length ? answers.shift() : false;
      return { answer: new Promise((resolve) => setTimeout(() => resolve(allow), 20)), cancel: () => {} };
    },
    notify: (n) => notes.push(n),
    listWindows: async () => windows,
    listProcesses: async () => rows,
    ownPid: 9000,
    platform: "darwin",
    ...(askSteps === undefined ? {} : { askSteps })
  });
  const call = (id, name, args = {}) => gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const driverReplies = (id, result = { content: [{ type: "text", text: "ok" }] }) => gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id, result }));
  return { gate, toClient, toDriver, asked, notes, call, driverReplies };
}
const selectedAnswer = (name, pid) => ({ content: [{ type: "text", text: `Selected ${name} (pid ${pid}). Observe it with computer({}).` }], isError: false });
const errorText = (m) => (m.result?.isError ? m.result.content[0].text : null);
const window = (pid) => ({ pid, x: 0, y: 0, width: 9, height: 9 });
const words = (t) => t.notes.filter((n) => n.withoutAsking !== undefined).map((n) => n.withoutAsking);

test("the gate with the questions off: an 'ask' app is allowed at once and one note is sent; nothing is asked", async () => {
  const t = makeGate({ askSteps: false });
  t.call(1, "apps", { select: 104 }); // Claude
  await sleep(40);
  assert.deepEqual(t.asked, []);
  assert.deepEqual(words(t), ["The helper wants to use the app Claude on the screen."]);
  assert.equal(t.toDriver.at(-1).id, 1, "the call went to the driver");
  t.driverReplies(1);
  t.call(2, "computer", {});
  await sleep(40);
  assert.equal(t.toDriver.at(-1).id, 2);
  assert.equal(t.notes.length, 1, "once per app, as with a Yes");
});

test("the default and askSteps true ask as before; a non-boolean also asks", async () => {
  for (const askSteps of [undefined, true, "false", 0, null]) {
    const t = makeGate({ askSteps, answers: [true] });
    t.call(1, "apps", { select: 104 });
    await sleep(60);
    assert.equal(t.asked.length, 1, String(askSteps));
    assert.deepEqual(t.notes, []);
  }
});

test("never apps are still refused with the questions off: by name and by program, and no note", async () => {
  const t = makeGate({ askSteps: false });
  t.call(1, "apps", { launch: "Keychain Access" });
  await sleep(30);
  assert.match(errorText(t.toClient.at(-1)), /Keychain Access/);
  t.call(2, "apps", { select: 101 });
  await sleep(30);
  assert.ok(errorText(t.toClient.at(-1)));
  assert.deepEqual(t.notes, []);
  assert.equal(t.toDriver.length, 0);
});

test("System Settings with the questions off: opening and every changing call are allowed and noted in plain words; a step too long to read is allowed too", async () => {
  const t = makeGate({ askSteps: false, windows: [window(102)] });
  t.call(1, "apps", { select: 102 });
  await sleep(40);
  t.driverReplies(1, selectedAnswer("System Settings", 102));
  t.call(2, "computer", { actions: [{ click: { name: "Wi-Fi" } }, { set: { row: 1, value: "x" } }] });
  await sleep(40);
  assert.deepEqual(t.asked, []);
  assert.equal(words(t)[0], "The helper wants to open System Settings and look at it.");
  assert.match(words(t)[1], /^The helper wants to change something in System Settings: click "Wi-Fi", set control number 1 \(name unknown\) to "x"$/);
  for (const note of words(t)) assert.equal(/needs its own Yes|asks you/.test(note), false, note);
  t.driverReplies(2);
  t.call(3, "computer", {});
  await sleep(40);
  assert.equal(t.notes.length, 2, "just looking: no new note");
  t.driverReplies(3);
  t.call(4, "computer", { actions: [{ insert: "y".repeat(3000) }] });
  await sleep(40);
  assert.equal(t.notes.length, 3, "too long to read is a question's rule");
  assert.equal(t.toDriver.at(-1).id, 4);
});

test("a terminal with the questions off: allowed; an AI inside, a multiplexer or a failed look is still refused, and nothing is noted for that call", async () => {
  const rows = [{ pid: 103, ppid: 1, command: "Terminal" }, { pid: 200, ppid: 103, command: "-zsh" }];
  const run = async (list) => {
    const t = makeGate({ askSteps: false, rows: list, windows: [window(103)] });
    t.call(1, "apps", { select: 103 });
    await sleep(40);
    t.driverReplies(1);
    t.call(2, "computer", { actions: [{ type: { text: "ls" } }] });
    await sleep(40);
    return t;
  };
  const fine = await run(rows);
  assert.deepEqual(fine.asked, []);
  assert.equal(fine.toDriver.at(-1).id, 2);
  assert.ok(words(fine)[0].startsWith("The helper wants to use Terminal."));
  assert.deepEqual(fine.notes.at(-1), { terminalUsed: "Terminal" });
  assert.equal(words(fine).length, 1);
  for (const bad of [[...rows, { pid: 201, ppid: 200, command: "codex" }], [...rows, { pid: 201, ppid: 200, command: "claude" }], [...rows, { pid: 201, ppid: 200, command: "tmux" }], null]) {
    const t = await run(bad);
    assert.match(errorText(t.toClient.at(-1)), /Claude Code or another AI works in Terminal|can't check what runs in Terminal/);
    assert.equal(t.notes.some((n) => n.terminalUsed), false);
    assert.equal(words(t).length, 1, "only the line of looking at the app; the refused call leaves no 'did this' line");
    assert.deepEqual(t.asked, []);
  }
});

test("the window in front is still checked with the questions off: a refused call leaves no note", async () => {
  // a window of Keychain Access (never) lies over the selected app
  const t = makeGate({ askSteps: false, windows: [{ pid: 101, x: 0, y: 0, width: 50, height: 50, layer: 0 }, window(104)] });
  t.call(1, "apps", { select: 104 });
  await sleep(40);
  t.driverReplies(1);
  t.call(2, "computer", { actions: [{ click: { name: "OK" } }] });
  await sleep(40);
  assert.match(errorText(t.toClient.at(-1)), /Another app's window is in front/);
  assert.equal(words(t).length, 1, "only the line of selecting the app; the refused click leaves none");
});

// ---- the runner: the note becomes one line, 200 at most -----------------------------------------------------------------

async function talk(socketPath, lines) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => lines.forEach((l) => socket.write(`${typeof l === "string" ? l : JSON.stringify(l)}\n`)));
    socket.on("data", (c) => (data += c));
    socket.on("close", () => resolve(data));
    socket.on("error", () => resolve(data));
    setTimeout(() => { socket.destroy(); resolve(data); }, 300);
  });
}
async function channel(extra = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aosg-nq"));
  const gate = { dir: path.join(dir, "g"), socket: path.join(dir, "g", "g.sock"), token: "T".repeat(32) };
  const events = [];
  const opened = openQuestionChannel(gate, { write: (e) => events.push(e), ...extra });
  await opened.ready;
  return { gate, events, opened, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("the runner: a note 'withoutAsking' is one system line of at most 300 characters, only when the job says the questions are off", async () => {
  const off = await channel({ askSteps: false });
  try {
    await talk(off.gate.socket, [{ token: off.gate.token, kind: "note", withoutAsking: "The helper wants to use the app Claude on the screen." }]);
    await talk(off.gate.socket, [{ token: off.gate.token, kind: "note", withoutAsking: `line one\nline two ${"z".repeat(900)}` }]);
    assert.equal(off.events.length, 2);
    assert.deepEqual(off.events[0], { type: "system", text: `${PREFIX}The helper wants to use the app Claude on the screen.`, data: { withoutAsking: true } });
    assert.ok(off.events[1].text.length <= 300);
    assert.equal(/[\r\n]/.test(off.events[1].text), false);
    assert.equal(off.events.some((e) => e.type === "ask"), false);
  } finally {
    off.opened.close();
    await off.cleanup();
  }
  const on = await channel();
  try {
    await talk(on.gate.socket, [{ token: on.gate.token, kind: "note", withoutAsking: "something" }]);
    assert.deepEqual(on.events, [], "a task that asks writes no such line, whatever the gate says");
  } finally {
    on.opened.close();
    await on.cleanup();
  }
});

test("the runner: 200 lines, then ONE line 'More steps like this are not listed.'", async () => {
  const off = await channel({ askSteps: false });
  try {
    for (let n = 1; n <= 203; n += 1) await talk(off.gate.socket, [{ token: off.gate.token, kind: "note", withoutAsking: `step ${n}` }]);
    assert.equal(off.events.filter((e) => e.data?.withoutAsking === true).length, 200);
    assert.deepEqual(off.events.filter((e) => e.data?.withoutAskingMore).map((e) => e.text), ["More steps like this are not listed."]);
    assert.equal(off.events.length, 201);
  } finally {
    off.opened.close();
    await off.cleanup();
  }
});

test("the line is read by the server's parser (the run's word needed), and only in this exact form", () => {
  const word = "0123456789abcdef0123456789abcdef";
  const event = { type: "system", text: `${PREFIX}x`, data: { withoutAsking: true } };
  assert.deepEqual(readEventLine(askEventLine(event, word), word), { kind: "event", event });
  const more = { type: "system", text: "More steps like this are not listed.", data: { withoutAskingMore: true } };
  assert.deepEqual(askEventFromObject(more), more);
  assert.equal(askEventFromObject({ type: "system", text: "x", data: { withoutAsking: true } }), null, "the words must be the fixed ones");
  assert.equal(askEventFromObject({ type: "system", text: "Hello", data: { withoutAskingMore: true } }), null);
  const long = askEventFromObject({ type: "system", text: `${PREFIX}${"y".repeat(900)}`, data: { withoutAsking: true } });
  assert.equal(long.text.length, 300);
});

test("the job line and the plan: askSteps false goes to the runner and the gate's environment, only for a full task with the screen", () => {
  const base = { taskId: "t1", task: "do it", access: "full", notes: "", detected: { path: "/fake/openclaw" }, runDir: "/tmp/x", screenDriver: { command: "/fake/cua-driver" } };
  const job = (plan) => JSON.parse(plan.stdin);
  const quiet = buildTaskRun({ ...base, askSteps: false }, (parser) => ({ parseLine: () => null, ...parser }));
  assert.equal(job(quiet).askSteps, false);
  const override = JSON.parse(job(quiet).args[job(quiet).args.indexOf("--config-override") + 1]);
  assert.equal(override.mcp.servers.screen.env.AGENT_OS_GATE_QUIET, "1");
  const normal = buildTaskRun({ ...base }, (parser) => ({ parseLine: () => null, ...parser }));
  assert.equal("askSteps" in job(normal), false);
  const normalOverride = JSON.parse(job(normal).args[job(normal).args.indexOf("--config-override") + 1]);
  assert.equal("AGENT_OS_GATE_QUIET" in normalOverride.mcp.servers.screen.env, false);
  // without the screen: no gate, nothing to switch
  const none = buildTaskRun({ ...base, screenDriver: null, askSteps: false }, (parser) => ({ parseLine: () => null, ...parser }));
  assert.equal("askSteps" in job(none), false);
  // an ordinary override stays exactly as it was
  assert.equal(JSON.stringify(fullScreenOverride({ gatePath: "/g", node: "/n", driver: "/d", socket: "/s", token: "T" })).includes("QUIET"), false);
  const gate = { dir: "/tmp/aosg-x", socket: "/tmp/aosg-x/g.sock", token: "T".repeat(32) };
  const make = (extra) => JSON.stringify({ eventWord: "0123456789abcdef0123456789abcdef", openclawPath: "/o", args: [], prompt: "p", cwd: "/c", budgetSeconds: 5, gate, ...extra });
  assert.equal(parseJobLine(make({ askSteps: false })).job.askSteps, false);
  for (const odd of ["false", 0, null, true]) assert.equal("askSteps" in parseJobLine(make({ askSteps: odd })).job, false, String(odd));
  assert.equal("askSteps" in parseJobLine(JSON.stringify({ eventWord: "0123456789abcdef0123456789abcdef", openclawPath: "/o", args: [], prompt: "p", cwd: "/c", budgetSeconds: 5, askSteps: false })).job, false, "no gate, nothing to switch");
});
