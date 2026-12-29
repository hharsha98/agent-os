// Review round: S (approval.settled), T(1)(2) (a screen step open / the list unreadable at a dangerous question), V (the System Settings question comes
// from the call's own arguments), W (unasked steps with an unsure target, failed answers), X (places noted again after a Yes). Fake gateway only.
import assert from "node:assert/strict";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { readFocused, startTask, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { makeFakeHermes, newTempDir, removeDir, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";

const SAFARI_PID = 300;
const SETTINGS_PID = 301;
const COMM = {
  [SAFARI_PID]: "/Applications/Safari.app/Contents/MacOS/Safari",
  [SETTINGS_PID]: "/System/Applications/System Settings.app/Contents/MacOS/System Settings"
};
const psComm = async (pid) => COMM[pid] || "";

async function launch({ script = {}, deps = {}, access = "full", askSteps } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: path.join(dir, "log.jsonl") };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => { exitCode = resolve; });
  const job = { hermesPath, toolsets: TOOL_GROUPS[access], prompt: "THE-TASK-TEXT", title: "t", cwd: dir, budgetSeconds: 600, access, apps: [], ...(askSteps === undefined ? {} : { askSteps }) };
  const controller = startTask(job, { out: (o) => out.push(o), exit: exitCode }, {
    env, settleMs: 0, openApp: async () => {}, psComm, platform: "darwin", home: "/Users/someone", processWithStart: async () => [],
    windowPlaces: async () => [{ id: 7, pid: SAFARI_PID, x: 10, y: 20, width: 200, height: 350 }],
    ...deps
  });
  return {
    out, gateway, controller, exited,
    asks: () => out.filter((o) => o.type === "ask"),
    asked: () => out.filter((o) => o.type === "asked"),
    responses: () => gateway.callsOf("approval.respond").map((c) => c.params.choice),
    // answers the next question that has not been answered yet
    async answer(allow, which = 0) {
      await waitFor(() => r_asks().length > which);
      function r_asks() { return out.filter((o) => o.type === "ask"); }
      const id = r_asks()[which].id;
      return controller.answer({ type: "answer", id, allow });
    },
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
const seen = (app, pid, extra = {}) => JSON.stringify({ target: { pid, window_id: 7, app, title: "t" }, windows: [], ...extra });
const SETTINGS_ELEMENTS = [{ index: 1, role: "AXCheckBox", label: "Screen Recording" }, { index: 2, role: "AXButton", label: "Allow" }];
const capSettings = (emit) => {
  toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
  toolDone(emit, "c0", "computer_use", seen("System Settings", SETTINGS_PID, { elements: SETTINGS_ELEMENTS }));
};

test("S: approval.settled ends the open question like approval.resolved (answered elsewhere / withdrawn)", async () => {
  let emitNow;
  const r = await launch({ script: { onSubmit: ({ emit }) => { emitNow = emit; toolStart(emit, "c1", "terminal", { command: "rm -rf x" }); emit("approval.request", { prompt_id: "p1", command: "rm -rf x" }); } } });
  try {
    await waitFor(() => r.asks().length === 1);
    emitNow("approval.settled", { prompt_id: "p1" });
    await waitFor(() => r.asked().length === 1);
    assert.deepEqual([r.asked()[0].allowed, r.asked()[0].by], [false, "too_late"]);
  } finally {
    emitNow?.("message.complete", { text: "Done.", outcome: "completed", usage: { input: 1, output: 1, model: "m" } });
    await r.cleanup();
  }
});

test("S: an approval.settled of ANOTHER prompt does not end the question", async () => {
  let emitNow;
  const r = await launch({ script: { onSubmit: ({ emit }) => { emitNow = emit; toolStart(emit, "c1", "terminal", { command: "rm -rf x" }); emit("approval.request", { prompt_id: "p1", command: "rm -rf x" }); } } });
  try {
    await waitFor(() => r.asks().length === 1);
    emitNow("approval.settled", { prompt_id: "other" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(r.asked().length, 0);
    await r.answer(false);
  } finally {
    emitNow?.("message.complete", { text: "Done.", outcome: "completed", usage: { input: 1, output: 1, model: "m" } });
    await r.cleanup();
  }
});

test("T1: a screen action of Hermes that is still open when a dangerous question comes = No, nobody is asked", async () => {
  const r = await launch({
    script: { onSubmit: ({ emit }) => {
      toolStart(emit, "c0", "computer_use", { action: "click", element: 1 });
      toolStart(emit, "c1", "terminal", { command: "rm -rf x" });
      emit("approval.request", { prompt_id: "p1", command: "rm -rf x" });
      toolDone(emit, "c1", "terminal", "ok");
      toolDone(emit, "c0", "computer_use", "ok");
      complete(emit);
    } }
  });
  try {
    await r.exited;
    assert.deepEqual(r.asks(), []);
    assert.equal(r.responses()[0], "deny");
  } finally {
    await r.cleanup();
  }
});

test("T2: Hermes's list of running commands can't be read, even after one more try = No (no_look), nobody is asked; one failure is retried", async () => {
  const bad = await launch({ script: { processListFails: 5, onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "rm -rf x" }); emit("approval.request", { prompt_id: "p1", command: "rm -rf x" }); complete(emit); } } });
  try {
    await bad.exited;
    assert.deepEqual(bad.asks(), []);
    assert.deepEqual(bad.asked().map((a) => [a.allowed, a.by]), [[false, "no_look"]]);
  } finally {
    await bad.cleanup();
  }
  const once = await launch({ script: { processListFails: 1, onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "rm -rf x" }); emit("approval.request", { prompt_id: "p1", command: "rm -rf x" }); complete(emit); } } });
  try {
    await once.answer(true);
    await once.exited;
    assert.equal(once.asks().length, 1);
  } finally {
    await once.cleanup();
  }
});

const settingsStep = (args, command) => ({
  onSubmit: ({ emit }) => {
    capSettings(emit);
    toolStart(emit, "c1", "computer_use", args);
    emit("approval.request", { prompt_id: "p1", command });
    toolDone(emit, "c1", "computer_use", "ok");
    complete(emit);
  }
});

test("V: the System Settings question is built from the call's arguments: element name, the WHOLE text, keys, coordinates", async () => {
  const long = `${"a".repeat(100)}END`;
  const typed = await launch({ script: settingsStep({ action: "type", text: long }, "computer_use: type 'aaaa'...") });
  try {
    await typed.answer(true, 0);
    await typed.answer(true, 1);
    await typed.exited;
    assert.ok(typed.asks()[1].text.includes(long), "the whole text, not Hermes's short command");
    assert.ok(!typed.asks()[1].text.includes("aaaa'..."));
  } finally {
    await typed.cleanup();
  }
  const clicked = await launch({ script: settingsStep({ action: "click", element: 1 }, "computer_use: click element #1") });
  try {
    await clicked.answer(true, 0);
    await clicked.answer(false, 1);
    await clicked.exited;
    assert.match(clicked.asks()[1].text, /checkbox "Screen Recording"/);
  } finally {
    await clicked.cleanup();
  }
  const keyed = await launch({ script: settingsStep({ action: "key", keys: "cmd+q" }, "computer_use: key 'x'") });
  try {
    await keyed.answer(true, 0);
    await keyed.answer(false, 1);
    await keyed.exited;
    assert.ok(keyed.asks()[1].text.includes("cmd+q"));
  } finally {
    await keyed.cleanup();
  }
  const point = await launch({ script: settingsStep({ action: "click", coordinate: [120, 340] }, "computer_use: click at (1, 1)") });
  try {
    await point.answer(true, 0);
    await point.answer(false, 1);
    await point.exited;
    assert.ok(/120/.test(point.asks()[1].text) && /340/.test(point.asks()[1].text));
  } finally {
    await point.cleanup();
  }
});

test("V: run_steps shows every step; hidden characters are marked", async () => {
  const r = await launch({ script: settingsStep({ action: "run_steps", steps: [{ action: "click", element: 2 }, { action: "type", text: "hi\u202eevil" }, { action: "key", keys: "return" }] }, "computer_use: run_steps") });
  try {
    await r.answer(true, 0);
    await r.answer(false, 1);
    await r.exited;
    const text = r.asks()[1].text;
    assert.match(text, /button "Allow"/);
    assert.ok(text.includes("hi⟨U+202E⟩evil") && text.includes("return"), text);
    assert.ok(!text.includes("\u202e"));
  } finally {
    await r.cleanup();
  }
});

test("V: arguments missing, unreadable or not matching the command = No, nobody is asked", async () => {
  const cases = [
    [{ action: "click" }, "computer_use: click element #1"], // nothing to say where
    [{ action: "type", text: "x" }, "computer_use: click element #1"], // another action than the command
    [{ action: "run_steps" }, "computer_use: run_steps"], // no steps
    [{ action: "run_steps", steps: "no" }, "computer_use: run_steps"],
    [{ action: "teleport" }, "computer_use: click element #1"]
  ];
  for (const [args, command] of cases) {
    const r = await launch({ script: settingsStep(args, command) });
    try {
      await r.answer(true, 0); // may it use System Settings
      await r.exited;
      assert.equal(r.asks().length, 1, `only the question about the app: ${JSON.stringify(args)}`);
      assert.equal(r.responses().at(-1), "deny", JSON.stringify(args));
    } finally {
      await r.cleanup();
    }
  }
  const tooLong = await launch({ script: settingsStep({ action: "type", text: "z".repeat(2100) }, "computer_use: type 'z'...") });
  try {
    await tooLong.answer(true, 0);
    await tooLong.exited;
    assert.equal(tooLong.responses().at(-1), "deny");
    assert.deepEqual(tooLong.asked().map((a) => a.by).filter((by) => by === "too_long"), ["too_long"]);
  } finally {
    await tooLong.cleanup();
  }
});

test("W: after focus_app the last target is not trusted: an unasked click with an unknown target ends the task; an ordinary flow still works", async () => {
  const unsure = await launch({
    script: { onSubmit: ({ emit }) => {
      toolStart(emit, "c0", "computer_use", { action: "capture", app: "Safari" });
      toolDone(emit, "c0", "computer_use", seen("Safari", SAFARI_PID));
      toolStart(emit, "c1", "computer_use", { action: "focus_app", app: "System Settings" });
      toolDone(emit, "c1", "computer_use", JSON.stringify({ ok: true }));
      toolStart(emit, "c2", "computer_use", { action: "click", element: 4 });
      toolDone(emit, "c2", "computer_use", "ok");
      complete(emit);
    } }
  });
  try {
    assert.notEqual(await unsure.exited, 0);
    assert.ok(unsure.out.some((o) => o.type === "error" && /without asking first/.test(o.message)), JSON.stringify(unsure.out));
  } finally {
    await unsure.cleanup();
  }
  const fine = await launch({
    script: { onSubmit: ({ emit }) => {
      toolStart(emit, "c0", "computer_use", { action: "capture", app: "Safari" });
      toolDone(emit, "c0", "computer_use", seen("Safari", SAFARI_PID));
      toolStart(emit, "c1", "computer_use", { action: "click", element: 4 });
      toolDone(emit, "c1", "computer_use", "ok");
      toolStart(emit, "c2", "computer_use", { action: "click", element: 5 });
      toolDone(emit, "c2", "computer_use", "ok");
      complete(emit);
    } }
  });
  try {
    assert.equal(await fine.exited, 0, JSON.stringify(fine.out));
  } finally {
    await fine.cleanup();
  }
});

test("W: an acting step whose answer is marked failed is judged like one that worked; one refused before acting is left out", async () => {
  const failedStep = (message) => ({
    onSubmit: ({ emit }) => {
      capSettings(emit);
      toolStart(emit, "c1", "computer_use", { action: "click", element: 1 });
      toolDone(emit, "c1", "computer_use", message, true);
      complete(emit);
    }
  });
  const bad = await launch({ script: failedStep(JSON.stringify({ error: "element is gone", action: "click" })) });
  try {
    assert.notEqual(await bad.exited, 0);
    assert.ok(bad.out.some((o) => o.type === "error" && /without asking first/.test(o.message)));
  } finally {
    await bad.cleanup();
  }
  // EE: words on the screen, or later in the error, are not a refusal (a button named "Blocked Contacts")
  for (const answer of [{ error: "click failed: timed out", elements: [{ index: 9, label: "Blocked Contacts" }] }, { error: "click on 'BLOCKED: x' timed out" }]) {
    const named = await launch({ script: failedStep(JSON.stringify(answer)) });
    try {
      assert.notEqual(await named.exited, 0);
      assert.ok(named.out.some((o) => o.type === "error" && /without asking first/.test(o.message)));
    } finally {
      await named.cleanup();
    }
  }
  const blocked = await launch({ script: failedStep(JSON.stringify({ error: "BLOCKED: User denied this potentially dangerous action (matched x)", action: "click" })) });
  try {
    assert.equal(await blocked.exited, 0, JSON.stringify(blocked.out));
  } finally {
    await blocked.cleanup();
  }
  const refused = await launch({ script: failedStep(JSON.stringify({ error: "denied by user", action: "click" })) });
  try {
    assert.equal(await refused.exited, 0, JSON.stringify(refused.out));
  } finally {
    await refused.cleanup();
  }
});

test("X: after a Yes for System Settings the window places are noted again; a window that moves AFTER is still refused", async () => {
  let x = 10;
  const places = async () => [{ id: 7, pid: SETTINGS_PID, x, y: 20, width: 200, height: 350 }];
  const ok = await launch({ deps: { windowPlaces: places }, script: settingsStep({ action: "click", element: 1 }, "computer_use: click element #1") });
  try {
    await ok.answer(true, 0);
    await ok.answer(true, 1);
    await ok.exited;
    assert.equal(ok.responses().at(-1), "once", "the window did not move: the click is allowed");
  } finally {
    await ok.cleanup();
  }
  // the window moves while the person thinks about the click
  const moving = await launch({ deps: { windowPlaces: places }, script: settingsStep({ action: "click", element: 1 }, "computer_use: click element #1") });
  try {
    await moving.answer(true, 0);
    await waitFor(() => moving.asks().length === 2);
    x = 400;
    await moving.answer(true, 1);
    await moving.exited;
    assert.equal(moving.responses().at(-1), "deny", "moved after the question");
  } finally {
    await moving.cleanup();
  }
});

// ---- FF: after a switch to another app the step is judged for THAT app -----------------------------------------------------------
const focusAnswer = (app, pid) => JSON.stringify({ ok: true, action: "focus_app", message: `Targeted ${app} (pid ${pid}, window 9) without raising window.`, verdict: "ok" });
// A look at Safari, a switch to `app` with `answer`, then `input`. The person says Yes to the first question and No to every later one.
async function afterSwitch({ app = "System Settings", answer, failed = false, input = { action: "key", keys: "return" }, command = "computer_use: key 'return'", inside = false, askSteps }) {
  const r = await launch({ ...(askSteps === undefined ? {} : { askSteps }), script: { onSubmit: ({ emit }) => {
    toolStart(emit, "c0", "computer_use", { action: "capture", app: "Safari" });
    toolDone(emit, "c0", "computer_use", seen("Safari", SAFARI_PID, { elements: [{ index: 4, role: "AXButton", label: "Harmless" }] }));
    toolStart(emit, "c1", "computer_use", inside ? { action: "program" } : { action: "focus_app", app });
    emit("approval.request", { prompt_id: "p1", command: `computer_use: focus '${app}'` });
    if (!inside) {
      toolDone(emit, "c1", "computer_use", answer, failed);
      toolStart(emit, "c2", "computer_use", input);
    }
    emit("approval.request", { prompt_id: "p2", command });
    toolDone(emit, inside ? "c1" : "c2", "computer_use", JSON.stringify({ error: "BLOCKED: User denied this" }), true);
    complete(emit);
  } } });
  try {
    let answered = 0;
    let done = false;
    r.exited.then(() => { done = true; });
    while (!done) {
      if (r.asks().length > answered) r.controller.answer({ type: "answer", id: r.asks()[answered].id, allow: answered++ === 0 });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { asks: r.asks().map((o) => o.text), responses: r.responses() };
  } finally {
    await r.cleanup();
  }
}

test("FF: a key press after a switch to System Settings gets its own question", async () => {
  const { asks, responses } = await afterSwitch({ answer: focusAnswer("System Settings", SETTINGS_PID) });
  assert.equal(asks.length, 2);
  assert.match(asks[1], /change something in System Settings: key "return"/);
  assert.deepEqual(responses, ["once", "deny"]);
});

test("FF: the controls of the window before do not name a control of the new one", async () => {
  const { asks, responses } = await afterSwitch({ answer: focusAnswer("System Settings", SETTINGS_PID), input: { action: "set_value", element: 4, value: "on" }, command: "computer_use: set_value" });
  assert.ok(asks.every((text) => !/Harmless/.test(text)), JSON.stringify(asks));
  assert.deepEqual(responses, ["once", "deny"]);
});

test("FF: with the questions off the input is judged for the new app too (allowed there, never for an unknown one)", async () => {
  assert.deepEqual((await afterSwitch({ askSteps: false, answer: focusAnswer("System Settings", SETTINGS_PID) })).responses, ["once", "once"]);
  assert.deepEqual((await afterSwitch({ askSteps: false, answer: JSON.stringify({ ok: true, action: "focus_app" }) })).responses, ["once", "deny"]);
});

test("FF: a switch whose answer names no window leaves the app unknown: every input is refused until the next look", async () => {
  for (const [what, extra] of [
    ["raised, no window named", { answer: JSON.stringify({ ok: true, action: "focus_app", meta: { target_selected: true } }) }],
    ["failed", { answer: JSON.stringify({ ok: false, action: "focus_app", message: "No on-screen window found for app 'x'." }), failed: true }],
    ["not marked as failed, but it did", { answer: JSON.stringify({ ok: false, action: "focus_app", message: `Targeted Safari (pid ${SAFARI_PID}, window 7) without raising window.` }) }],
    ["plain words", { answer: `Targeted Safari (pid ${SAFARI_PID}, window 7) without raising window.` }],
    ["inside a program", { inside: true }]
  ]) {
    const { responses } = await afterSwitch(extra);
    assert.deepEqual(responses, ["once", "deny"], what);
  }
});

test("FF: readFocused takes the last pid of the whole sentence, whatever the app calls itself", () => {
  assert.deepEqual(readFocused(focusAnswer("Notes", 12)), { pid: 12, windowId: 9, app: "Notes" });
  const sly = "Notes (pid 12, window 9) without raising window.\nX";
  assert.deepEqual(readFocused(focusAnswer(sly, 34)), { pid: 34, windowId: 9, app: sly });
  assert.equal(readFocused(JSON.stringify({ ok: true, action: "click", message: "Targeted Notes (pid 12, window 9) without raising window." })), null);
  assert.equal(readFocused(focusAnswer("Notes", 12).slice(0, 60)), null);
});

test("GG: an answer that names another process without its app makes the app unknown; the same process changes nothing", async () => {
  for (const [pid, expected] of [[SETTINGS_PID, "deny"], [SAFARI_PID, "once"]]) {
    const r = await launch({ script: { onSubmit: ({ emit }) => {
      toolStart(emit, "c0", "computer_use", { action: "capture", app: "Safari" });
      toolDone(emit, "c0", "computer_use", seen("Safari", SAFARI_PID));
      toolStart(emit, "c1", "computer_use", { action: "wait" });
      toolDone(emit, "c1", "computer_use", JSON.stringify({ ok: true, action: "program", target: { pid, window_id: 9 } }));
      toolStart(emit, "c2", "computer_use", { action: "key", keys: "return" });
      emit("approval.request", { prompt_id: "p1", command: "computer_use: key 'return'" });
      toolDone(emit, "c2", "computer_use", JSON.stringify({ error: "BLOCKED: User denied this" }), true);
      complete(emit);
    } } });
    try {
      await r.exited;
      assert.deepEqual(r.responses(), [expected], String(pid));
    } finally {
      await r.cleanup();
    }
  }
});
