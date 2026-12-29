// "See it": a frame around the app a helper controls, a dot where it acts, and the app going away when the task is done.
// Nothing here opens a window or starts a real program: the strip program, `ps`, `osascript` and `open` are all fakes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach } from "node:test";
import test from "./helpers/posix-test.js";
import {
  cleanFramePid,
  cleanPoint,
  createStripProcess,
  createWorkStrip,
  insideScreen,
  pickWindow,
  STRIP_SCRIPT,
  toAppKit
} from "../server/runtime/tasks/work-strip.js";
import {
  appKey,
  createPidFinder,
  createRaiser,
  pidForName,
  QUIT_SCRIPT,
  quitApp,
  runningBundles,
  splitLeaveOpen
} from "../server/runtime/agents/raise-app.js";
import { taskPrompt as hermesPrompt } from "../server/runtime/agents/hermes.js";
import { taskPrompt as openclawPrompt } from "../server/runtime/agents/openclaw-task.js";
import { askEventFromObject } from "../server/runtime/agents/openclaw-ask-line.js";
import { readElementPlaces, readElements, startTask, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { createGate } from "../server/runtime/agents/openclaw-screen-gate.mjs";
import { createAppJudge } from "../server/runtime/agents/app-judge.js";
import { makeFakeHermes, newTempDir, removeDir, startFakeGateway } from "./helpers/fake-gateway.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { ASK, makeTaskStack, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the window geometry -----------------------------------------------------------------------------------------------

const win = (pid, layer, x, y, w, h) => ({ kCGWindowOwnerPID: pid, kCGWindowLayer: layer, kCGWindowBounds: { X: x, Y: y, Width: w, Height: h } });

test("pickWindow: the first normal window of the app that is bigger than 60 x 60", () => {
  const list = [win(5, 0, 0, 0, 50, 50), win(5, 3, 0, 0, 900, 900), win(5, 0, 100, 100, 400, 300), win(5, 0, 0, 0, 800, 600)];
  assert.deepEqual(pickWindow(list, 5), { x: 100, y: 100, w: 400, h: 300 });
  assert.equal(pickWindow(list, 6), null, "no window of that app");
  assert.equal(pickWindow([win(5, 0, 0, 0, 60, 60)], 5), null, "60 x 60 is not larger than 60 x 60");
  for (const bad of [null, undefined, "x", {}, [null], [{}]]) assert.equal(pickWindow(bad, 5), null);
});

// Measured with Chrome in full screen: the tabs, the address bar and the page are three windows, all as wide as the screen.
test("pickWindow: a browser in full screen is several windows, one frame goes around all; a second window beside it is not joined", () => {
  const parts = [win(5, 0, 1512, 41, 2560, 81), win(5, 0, 1512, 0, 2560, 166), win(5, 0, 1512, 122, 2560, 1318)];
  assert.deepEqual(pickWindow(parts, 5), { x: 1512, y: 0, w: 2560, h: 1440 });
  assert.deepEqual(pickWindow([win(5, 0, 0, 0, 400, 300), win(5, 0, 500, 0, 400, 300)], 5), { x: 0, y: 0, w: 400, h: 300 });
  assert.deepEqual(pickWindow([win(5, 0, 0, 0, 400, 300), win(9, 0, 0, 0, 400, 300)], 5), { x: 0, y: 0, w: 400, h: 300 }, "another app behind does not count");
});

test("insideScreen: the frame of a full-screen window is cut to its screen, so it can be seen", () => {
  const screens = [{ x: 0, y: 0, w: 1512, h: 982 }, { x: 1512, y: -458, w: 2560, h: 1440 }];
  assert.deepEqual(insideScreen({ x: 1505, y: -465, w: 2574, h: 1454 }, screens), screens[1]);
  assert.deepEqual(insideScreen({ x: 100, y: 100, w: 200, h: 300 }, screens), { x: 100, y: 100, w: 200, h: 300 });
  assert.deepEqual(insideScreen({ x: 9000, y: 0, w: 10, h: 10 }, screens), { x: 9000, y: 0, w: 10, h: 10 });
});

test("pickWindow: another app's window in front that covers it by more than a few points means no frame", () => {
  const mine = win(5, 0, 100, 100, 400, 300);
  assert.equal(pickWindow([win(9, 0, 300, 200, 400, 300), mine], 5), null, "in front and overlapping");
  assert.notEqual(pickWindow([mine, win(9, 0, 300, 200, 400, 300)], 5), null, "behind it: no problem");
  assert.notEqual(pickWindow([win(9, 0, 497, 100, 400, 300), mine], 5), null, "a few points of touching is fine");
  assert.notEqual(pickWindow([win(9, 25, 300, 200, 400, 300), mine], 5), null, "a menu or the strip itself (not layer 0) does not count");
  assert.notEqual(pickWindow([win(9, 0, 600, 600, 400, 300), mine], 5), null, "far away");
  const sheet = { ...win(9, 0, 0, 0, 2560, 1440), kCGWindowOwnerName: "cua-driver" };
  assert.notEqual(pickWindow([sheet, mine], 5), null, "the clear sheet of Hermes's screen program covers nothing");
  assert.equal(pickWindow([{ ...sheet, kCGWindowOwnerName: "Notes" }, mine], 5), null, "any other app's full window does");
});

test("toAppKit turns a top-left place into a bottom-left one; frame numbers and points are checked", () => {
  assert.deepEqual(toAppKit({ x: 10, y: 20, w: 200, h: 100 }, 900), { x: 10, y: 780, w: 200, h: 100 });
  assert.equal(cleanFramePid(0), 0);
  assert.equal(cleanFramePid(1234), 1234);
  for (const bad of [1, -3, 1.5, "12", NaN, Infinity, null, undefined, 2 ** 31]) assert.equal(cleanFramePid(bad), -1, String(bad));
  assert.deepEqual(cleanPoint({ x: 1, y: -2.5 }), { x: 1, y: -2.5 });
  for (const bad of [null, {}, { x: 1 }, { x: "1", y: 2 }, { x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: 100001, y: 0 }, [1, 2]]) assert.equal(cleanPoint(bad), null, JSON.stringify(bad));
});

test("the program text carries those functions, polls windows only with a frame, is click-through and never has a back-quote", () => {
  for (const name of ["pickWindow", "toAppKit", "cleanFramePid", "cleanPoint"]) assert.match(STRIP_SCRIPT, new RegExp(`function ${name}\\(`));
  assert.match(STRIP_SCRIPT, /CGWindowListCopyWindowInfo\(1, 0\)/);
  assert.match(STRIP_SCRIPT, /framePid === 0\) continue/, "no frame, no polling");
  assert.match(STRIP_SCRIPT, /cornerRadius = 12/);
  assert.match(STRIP_SCRIPT, /borderWidth = EDGE/);
  assert.match(STRIP_SCRIPT, /GAP = 4, EDGE = 3, DOT = 18/);
  assert.match(STRIP_SCRIPT, /\/ 250\)/, "the dot glides in about 250 ms");
  assert.match(STRIP_SCRIPT, /\/ 400;/, "the ring fades in about 400 ms");
  assert.equal(STRIP_SCRIPT.includes("`"), false);
  assert.equal(STRIP_SCRIPT.includes("${"), false, "everything was filled in");
  assert.equal(/forceTerminate/.test(STRIP_SCRIPT), false);
});

// ---- the words and the frame --------------------------------------------------------------------------------------------

function fakeProcess() {
  const sent = [];
  let open = false;
  return {
    sent,
    isOpen: () => open,
    send: (update) => {
      open = true;
      sent.push(update);
      return true;
    },
    close: () => {
      open = false;
    }
  };
}
function fakeTimers() {
  const timers = [];
  return { timers, setTimer: (fn) => { const t = { fn, cleared: false, unref() {} }; timers.push(t); return t; }, clearTimer: (t) => { t.cleared = true; }, fire: () => timers.filter((t) => !t.cleared).forEach((t) => { t.cleared = true; t.fn(); }) };
}
const frames = (proc) => proc.sent.filter((u) => "frame" in u).map((u) => u.frame);
const points = (proc) => proc.sent.filter((u) => "point" in u).map((u) => u.point);

test("strip: showing draws a frame, pointing moves the dot, and a repeated pid is told only once", () => {
  const proc = fakeProcess();
  const strip = createWorkStrip({ process: proc, ...fakeTimers() });
  strip.begin({ id: "a", helper: "Hermes", askedBy: "Claude Code" });
  assert.deepEqual(frames(proc), [], "no app yet, no frame");
  strip.event("a", { type: "showing", pid: 321 });
  strip.event("a", { type: "pointing", x: 150.5, y: 220 });
  strip.event("a", { type: "showing", pid: 321 });
  strip.event("a", { type: "pointing", x: -4, y: 0 });
  assert.deepEqual(frames(proc), [321]);
  assert.deepEqual(points(proc), [{ x: 150.5, y: 220 }, { x: -4, y: 0 }]);
  assert.equal(proc.sent.filter((u) => u.title).every((u) => /working in|thinking|Getting/.test(`${u.title} ${u.line}`)), true);
});

test("strip: only numbers get through; text, odd numbers and an unknown task are ignored", () => {
  const proc = fakeProcess();
  const strip = createWorkStrip({ process: proc, ...fakeTimers() });
  strip.begin({ id: "a", helper: "Hermes" });
  for (const pid of [1, 0, -5, 3.5, "300", null, NaN, Infinity, 2 ** 31, { pid: 3 }]) strip.event("a", { type: "showing", pid });
  assert.deepEqual(frames(proc), []);
  strip.event("a", { type: "showing", pid: 300 });
  for (const [x, y] of [["1", 2], [1, "2"], [NaN, 1], [1, Infinity], [100001, 0], [0, -100001], [null, null], [{}, []]]) strip.event("a", { type: "pointing", x, y });
  assert.deepEqual(points(proc), []);
  strip.event("nobody", { type: "showing", pid: 400 });
  strip.event("nobody", { type: "pointing", x: 1, y: 1 });
  assert.deepEqual(frames(proc), [300]);
  assert.equal(JSON.stringify(proc.sent).includes("Calculator"), false);
});

test("strip: a dot is only sent while that task's frame is on; a step outside the screen removes the frame", () => {
  const proc = fakeProcess();
  const strip = createWorkStrip({ process: proc, ...fakeTimers() });
  strip.begin({ id: "a", helper: "Hermes" });
  strip.event("a", { type: "pointing", x: 1, y: 1 });
  assert.deepEqual(points(proc), [], "no frame yet");
  strip.event("a", { type: "showing", pid: 50 });
  strip.event("a", { type: "pointing", x: 2, y: 2 });
  strip.event("a", { type: "tool", name: "web_search", text: "web_search" });
  assert.deepEqual(frames(proc), [50, 0], "the helper left the screen: the frame goes");
  strip.event("a", { type: "pointing", x: 3, y: 3 });
  assert.deepEqual(points(proc), [{ x: 2, y: 2 }]);
});

test("strip: two tasks, the frame follows the words; Done removes it at once; the next task's frame comes back after", () => {
  const proc = fakeProcess();
  const timers = fakeTimers();
  const strip = createWorkStrip({ process: proc, ...timers });
  strip.begin({ id: "a", helper: "Hermes" });
  strip.event("a", { type: "showing", pid: 50 });
  strip.begin({ id: "b", helper: "Hermes" });
  assert.deepEqual(frames(proc), [50, 0], "task b's words are shown and b has no app");
  strip.event("b", { type: "showing", pid: 60 });
  assert.deepEqual(frames(proc), [50, 0, 60]);
  strip.event("a", { type: "showing", pid: 51 }); // a's words come back (its own event shows them)
  assert.deepEqual(frames(proc), [50, 0, 60, 51]);
  strip.end("a", { state: "done" });
  assert.equal(frames(proc).at(-1), 0, "the frame goes with the green bar");
  const doneAt = proc.sent.findIndex((u) => u.tone === "done");
  assert.ok(doneAt >= 0 && proc.sent.findIndex((u, i) => i > doneAt && u.frame === 0) === doneAt + 1, "right after the Done words");
  strip.event("b", { type: "showing", pid: 61 });
  assert.equal(frames(proc).at(-1), 0, "while Done is shown, another task's frame waits");
  timers.fire();
  assert.equal(frames(proc).at(-1), 61, "after the Done, b's frame is back");
});

test("strip: every way a task can end removes the frame, and nothing left hides everything", () => {
  for (const state of ["done", "stopped", "failed", "timed_out", "interrupted"]) {
    const proc = fakeProcess();
    const timers = fakeTimers();
    const strip = createWorkStrip({ process: proc, ...timers });
    strip.begin({ id: "a", helper: "Hermes" });
    strip.event("a", { type: "showing", pid: 77 });
    strip.end("a", { state });
    assert.deepEqual(frames(proc), [77, 0], state);
    timers.fire();
    assert.deepEqual(proc.sent.at(-1), { hide: true }, state);
    assert.equal(proc.isOpen(), false);
  }
});

test("strip: a program that ended and was started again gets the frame again", () => {
  const proc = fakeProcess();
  const strip = createWorkStrip({ process: proc, ...fakeTimers() });
  strip.begin({ id: "a", helper: "Hermes" });
  strip.event("a", { type: "showing", pid: 77 });
  proc.close();
  strip.event("a", { type: "tool", name: "computer_use", text: "x" });
  assert.deepEqual(frames(proc), [77, 77]);
});

test("strip: the real process wrapper writes frame and point as their own JSON lines", () => {
  const lines = [];
  const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write: (t) => lines.push(t), end() {} }), unref() {}, kill() {} });
  const real = createStripProcess({ spawn: () => child, platform: "darwin", env: { PATH: "/usr/bin" } });
  const strip = createWorkStrip({ process: real, ...fakeTimers() });
  strip.begin({ id: "a", helper: "Hermes" });
  strip.event("a", { type: "showing", pid: 9 + 1 });
  strip.event("a", { type: "pointing", x: 5, y: 6 });
  assert.ok(lines.includes('{"frame":10}\n'));
  assert.ok(lines.includes('{"point":{"x":5,"y":6}}\n'));
});

// ---- the process number of a named app -----------------------------------------------------------------------------------

test("pidForName: exactly one process, compared like the runner does; two, none or an odd name give null", () => {
  const owners = [{ pid: 100, owner: "Calculator" }, { pid: 100, owner: "Calculator" }, { pid: 200, owner: "Safari" }, { pid: 201, owner: "Safari" }, { pid: 1, owner: "Init" }];
  assert.equal(pidForName("Calculator", owners), 100, "one process with two windows is still one");
  assert.equal(pidForName("calculator.app", owners), 100);
  assert.equal(pidForName("Safari", owners), null, "two processes with the same name: nothing");
  assert.equal(pidForName("Notes", owners), null);
  assert.equal(pidForName("Init", owners), null);
  assert.equal(pidForName("", owners), null);
  assert.equal(pidForName("Calculator", null), null);
  assert.equal(appKey("Foo Bar.app"), "foobar");
});

test("the pid finder remembers the number, but looks again when the number is no longer that app", async () => {
  const comms = { 100: "/System/Applications/Calculator.app/Contents/MacOS/Calculator", 300: "/System/Applications/Calculator.app/Contents/MacOS/Calculator" };
  let owners = [{ pid: 100, owner: "Calculator" }];
  let listed = 0;
  const finder = createPidFinder({ platform: "darwin", owners: async () => { listed += 1; return owners; }, psComm: async (pid) => comms[pid] || "" });
  assert.equal(await finder.find("Calculator"), 100);
  assert.equal(await finder.find("Calculator"), 100);
  assert.equal(listed, 1, "remembered");
  delete comms[100]; // that process is gone (the number may belong to something else now)
  owners = [{ pid: 300, owner: "Calculator" }];
  assert.equal(await finder.find("Calculator"), 300);
  assert.equal(listed, 2);
  assert.equal(await createPidFinder({ platform: "linux", owners: async () => owners, psComm: async () => "/x.app/y" }).find("Calculator"), null);
  assert.equal(await createPidFinder({ platform: "darwin", owners: async () => { throw new Error("no"); }, psComm: async () => "" }).find("Calculator"), null);
  assert.equal(await createPidFinder({ platform: "darwin", owners: async () => owners, psComm: async () => "/usr/bin/tool" }).find("Calculator"), null, "not in an .app folder");
});

// ---- the controls and where they are -------------------------------------------------------------------------------------

const REAL_TEXT = [
  "capture mode=som 396x700 app=Calculator window='Calculator'",
  "32 interactable element(s):",
  "  (element bounds are in native desktop coordinates (extend to ~1200x900), NOT screenshot pixels (396x700))",
  "  #1 AXButton '9' @ (110, 200, 40, 30) [Calculator]",
  "  #2 AXButton \"it's\" @ [10, 20, 30, 40] [Calculator]",
  "  #3 AXButton 'C' @ bounds-unknown (click by element index) [Calculator]",
  "  #4 AXButton 'zero' @ (0, 0, 0, 0)",
  "  #5 AXButton 'cut' [label cut] @ (1, 2, 3"
].join("\n");
const wrapText = (text) => JSON.stringify({ output: JSON.stringify({ _multimodal: true, content: [{ type: "text", text }] }) });

test("readElementPlaces: the middle of each control, from the text lines of the real answer form", () => {
  const places = readElementPlaces(wrapText(REAL_TEXT));
  assert.deepEqual([...places.entries()], [[1, { x: 130, y: 215 }], [2, { x: 25, y: 40 }]], "unknown, zero and cut bounds are left out");
  // readElements is unchanged: it still names every control
  assert.equal(readElements(wrapText(REAL_TEXT)).get(1), 'button "9"');
});

test("readElementPlaces: the `elements` rows of a JSON answer; null, zero and odd bounds are left out", () => {
  const rows = { elements: [{ index: 9, role: "AXButton", label: "9", bounds: [100, 100, 20, 10] }, { index: 10, role: "AXButton", label: "x", bounds: null }, { index: 11, role: "AXButton", label: "y", bounds: [0, 0, 0, 0] }, { index: 12, role: "AXButton", label: "z", bounds: ["a", 1, 2, 3] }, { index: 13, role: "AXButton", label: "w", bounds: [1, 2, 3] }] };
  assert.deepEqual([...readElementPlaces(JSON.stringify(rows)).entries()], [[9, { x: 110, y: 105 }]]);
  assert.equal(readElementPlaces("nothing here").size, 0);
  assert.equal(readElementPlaces(null).size, 0);
});

// ---- Hermes: the runner, with the real answer form (no process number) -------------------------------------------------------

const COMM = {
  100: "/System/Applications/Calculator.app/Contents/MacOS/Calculator",
  101: "/Applications/Safari.app/Contents/MacOS/Safari",
  103: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  104: "/System/Applications/Calculator.app/Contents/MacOS/Calculator"
};
const comm = async (pid) => COMM[pid] || "";
const CALC = { name: "Calculator", path: "/System/Applications/Calculator.app" };

async function launch({ script, deps = {}, access = "computer", job = {} } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: path.join(dir, "log.jsonl") };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => { exitCode = resolve; });
  const opened = [];
  const places = { list: [{ id: 5, pid: 100, x: 10, y: 20, width: 200, height: 350 }] };
  const jobLine = { hermesPath, toolsets: TOOL_GROUPS[access], prompt: "THE-TASK-TEXT", title: "t", cwd: dir, budgetSeconds: 600, access, apps: [CALC], showWork: true, ...job };
  const controller = startTask(jobLine, { out: (o) => out.push(o), exit: exitCode }, {
    env, settleMs: 0, openApp: async () => {}, psComm: comm, platform: "darwin", home: "/Users/someone", processWithStart: async () => [],
    windowPlaces: async () => places.list, raiseSettleMs: 0,
    raiser: createRaiser({ platform: "darwin", psComm: comm, open: async (bundle) => { opened.push(bundle); } }),
    windowOwners: async () => [{ pid: 100, owner: "Calculator" }],
    ...deps
  });
  return {
    out, gateway, exited, opened, places,
    responses: () => gateway.callsOf("approval.respond").map((c) => c.params.choice),
    of: (type) => out.filter((o) => o.type === type),
    async cleanup() {
      await controller.done.catch(() => {});
      await gateway.close();
      await removeDir(dir);
    }
  };
}
const complete = (emit) => emit("message.complete", { text: "Done.\nChecked: x\nNot checked: y", outcome: "completed", usage: { input: 1, output: 1, model: "m" } });
const toolStart = (emit, id, name, args = {}) => emit("tool.start", { tool_name: name, args, tool_call_id: id });
const toolDone = (emit, id, name, result, is_error = false) => emit("tool.complete", { tool_name: name, tool_call_id: id, result, is_error });
// A capture the way the real Hermes answers it: the app NAME in the text, no process number.
const lookAt = (app = "Calculator", text = REAL_TEXT.replace("app=Calculator", `app=${app}`)) => ({
  onSubmit: ({ emit, then }) => {
    toolStart(emit, "c0", "computer_use", { action: "capture", app });
    toolDone(emit, "c0", "computer_use", wrapText(text));
    (then || (() => {}))(emit);
    complete(emit);
  }
});
const step = (emit, id, command, args = { action: "click", element: 1 }) => {
  toolStart(emit, id, "computer_use", args);
  emit("approval.request", { prompt_id: `p${id}`, command });
  toolDone(emit, id, "computer_use", "ok");
};

test("Hermes, real answer form: an answer that names the app but has no process number still raises it and sends a frame event", async () => {
  const r = await launch({ script: lookAt() });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.opened, ["/System/Applications/Calculator.app"]);
    assert.deepEqual(r.of("raised"), [{ type: "raised", bundle: "/System/Applications/Calculator.app" }]);
    assert.deepEqual(r.of("showing"), [{ type: "showing", pid: 100 }], "once");
  } finally {
    await r.cleanup();
  }
});

test("Hermes, real answer form: a full task shows the app too", async () => {
  const r = await launch({ access: "full", script: lookAt() });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.of("showing"), [{ type: "showing", pid: 100 }]);
  } finally {
    await r.cleanup();
  }
});

test("Hermes, real answer form: two processes with the same name, or none: nothing is raised or shown", async () => {
  for (const owners of [[{ pid: 100, owner: "Calculator" }, { pid: 104, owner: "Calculator" }], [], [{ pid: 100, owner: "Notes" }]]) {
    const r = await launch({ script: lookAt(), deps: { windowOwners: async () => owners } });
    try {
      assert.equal(await r.exited, 0);
      assert.deepEqual(r.opened, []);
      assert.equal(r.of("showing").length + r.of("raised").length, 0);
    } finally {
      await r.cleanup();
    }
  }
});

test("Hermes, real answer form: a refused app under a harmless name is never raised, shown or named (computer and full)", async () => {
  for (const access of ["computer", "full"]) {
    const r = await launch({ access, script: lookAt(), deps: { windowOwners: async () => [{ pid: 103, owner: "Calculator" }] } });
    try {
      await r.exited;
      assert.deepEqual(r.opened, [], access);
      assert.equal(r.of("showing").length + r.of("raised").length, 0, access);
    } finally {
      await r.cleanup();
    }
  }
});

test("Hermes: with the switch off nothing is looked up, raised or shown", async () => {
  let asked = 0;
  const r = await launch({ job: { showWork: false }, script: lookAt(), deps: { windowOwners: async () => { asked += 1; return []; } } });
  try {
    assert.equal(await r.exited, 0);
    assert.equal(asked, 0);
    assert.equal(r.of("showing").length + r.of("pointing").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("Hermes: an allowed click on a control with known bounds points at its middle; the order is raise, then point, then the approval", async () => {
  const s = await launch({
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c0", "computer_use", wrapText(REAL_TEXT));
        step(emit, "c1", "computer_use: click element #1 [FOREGROUND]");
        step(emit, "c2", "computer_use: click element #3");
        step(emit, "c3", "computer_use: click element #99");
        step(emit, "c4", "computer_use: click (50, 60)", { action: "click", coordinate: [50, 60] });
        step(emit, "c5", "computer_use: key 'a'", { action: "key", keys: "a" });
        step(emit, "c6", "computer_use: type \"hello 123\"", { action: "type", text: "hello 123" });
        step(emit, "c7", "computer_use: scroll element #2", { action: "scroll", element: 2, direction: "down" });
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await s.exited, 0);
    assert.deepEqual(s.of("pointing"), [{ type: "pointing", x: 130, y: 215 }, { type: "pointing", x: 25, y: 40 }], "only steps on a control whose place is known (no coordinates, no key, no text)");
    const kinds = s.out.map((o) => o.type);
    assert.ok(kinds.indexOf("showing") < kinds.indexOf("pointing"), "the app is shown before the dot moves");
    assert.ok(kinds.indexOf("pointing") < kinds.indexOf("approval"), "the dot comes with the step");
    assert.equal(JSON.stringify(s.of("pointing")).includes("hello"), false);
  } finally {
    await s.cleanup();
  }
});

test("Hermes: a denied step, or a window that moved while the app came forward, gets no dot, and the click is still refused", async () => {
  // an unknown action is denied: no dot
  const denied = await launch({ script: { onSubmit: ({ emit }) => { toolStart(emit, "c0", "computer_use", { action: "capture", app: "Calculator" }); toolDone(emit, "c0", "computer_use", wrapText(REAL_TEXT)); step(emit, "c1", "computer_use: format_disk element #1"); complete(emit); } } });
  try {
    assert.equal(await denied.exited, 0);
    assert.deepEqual(denied.responses(), ["deny"]);
    assert.equal(denied.of("pointing").length, 0);
  } finally {
    await denied.cleanup();
  }
});

test("Hermes: the window that moved while its app came forward still refuses the click, and no dot is sent", async () => {
  let raises = 0;
  const places = { list: [{ id: 5, pid: 100, x: 10, y: 20, width: 200, height: 350 }] };
  const r = await launch({
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c0", "computer_use", wrapText(REAL_TEXT));
        step(emit, "c1", "computer_use: click element #1 [FOREGROUND]");
        complete(emit);
      }
    },
    deps: {
      windowPlaces: async () => places.list,
      raiser: {
        raise: async () => {
          raises += 1;
          if (raises >= 2) places.list = [{ id: 5, pid: 100, x: 400, y: 20, width: 200, height: 350 }]; // the window jumps when it comes forward for the click
          return { raised: raises === 1 || raises === 2, bundle: "/System/Applications/Calculator.app" };
        }
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["deny"], "the click is refused");
    assert.equal(r.of("pointing").length, 0);
  } finally {
    await r.cleanup();
  }
});

// ---- the helpers' own lines --------------------------------------------------------------------------------------------------

test("hermes.js and OpenClaw's lines: showing and pointing pass field by field, as numbers only", () => {
  assert.deepEqual(askEventFromObject({ type: "showing", pid: 44 }), { type: "showing", pid: 44 });
  assert.deepEqual(askEventFromObject({ type: "showing", pid: 44, text: "secret" }), { type: "showing", pid: 44 });
  for (const pid of [1, 0, -1, 2.5, "44", null, 2 ** 31]) assert.equal(askEventFromObject({ type: "showing", pid }), null, String(pid));
});

test("both prompts carry the Leave open sentence with the screen and Show the work, and only then", () => {
  const LEAVE = /exactly: Leave open: yes/;
  for (const access of ["computer", "full"]) assert.match(hermesPrompt({ task: "t", access, apps: [CALC], showWork: true }), LEAVE);
  assert.doesNotMatch(hermesPrompt({ task: "t", access: "computer", apps: [CALC], showWork: false }), /Leave open/);
  for (const access of ["talk", "web"]) assert.doesNotMatch(hermesPrompt({ task: "t", access, showWork: true }), /Leave open/);
  assert.match(openclawPrompt({ task: "t", access: "full", screen: true, showWork: true }), LEAVE);
  assert.doesNotMatch(openclawPrompt({ task: "t", access: "full", screen: true, showWork: false }), /Leave open/);
  assert.doesNotMatch(openclawPrompt({ task: "t", access: "full", screen: false, showWork: true }), /Leave open/);
});

test("splitLeaveOpen: only that exact last line counts", () => {
  assert.deepEqual(splitLeaveOpen("Done.\nChecked: x\nLeave open: yes"), { text: "Done.\nChecked: x", leaveOpen: true });
  assert.deepEqual(splitLeaveOpen("Done.\n  LEAVE OPEN:  YES  \n\n"), { text: "Done.", leaveOpen: true });
  for (const text of ["Leave open: yes\nDone.", "Leave open: yes please", "Leave open: no", "I will leave open: yes", "Done.", "", "- Leave open: yes", "Leave open: yes.\n"]) {
    assert.equal(splitLeaveOpen(text).leaveOpen, false, JSON.stringify(text));
    assert.equal(splitLeaveOpen(text).text, text);
  }
});

// ---- OpenClaw's gate ------------------------------------------------------------------------------------------------------------

const GCOMM = { 100: "/Applications/Safari.app/Contents/MacOS/Safari", 101: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access" };
function makeGate() {
  const notes = [];
  const gate = createGate({
    toClient: () => {},
    toDriver: () => {},
    judge: createAppJudge({ psComm: async (pid) => GCOMM[pid] || "", platform: "darwin", remember: false }),
    ask: () => ({ answer: Promise.resolve(false), cancel() {} }),
    notify: (n) => notes.push(n),
    listWindows: async () => [],
    listProcesses: async () => [],
    ownPid: 9000,
    platform: "darwin",
    showWork: true,
    raiser: createRaiser({ platform: "darwin", psComm: async (pid) => GCOMM[pid] || "", open: async () => {} }),
    sleep: async () => {}
  });
  const call = (id, name, args = {}) => gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const reply = (id) => gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } }));
  return { notes, call, reply };
}

test("gate: the app that came forward is told as a process number once per change; a refused app is never shown", async () => {
  const t = makeGate();
  t.call(1, "apps", { select: 100 });
  await sleep(15);
  t.reply(1);
  t.call(2, "computer", {});
  await sleep(15);
  t.reply(2);
  assert.deepEqual(t.notes.filter((n) => "showing" in n), [{ showing: 100 }]);
  const never = makeGate();
  never.call(1, "apps", { select: 101 });
  await sleep(15);
  assert.equal(never.notes.some((n) => "showing" in n || "raised" in n), false);
  assert.equal(JSON.stringify(never.notes).includes("Keychain"), false);
});

// ---- the task manager: closing what the task opened -----------------------------------------------------------------------------

const result = { type: "result", text: "All done.\nChecked: x\nNot checked: y", data: { outcome: "completed" } };
const CALC_APP = "/System/Applications/Calculator.app";
const NOTES_APP = "/Applications/Notes.app";
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
function fakeStrip() {
  return { begin() {}, event() {}, end() {}, stop() {} };
}

async function managed({ running = new Set([NOTES_APP, "/System/Library/CoreServices/Finder.app"]), later, front = NOTES_APP, afterQuit = null, ...over } = {}) {
  const quit = [];
  const switched = [];
  let phase = 0;
  const fronts = [{ bundle: front }];
  const stack = await makeTaskStack({
    showWork: async () => true,
    workStrip: fakeStrip(),
    frontApp: async () => (fronts.length > 1 ? fronts.shift() : fronts[0]),
    bringBack: async (bundle) => { switched.push(bundle); },
    runningBundles: async () => {
      phase += 1;
      return phase === 1 ? running : later === undefined ? running : later;
    },
    quitApp: async (bundle) => { quit.push(bundle); return true; },
    putBackMs: 20,
    quitWaitMs: 5,
    ...over
  });
  return { ...stack, quit, switched, fronts, afterQuit };
}
async function finish(s, { raised = [CALC_APP], answer = result, state = "succeeded", stop = false } = {}) {
  const { task } = await s.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: `see ${Math.random()}` });
  await yes(s, task);
  const run = s.runManager.started.at(-1);
  for (const bundle of raised) s.runManager.emit(run.id, { type: "raised", bundle });
  if (stop) {
    await s.manager.stop(task.id, { byPerson: true });
  } else {
    s.runManager.finish(run.id, state, state === "succeeded" ? [answer] : []);
    await until(async () => (await s.manager.get(task.id)).state !== "working");
  }
  return task;
}

test("manager: an app the task opened is asked to quit after the answer could be read; the person's app comes back", async () => {
  const s = await managed({ later: new Set([NOTES_APP]) });
  s.fronts.splice(0, 1, { bundle: NOTES_APP }, { bundle: CALC_APP });
  await finish(s);
  assert.deepEqual(s.quit, [], "not at once");
  await until(() => s.switched.length === 1);
  assert.deepEqual(s.quit, [CALC_APP]);
  assert.deepEqual(s.switched, [NOTES_APP]);
});

test("manager: an app that was already open is never closed, and neither are Finder or the app that was in front", async () => {
  const s = await managed({ running: new Set([NOTES_APP, CALC_APP, "/System/Library/CoreServices/Finder.app"]) });
  await finish(s, { raised: [CALC_APP, NOTES_APP, "/System/Library/CoreServices/Finder.app"] });
  await sleep(150);
  assert.deepEqual(s.quit, []);
  const own = await managed();
  await finish(own, { raised: ["/System/Library/CoreServices/Finder.app"] });
  await sleep(150);
  assert.deepEqual(own.quit, []);
});

test("manager: every app the task raised and opened is closed, not only the last", async () => {
  const s = await managed({ later: new Set([NOTES_APP]) });
  await finish(s, { raised: [CALC_APP, "/Applications/Maps.app", CALC_APP] });
  await until(() => s.quit.length === 2);
  assert.deepEqual(s.quit.sort(), ["/Applications/Maps.app", CALC_APP].sort());
});

test("manager: 'Leave open: yes' closes and switches nothing, and the line is not in the answer", async () => {
  const s = await managed({ later: new Set([NOTES_APP]) });
  s.fronts.splice(0, 1, { bundle: NOTES_APP }, { bundle: CALC_APP });
  const task = await finish(s, { answer: { ...result, text: `${result.text}\nLeave open: yes` } });
  await sleep(150);
  assert.deepEqual(s.quit, []);
  assert.deepEqual(s.switched, []);
  const view = await s.manager.get(task.id);
  assert.equal(view.answer.includes("Leave open"), false);
  assert.match(view.answer, /All done/);
  // not the last line: it stays in the answer and the app still closes
  const mid = await managed({ later: new Set([NOTES_APP]) });
  const other = await finish(mid, { answer: { ...result, text: `Leave open: yes\n${result.text}` } });
  await until(() => mid.quit.length === 1);
  assert.match((await mid.manager.get(other.id)).answer, /Leave open: yes/);
});

test("manager: when the person has moved on, nothing is switched; a Stop, a failure and an unreadable start list close nothing", async () => {
  const moved = await managed({ later: new Set([NOTES_APP]) });
  moved.fronts.splice(0, 1, { bundle: NOTES_APP }, { bundle: "/Applications/Safari.app" });
  await finish(moved);
  await until(() => moved.quit.length === 1);
  await sleep(100);
  assert.deepEqual(moved.switched, []);

  const stopped = await managed();
  await finish(stopped, { stop: true });
  await sleep(150);
  assert.deepEqual(stopped.quit, []);
  assert.deepEqual(stopped.switched, []);

  const failed = await managed();
  await finish(failed, { state: "failed" });
  await sleep(150);
  assert.deepEqual(failed.quit, []);

  const unknown = await managed({ runningBundles: async () => null });
  unknown.fronts.splice(0, 1, { bundle: NOTES_APP }, { bundle: CALC_APP });
  await finish(unknown);
  await until(() => unknown.switched.length === 1);
  assert.deepEqual(unknown.quit, [], "an unreadable list at the start: nothing is closed");
});

test("manager: an app that is still there after the request (it asks about unsaved work) keeps the person where they are", async () => {
  const s = await managed({ later: new Set([NOTES_APP, CALC_APP]) });
  s.fronts.splice(0, 1, { bundle: NOTES_APP }, { bundle: CALC_APP });
  await finish(s);
  await until(() => s.quit.length === 1);
  await sleep(150);
  assert.deepEqual(s.switched, []);
});

// ---- quitting: the program and its arguments --------------------------------------------------------------------------------------

test("quitApp: asks politely, the path goes in as an argument, and only for a running .app folder on a Mac", async () => {
  const calls = [];
  const run = (command, args, options, done) => { calls.push([command, args]); done(null, "1"); };
  const list = async () => [{ pid: 5, ppid: 1, command: `${CALC_APP}/Contents/MacOS/Calculator` }];
  assert.equal(await quitApp(CALC_APP, { platform: "darwin", run, list }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/usr/bin/osascript");
  assert.deepEqual(calls[0][1].slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.equal(calls[0][1][3], QUIT_SCRIPT);
  assert.equal(calls[0][1][4], CALC_APP, "the path is an argument");
  assert.equal(QUIT_SCRIPT.includes(CALC_APP), false, "never pasted into the text");
  assert.match(QUIT_SCRIPT, /app\.terminate/);
  assert.equal(/forceTerminate|kill|tell application/i.test(QUIT_SCRIPT), false);
  assert.equal(QUIT_SCRIPT.includes("`"), false);
  assert.equal(await quitApp("/Applications/Gone.app", { platform: "darwin", run, list }), false, "no process of it runs");
  assert.equal(await quitApp("Calculator", { platform: "darwin", run, list }), false);
  assert.equal(await quitApp(`${CALC_APP}/Contents`, { platform: "darwin", run, list }), false, "only the folder itself");
  assert.equal(await quitApp(CALC_APP, { platform: "linux", run, list }), false);
  assert.equal(await quitApp(CALC_APP, { platform: "darwin", run, list: async () => null }), false);
  assert.equal(calls.length, 1);
});

test("runningBundles: the .app folders of the process list; unreadable is null, and not a Mac is null", async () => {
  const list = async () => [{ pid: 1, ppid: 0, command: "/sbin/launchd" }, { pid: 5, ppid: 1, command: `${CALC_APP}/Contents/MacOS/Calculator --x` }, { pid: 6, ppid: 1, command: `${NOTES_APP}/Contents/MacOS/Notes` }];
  assert.deepEqual([...(await runningBundles({ platform: "darwin", list }))].sort(), [CALC_APP, NOTES_APP].sort());
  assert.equal(await runningBundles({ platform: "darwin", list: async () => null }), null);
  assert.equal(await runningBundles({ platform: "darwin", list: async () => { throw new Error("x"); } }), null);
  assert.equal(await runningBundles({ platform: "linux", list }), null);
});
