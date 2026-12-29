// The OpenClaw screen gate: the rules (createGate with fakes) and the real program between a fake client and a fake driver.
// The fake driver is a small node script that speaks MCP over stdio; the real screen program is never started.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { actionsInWords, ALLOWED_TOOLS, askRunner, createGate, rowsOfView } from "../server/runtime/agents/openclaw-screen-gate.mjs";
import { createAppJudge } from "../server/runtime/agents/app-judge.js";
import { ancestorsOf, findAiInside, programNames, windowsInFront } from "../server/runtime/agents/screen-guards.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const GATE = path.resolve("server/runtime/agents/openclaw-screen-gate.mjs");

// ---- the rules ---------------------------------------------------------------------------------------------------------
const COMM = {
  100: "/Applications/Safari.app/Contents/MacOS/Safari",
  101: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  102: "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
  103: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
  104: "/Applications/Claude.app/Contents/MacOS/Claude"
};

function makeGate({ answers = [], windows = [], rows = [] } = {}) {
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
      let cancelled = null;
      const open = { answer: new Promise((resolve) => setTimeout(() => resolve(cancelled ? false : allow), 20)), cancel: (by) => { cancelled = by; } };
      open.cancelled = () => cancelled;
      return open;
    },
    notify: (n) => notes.push(n),
    listWindows: async () => windows,
    listProcesses: async () => rows,
    ownPid: 9000,
    platform: "darwin"
  });
  const call = (id, name, args = {}) => gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  // the driver answers a call that was forwarded
  const driverReplies = (id, result = { content: [{ type: "text", text: "ok" }] }) => gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id, result }));
  return { gate, toClient, toDriver, asked, notes, call, driverReplies };
}
// The real shape of the driver's answer to apps launch / select (version 0.82.1).
const selectedAnswer = (name, pid) => ({ content: [{ type: "text", text: `Selected ${name} (pid ${pid}). Observe it with computer({}).` }], isError: false });
const errorText = (m) => (m.result?.isError ? m.result.content[0].text : null);

test("only apps and computer are shown and called (never browser or recording)", async () => {
  assert.deepEqual([...ALLOWED_TOOLS], ["apps", "computer"]);
  const t = makeGate();
  t.gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(t.toDriver.length, 1);
  t.gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: ["apps", "computer", "browser", "recording"].map((name) => ({ name })) } }));
  assert.deepEqual(t.toClient[0].result.tools.map((x) => x.name), ["apps", "computer"]);
  for (const [id, name] of [[2, "recording"], [3, "browser"]]) {
    t.call(id, name, { url: "https://example.com" });
    await sleep(10);
    assert.match(errorText(t.toClient.at(-1)), /only lets a helper use apps and computer/);
  }
  assert.equal(t.toDriver.length, 1, "never forwarded");
});

test("a parse error and a wrong shape get clean errors", () => {
  const t = makeGate();
  t.gate.fromClient("{not json");
  t.gate.fromClient("[1,2]");
  assert.equal(t.toClient[0].error.code, -32700);
  assert.equal(t.toClient[1].error.code, -32600);
  assert.equal(t.toDriver.length, 0);
});

test("apps: listing goes through; launching a never app is refused by name, a password app by its program", async () => {
  const t = makeGate();
  t.call(1, "apps", {});
  await sleep(20);
  assert.equal(t.toDriver.length, 1);
  t.driverReplies(1);
  t.call(3, "apps", { launch: "Keychain Access" });
  await sleep(30);
  t.call(4, "apps", { select: 101 });
  await sleep(40);
  assert.equal(errorText(t.toClient.find((m) => m.id === 3)), "Agent OS won't let a helper control Keychain Access.");
  assert.equal(errorText(t.toClient.find((m) => m.id === 4)), "Agent OS won't let a helper control Keychain Access.");
  assert.equal(t.toDriver.length, 1);
  assert.deepEqual(t.asked, []);
});

test("computer without a selected app is an error that says to call apps with select first", async () => {
  const t = makeGate();
  t.call(1, "computer", {});
  await sleep(10);
  assert.match(errorText(t.toClient[0]), /Call apps with select first/);
});

test("computer acts on the app selected last, and the rule is checked again on every call", async () => {
  const t = makeGate();
  t.call(1, "apps", { select: 100 });
  await sleep(20);
  t.driverReplies(1);
  t.call(2, "computer", {});
  await sleep(20);
  assert.equal(t.toDriver.at(-1).id, 2);
  t.driverReplies(2);
  // the selection moves to a password app: refused on its computer call, however it got selected
  t.call(3, "apps", { select: 101 });
  await sleep(20);
  assert.equal(t.toDriver.length, 2, "the select itself was refused");
  t.gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "computer", arguments: {} } }));
  await sleep(20);
  assert.equal(t.toDriver.at(-1).id, 9, "still the safe app");
});

test("A1: a launch is read from the real answer 'Selected <name> (pid N)'; no number found selects nothing; a failed select keeps the old selection", async () => {
  const windows = [{ pid: 100, x: 0, y: 0, width: 100, height: 100 }];
  const t = makeGate({ windows });
  t.call(1, "apps", { launch: "Safari" });
  await sleep(20);
  t.driverReplies(1, selectedAnswer("Safari", 100));
  t.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(40);
  assert.equal(t.toDriver.at(-1).id, 2, "the window check ran with the pid from the launch answer and passed");
  t.driverReplies(2);
  // a window of a password app in front: only visible if the pid was really read
  const bad = makeGate({ windows: [{ pid: 101, x: 0, y: 0, width: 300, height: 300 }, { pid: 100, x: 0, y: 0, width: 100, height: 100 }] });
  bad.call(1, "apps", { launch: "Safari" });
  await sleep(20);
  bad.driverReplies(1, selectedAnswer("Safari", 100));
  bad.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(40);
  assert.match(errorText(bad.toClient.at(-1)), /Another app's window is in front \(Keychain Access\)/);
  // an answer without a process number: nothing is selected
  const none = makeGate();
  none.call(1, "apps", { launch: "Safari" });
  await sleep(20);
  none.driverReplies(1, { content: [{ type: "text", text: "Launched somehow" }] });
  none.call(2, "computer", {});
  await sleep(20);
  assert.match(errorText(none.toClient.at(-1)), /Call apps with select first/);
  // a failed select keeps the old selection (the real driver does too)
  t.call(3, "apps", { select: 100 });
  await sleep(20);
  t.driverReplies(3, selectedAnswer("Safari", 100));
  t.call(4, "apps", { select: 12345 });
  await sleep(30);
  t.driverReplies(4, { isError: true, content: [{ type: "text", text: "no visible window for that process. Call apps to list apps" }] });
  t.call(5, "computer", {});
  await sleep(30);
  assert.equal(t.toDriver.at(-1).id, 5, "still Safari");
});

test("an app that asks: the person is asked once per task and app; No refuses; looking at System Settings needs one Yes", async () => {
  const t = makeGate({ answers: [true] });
  t.call(1, "apps", { select: 104 }); // Claude
  await sleep(60);
  assert.equal(t.asked.length, 1);
  assert.deepEqual({ kind: t.asked[0].kind, app: t.asked[0].app, group: t.asked[0].group }, { kind: "app", app: "Claude", group: "other" });
  t.driverReplies(1);
  t.call(2, "computer", {});
  await sleep(60);
  assert.equal(t.asked.length, 1, "once per app");
  assert.equal(t.toDriver.at(-1).id, 2);
  const no = makeGate({ answers: [false] });
  no.call(1, "apps", { select: 104 });
  await sleep(60);
  assert.match(errorText(no.toClient[0]), /did not allow/);
  assert.equal(no.toDriver.length, 0);
});

test("System Settings: every call with actions is its own question, in plain words; looking is free after a Yes", async () => {
  const t = makeGate({ answers: [true, true, false] });
  t.call(1, "apps", { select: 102 });
  await sleep(60);
  t.driverReplies(1, selectedAnswer("System Settings", 102));
  t.call(2, "computer", { actions: [{ click: { name: "Wi-Fi" } }, { set: { row: 1, value: "x" } }] });
  await sleep(60);
  assert.equal(t.asked.length, 2);
  assert.equal(t.asked[1].group, "settings");
  assert.match(t.asked[1].text, /click "Wi-Fi", set control number 1 \(name unknown\) to "x"/);
  t.driverReplies(2);
  t.call(3, "computer", {});
  await sleep(60);
  assert.equal(t.asked.length, 2, "just looking: no new question");
  t.driverReplies(3);
  t.call(4, "computer", { actions: [{ click: { name: "Delete" } }] });
  await sleep(60);
  assert.equal(t.asked.length, 3);
  assert.match(errorText(t.toClient.at(-1)), /did not allow this step/);
});

test("while a question is open any other call is refused and the question is settled as No (other_step)", async () => {
  const t = makeGate({ answers: [true] });
  t.call(1, "apps", { select: 104 });
  await sleep(5);
  assert.equal(t.gate.asking, true);
  t.call(2, "browser", {});
  assert.match(errorText(t.toClient[0]), /question to the person was open/);
  await sleep(60);
  assert.match(errorText(t.toClient[1]), /did not allow/, "the first call ended as No");
  assert.equal(t.toDriver.length, 0);
});

test("windowsInFront: only windows that lie in front of and overlap a window of the app; unreadable is null", () => {
  const list = [
    { pid: 5, x: 0, y: 0, width: 50, height: 50 },
    { pid: 7, x: 500, y: 500, width: 10, height: 10 },
    { pid: 6, x: 20, y: 20, width: 100, height: 100 },
    { pid: 5, x: 0, y: 0, width: 200, height: 200 }
  ];
  assert.deepEqual(windowsInFront(list, 6), [5]);
  assert.deepEqual(windowsInFront(list, 5), [6], "another app's window in front of its big window; its own windows never count");
  assert.deepEqual(windowsInFront(list, 7), []);
  assert.equal(windowsInFront(null, 6), null);
});

test("a window of a password app in front of the selected app: refused before the input; an unreadable list too", async () => {
  const windows = [{ pid: 101, x: 0, y: 0, width: 300, height: 300 }, { pid: 100, x: 100, y: 100, width: 300, height: 300 }];
  const t = makeGate({ windows });
  t.call(1, "apps", { select: 100 });
  await sleep(20);
  t.driverReplies(1);
  t.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(30);
  assert.equal(errorText(t.toClient.at(-1)), "Another app's window is in front (Keychain Access). Move it or work without it.");
  t.driverReplies(2);
  t.call(3, "computer", {}); // just looking is fine
  await sleep(30);
  assert.equal(t.toDriver.at(-1).id, 3);
  const apart = makeGate({ windows: [{ pid: 101, x: 900, y: 900, width: 10, height: 10 }, { pid: 100, x: 0, y: 0, width: 100, height: 100 }] });
  apart.call(1, "apps", { select: 100 });
  await sleep(20);
  apart.driverReplies(1);
  apart.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(30);
  assert.equal(apart.toDriver.at(-1).id, 2, "no overlap");
  const unreadable = makeGate({ windows: null });
  unreadable.call(1, "apps", { select: 100 });
  await sleep(20);
  unreadable.driverReplies(1);
  unreadable.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(30);
  assert.match(errorText(unreadable.toClient.at(-1)), /Move it or work without it/);
});

test("programNames and findAiInside: an AI, a multiplexer, the helper's own branch, a failed look", () => {
  assert.deepEqual(programNames("/usr/local/bin/node /opt/x/codex.js --flag"), ["node", "codex"]);
  assert.deepEqual(programNames("claude --resume"), ["claude"]);
  const rows = [
    { pid: 10, ppid: 1, command: "Terminal" },
    { pid: 11, ppid: 10, command: "-zsh" },
    { pid: 12, ppid: 11, command: "/usr/local/bin/node /x/bin/claude" },
    { pid: 20, ppid: 10, command: "-zsh" },
    { pid: 21, ppid: 20, command: "tmux: client" },
    { pid: 30, ppid: 10, command: "-zsh" },
    { pid: 31, ppid: 30, command: "openclaw agent" }
  ];
  assert.deepEqual(findAiInside(rows, 10, []), { problem: "ai", name: "claude" });
  assert.deepEqual(findAiInside(rows.filter((r) => r.pid >= 20 && r.pid < 30 || r.pid === 10), 10, []), { problem: "multiplexer", name: "tmux" });
  assert.equal(findAiInside(rows.filter((r) => [10, 30, 31].includes(r.pid)), 10, [30, 31]), null, "the helper's own branch is skipped");
  assert.deepEqual(findAiInside(null, 10, []), { problem: "unreadable" });
  assert.deepEqual(ancestorsOf([{ pid: 9000, ppid: 30 }, { pid: 30, ppid: 10 }, { pid: 10, ppid: 1 }], 9000), [9000, 30, 10]);
});

test("input into a terminal: refused while an AI works in it or the look failed; otherwise allowed after a Yes and reported once", async () => {
  const rows = [{ pid: 103, ppid: 1, command: "Terminal" }, { pid: 200, ppid: 103, command: "-zsh" }];
  const ai = makeGate({ answers: [true], rows: [...rows, { pid: 201, ppid: 200, command: "codex" }], windows: [{ pid: 103, x: 0, y: 0, width: 9, height: 9 }] });
  ai.call(1, "apps", { select: 103 });
  await sleep(60);
  ai.driverReplies(1);
  ai.call(2, "computer", { actions: [{ type: { text: "ls" } }] });
  await sleep(40);
  assert.equal(errorText(ai.toClient.at(-1)), "Claude Code or another AI works in Terminal, so Agent OS won't let a helper type there. Use your command tool.");
  assert.equal(ai.asked[0].group, "terminal");
  assert.deepEqual(ai.notes, []);
  const failed = makeGate({ answers: [true], rows: null, windows: [{ pid: 103, x: 0, y: 0, width: 9, height: 9 }] });
  failed.call(1, "apps", { select: 103 });
  await sleep(60);
  failed.driverReplies(1);
  failed.call(2, "computer", { actions: [{ type: { text: "ls" } }] });
  await sleep(40);
  assert.match(errorText(failed.toClient.at(-1)), /can't check what runs in Terminal/);
  const fine = makeGate({ answers: [true], rows, windows: [{ pid: 103, x: 0, y: 0, width: 9, height: 9 }] });
  fine.call(1, "apps", { select: 103 });
  await sleep(60);
  fine.driverReplies(1);
  fine.call(2, "computer", { actions: [{ type: { text: "ls" } }] });
  await sleep(40);
  assert.equal(fine.toDriver.at(-1).id, 2);
  fine.driverReplies(2);
  fine.call(3, "computer", { actions: [{ type: { text: "ls" } }] });
  await sleep(40);
  assert.deepEqual(fine.notes, [{ terminalUsed: "Terminal" }], "reported once");
});

test("a dead driver ends waiting calls with an error result and later calls too", async () => {
  const t = makeGate();
  t.call(1, "apps", {});
  await sleep(20);
  t.gate.driverGone();
  assert.match(errorText(t.toClient.at(-1)), /screen program has ended/);
  t.call(2, "apps", {});
  await sleep(20);
  assert.match(errorText(t.toClient.at(-1)), /screen program has ended/);
});

test("actionsInWords: plain words, whole values, and a row number becomes the name of the control", () => {
  assert.equal(actionsInWords([{ click: { name: "OK" } }, { key: "cmd+w" }]), 'click "OK", key "cmd+w"');
  assert.equal(actionsInWords(null), "");
  const rows = new Map([[4, 'CheckBox "Screen Recording"']]);
  assert.equal(actionsInWords([{ click: { row: 4 } }], rows), 'click CheckBox "Screen Recording"');
  assert.equal(actionsInWords([{ click: { row: 9 } }], rows), "click control number 9 (name unknown)");
  assert.equal(actionsInWords([{ click: { point: [10, 20] } }]), "click the point 10,20 of the window");
  assert.equal(actionsInWords([{ set: { row: 4, value: "x".repeat(200) } }], rows), `set CheckBox "Screen Recording" to "${"x".repeat(200)}"`);
  assert.equal(actionsInWords([{ menu: ["File", "Save"] }]), 'menu "File > Save"');
});

test("System Settings: the question names the control behind a row number, and a step too long to read is refused", async () => {
  const t = makeGate({ answers: [true, true], windows: [{ pid: 102, x: 0, y: 0, width: 9, height: 9 }] });
  t.call(1, "apps", { select: 102 });
  await sleep(60);
  t.driverReplies(1, selectedAnswer("System Settings", 102));
  t.call(2, "computer", {});
  await sleep(30);
  t.driverReplies(2, { content: [{ type: "text", text: "Windows: {}" }, { type: "text", text: 'Current view 1 · window 5\n- [0] AXWindow "Privacy" [id=main]\n  - [7] AXCheckBox (Screen Recording) [id=X actions=[press]]' }] });
  t.call(3, "computer", { view: 1, actions: [{ click: { row: 7 } }] });
  await sleep(60);
  assert.match(t.asked.at(-1).text, /click checkbox "Screen Recording"/);
  t.driverReplies(3);
  // The real shapes of System Settings (0.82.1): a text control has ` = "name"`, a row of the side bar has its name in the lines below it.
  assert.equal(t.asked[0].group, "other", "opening it is not a change");
  assert.equal(t.asked[0].text, "The helper wants to open System Settings and look at it. Every change there needs its own Yes.");
  const rows = rowsOfView([{ text: 'Current view 3 · window 5\n- [0] AXWindow "Wi-Fi" [id=main]\n  - [22] AXRow\n  - [23] AXStaticText = "General" [id=com.apple.x]\n  - [24] AXRow\n  - [26] AXRow\n  - [27] AXStaticText = "Sound"\n  - [40] AXButton' }]);
  assert.equal(rows.get(23), 'text "General"');
  assert.equal(rows.get(22), 'row "General"');
  assert.equal(rows.get(24), "row without a name (number 24)");
  assert.equal(rows.get(40), "button without a name (number 40)");
  const before = t.asked.length;
  t.call(4, "computer", { view: 2, actions: [{ insert: "y".repeat(3000) }] });
  await sleep(60);
  assert.equal(t.asked.length, before, "not asked");
  assert.match(errorText(t.toClient.at(-1)), /Send fewer actions/);
});

test("unclear calls never reach the driver: launch and select together, actions that are not a list, a list request with an open id", async () => {
  const t = makeGate({ windows: [{ pid: 100, x: 0, y: 0, width: 9, height: 9 }] });
  t.call(1, "apps", { launch: "Safari", select: 101 });
  await sleep(30);
  assert.equal(t.toDriver.length, 0);
  t.call(2, "apps", { select: 100 });
  await sleep(30);
  t.gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
  assert.equal(t.toDriver.length, 1, "the open id is not used twice");
  t.driverReplies(2, selectedAnswer("Safari", 100));
  t.call(3, "computer", { actions: { click: { name: "OK" } } });
  await sleep(30);
  assert.equal(t.toDriver.length, 1);
  assert.match(errorText(t.toClient.at(-1)), /actions must be a list/);
});

// ---- asking the runner ----------------------------------------------------------------------------------------------
test("askRunner: one line out with the token, the answer comes back; no socket or a closed one is No", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aosg-"));
  const sock = path.join(dir, "g.sock");
  const got = [];
  const server = net.createServer((c) => c.on("data", (d) => { got.push(JSON.parse(String(d).split("\n")[0])); c.write(`${JSON.stringify({ allow: true })}\n`); }));
  await new Promise((resolve) => server.listen(sock, resolve));
  try {
    assert.equal(await askRunner(sock, "tok", { kind: "app", app: "X", text: "t" }).answer, true);
    assert.equal(got[0].token, "tok");
    assert.equal(got[0].app, "X");
    assert.equal(await askRunner(path.join(dir, "none.sock"), "tok", { kind: "app" }).answer, false);
    assert.equal(await askRunner("", "", { kind: "app" }).answer, false);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- the real program between a fake client and a fake driver ------------------------------------------------------------
const FAKE_DRIVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const tools = ["apps", "computer", "browser", "recording"].map((name) => ({ name, inputSchema: { type: "object" } }));
process.on("SIGTERM", () => process.exit(0));
rl.on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-driver" } });
  if (m.method === "tools/list") return reply({ tools });
  if (m.method === "tools/call") {
    if (m.params.arguments && m.params.arguments.crash) process.exit(3);
    const a = m.params.arguments || {};
    // the real answers of the screen program (0.82.1)
    if (m.params.name === "apps" && typeof a.launch === "string") return reply({ content: [{ type: "text", text: "Selected " + a.launch + " (pid 86634). Observe it with computer({})." }], isError: false });
    if (m.params.name === "apps" && Number.isInteger(a.select)) return reply({ content: [{ type: "text", text: a.select === 99999 ? "no visible window for that process. Call apps to list apps" : "Selected App (pid " + a.select + "). Observe it with computer({})." }], isError: a.select === 99999 });
    return reply({ content: [{ type: "text", text: "driver saw " + m.params.name + " " + JSON.stringify(m.params.arguments) + " env:" + Object.keys(process.env).sort().join(",") }] });
  }
});
`;

async function withProgram(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aosg-prog-"));
  const driverJs = path.join(dir, "driver.cjs");
  const driver = path.join(dir, "driver");
  await writeFile(driverJs, FAKE_DRIVER);
  await writeFile(driver, `#!/bin/sh\necho "$@" > "${dir}/args"\nexec "${process.execPath}" "${driverJs}"\n`);
  await chmod(driver, 0o755);
  const child = spawn(process.execPath, [GATE, driver], { env: { PATH: process.env.PATH, HOME: dir, SECRET_KEY: "nope", AGENT_OS_GATE_SOCKET: "", AGENT_OS_GATE_TOKEN: "" }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let buffer = "";
  child.stdout.on("data", (c) => { buffer += c; for (let n = buffer.indexOf("\n"); n >= 0; n = buffer.indexOf("\n")) { lines.push(JSON.parse(buffer.slice(0, n))); buffer = buffer.slice(n + 1); } });
  const closed = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  const reply = async (id) => { const deadline = Date.now() + 5000; while (Date.now() < deadline) { const f = lines.find((l) => l.id === id); if (f) return f; await sleep(15); } throw new Error(`no reply ${id}`); };
  try {
    return await fn({ child, send, reply, closed, dir, lines });
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}

test("the program: list, a browser call, a refused app and the driver's environment", async () => {
  await withProgram(async ({ send, reply, dir }) => {
    send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.deepEqual((await reply(1)).result.tools.map((t) => t.name), ["apps", "computer"]);
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "apps", arguments: {} } });
    const result = (await reply(2)).result.content[0].text;
    assert.match(result, /driver saw apps/);
    assert.match(result, /env:.*HOME/);
    assert.doesNotMatch(result, /SECRET_KEY/, "no key reaches the driver");
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "apps", arguments: { launch: "1Password" } } });
    assert.equal((await reply(3)).result.content[0].text, "Agent OS won't let a helper control 1Password.");
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "recording", arguments: {} } });
    assert.equal((await reply(4)).result.isError, true);
    assert.equal((await readFile(path.join(dir, "args"), "utf8")).trim(), "mcp --foreground");
  });
});

test("the program: a broken line gets an error and does not stop it; a launch of a free app reaches the driver and its answer is the real one", async () => {
  await withProgram(async ({ child, send, reply, lines }) => {
    child.stdin.write("this is not json\n");
    send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: { launch: "Calculator" } } });
    assert.equal((await reply(1)).result.content[0].text, "Selected Calculator (pid 86634). Observe it with computer({}).");
    assert.equal(lines.find((l) => l.id === null).error.code, -32700);
  });
});

test("the program: a dead driver ends in an error result and the gate ends, never a hang", async () => {
  await withProgram(async ({ send, reply, closed }) => {
    send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: { crash: true } } });
    assert.match((await reply(1)).result.content[0].text, /screen program has ended/);
    assert.equal(await Promise.race([closed, sleep(5000).then(() => "hung")]), 1);
  });
});

test("the program: when its input closes the gate and the driver it started end", async () => {
  await withProgram(async ({ child, send, reply, closed }) => {
    send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: {} } });
    await reply(1);
    child.stdin.end();
    assert.equal(await Promise.race([closed, sleep(5000).then(() => "hung")]), 0);
  });
});

// ---- A2: methods and ids ---------------------------------------------------------------------------------------------
test("A2: a tools/call without a usable id never reaches the driver; only the six methods pass", async () => {
  const t = makeGate();
  for (const bad of [undefined, null, {}, [], true]) {
    const message = { jsonrpc: "2.0", method: "tools/call", params: { name: "apps", arguments: {} } };
    if (bad !== undefined) message.id = bad;
    t.gate.fromClient(JSON.stringify(message));
  }
  await sleep(20);
  assert.equal(t.toDriver.length, 0);
  assert.ok(t.toClient.every((m) => m.error?.code === -32600));
  for (const method of ["initialize", "notifications/initialized", "notifications/cancelled", "ping", "tools/list"]) {
    t.gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: method, method }));
  }
  assert.equal(t.toDriver.length, 5);
  for (const method of ["resources/read", "tools/call/extra", "completion/complete", "logging/setLevel"]) {
    t.gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 7, method }));
    t.gate.fromClient(JSON.stringify({ jsonrpc: "2.0", method }));
  }
  assert.equal(t.toDriver.length, 5, "nothing else passes");
  assert.equal(t.toClient.filter((m) => m.error?.code === -32601).length, 4, "only the ones with an id are answered");
  // a text id works
  t.call("abc", "apps", {});
  await sleep(20);
  assert.equal(t.toDriver.at(-1).id, "abc");
});

// ---- A3: one call at a time ------------------------------------------------------------------------------------------
test("A3: the next call is judged only after the driver answered the one before, so computer is judged against the app that is really selected", async () => {
  const t = makeGate({ answers: [true], windows: [] });
  // Calculator is selected and answered; then select System Settings and, at once, a computer call with a click
  t.call(1, "apps", { select: 100 });
  await sleep(20);
  t.driverReplies(1, selectedAnswer("Safari", 100));
  t.call(2, "apps", { select: 102 }); // System Settings: asks
  t.call(3, "computer", { actions: [{ click: { name: "Wi-Fi" } }] });
  await sleep(120);
  assert.equal(t.toDriver.filter((m) => m.id === 3).length, 0, "the click is not sent while the select is not answered");
  assert.equal(t.toDriver.at(-1).id, 2);
  t.driverReplies(2, selectedAnswer("System Settings", 102));
  await sleep(120);
  // the click was judged against System Settings now: it asked (a Yes for the settings call is not there: the answers ran out = No)
  assert.ok(t.asked.some((q) => q.group === "settings" && /click "Wi-Fi"/.test(q.text)), "judged as System Settings");
  assert.match(errorText(t.toClient.find((m) => m.id === 3)), /did not allow/);
});

test("A3: a call id that is still open is refused", async () => {
  const t = makeGate();
  t.call(1, "apps", {});
  await sleep(10);
  t.call(1, "apps", {});
  await sleep(10);
  assert.match(errorText(t.toClient.at(-1)), /still open/);
  assert.equal(t.toDriver.length, 1);
  t.driverReplies(1);
  await sleep(10);
  t.call(1, "apps", {});
  await sleep(10);
  assert.equal(t.toDriver.length, 2, "free again once answered");
});

test("A3: a call waiting behind a dead driver ends with an error and does not hang", async () => {
  const t = makeGate();
  t.call(1, "apps", {});
  t.call(2, "apps", {});
  await sleep(20);
  t.gate.driverGone();
  await sleep(30);
  assert.ok(t.toClient.some((m) => m.id === 1 && errorText(m)));
  assert.ok(t.toClient.some((m) => m.id === 2 && errorText(m)));
});

// ---- A5: the window check is the last thing before the click ---------------------------------------------------------------
test("A5: the windows are read after the question was answered, not before", async () => {
  let reads = 0;
  const events = [];
  const toDriver = [];
  const gate = createGate({
    toClient: () => {},
    toDriver: (m) => { toDriver.push(m); events.push("sent"); },
    judge: createAppJudge({ psComm: async (pid) => COMM[pid] || "", platform: "darwin", remember: false }),
    ask: () => { events.push("asked"); return { answer: new Promise((resolve) => setTimeout(() => { events.push("answered"); resolve(true); }, 30)), cancel() {} }; },
    listWindows: async () => { reads += 1; events.push("windows"); return []; },
    listProcesses: async () => [],
    platform: "darwin"
  });
  gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: { select: 104 } } }));
  await sleep(80);
  gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id: 1, result: selectedAnswer("Claude", 104) }));
  gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "computer", arguments: { actions: [{ click: { name: "x" } }] } } }));
  await sleep(80);
  assert.deepEqual(events.slice(0, 2), ["asked", "answered"]);
  assert.deepEqual(events.slice(-2), ["windows", "sent"], "windows are the last look before the call is sent");
  assert.equal(reads, 1);
});

// ---- 8: the longest texts are checked quickly -------------------------------------------------------------------------
for (const [label, text] of [["48 KB of plain text", "x".repeat(48 * 1024)], ["`cd a && ` six thousand times", `${"cd a && ".repeat(6000)}ls`]]) {
  test(`8: a computer call that types ${label} is judged and put in words in under half a second`, async () => {
    const t = makeGate({ windows: [{ pid: 100, x: 0, y: 0, width: 100, height: 100 }] });
    t.call(1, "apps", { select: 100 });
    await sleep(20);
    t.driverReplies(1, selectedAnswer("Safari", 100));
    const before = performance.now();
    t.call(2, "computer", { actions: [{ type: { text } }] });
    for (let i = 0; i < 100 && !t.toDriver.some((m) => m.id === 2); i += 1) await sleep(5);
    assert.ok(t.toDriver.some((m) => m.id === 2), "the call went through");
    assert.ok(performance.now() - before < 500, `took ${(performance.now() - before).toFixed(0)} ms`);
  });
}
