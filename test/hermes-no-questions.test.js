// "Don't ask me during a full task" (job.askSteps === false), Hermes's side: every step that would be a question to the person is allowed
// at once and written down; the refused ones (never apps, a terminal with an AI) stay refused. Fake gateway and fake `hermes` only.
import assert from "node:assert/strict";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { startTask, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { makeFakeHermes, newTempDir, removeDir, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";

const SAFARI_PID = 300;
const SETTINGS_PID = 301;
const CLAUDE_PID = 303;
const TERMINAL_PID = 310;
const COMM = {
  [SAFARI_PID]: "/Applications/Safari.app/Contents/MacOS/Safari",
  [SETTINGS_PID]: "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
  [CLAUDE_PID]: "/Applications/Claude.app/Contents/MacOS/Claude",
  [TERMINAL_PID]: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"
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
    lines: () => out.filter((o) => o.data?.withoutAsking === true).map((o) => o.text),
    responses: () => gateway.callsOf("approval.respond").map((c) => c.params.choice),
    async answer(allow, which = 0) {
      await waitFor(() => out.filter((o) => o.type === "ask").length > which);
      return controller.answer({ type: "answer", id: out.filter((o) => o.type === "ask")[which].id, allow });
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
const seen = (app, pid) => JSON.stringify({ target: { pid, window_id: 7, app, title: "t" }, windows: [] });
const dangerous = (command = "rm -rf build") => ({
  onSubmit: ({ emit }) => {
    toolStart(emit, "c1", "terminal", { command });
    emit("approval.request", { prompt_id: "p1", command });
    toolDone(emit, "c1", "terminal", "ok");
    complete(emit);
  }
});
const PREFIX = "Did this without asking (your setting): ";

test("a dangerous command with the questions off: allowed at once, one line written down, no ask line", async () => {
  const r = await launch({ script: dangerous(), askSteps: false });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.asks(), []);
    assert.deepEqual(r.asked(), []);
    assert.deepEqual(r.responses(), ["once"]);
    assert.deepEqual(r.lines(), [`${PREFIX}rm -rf build`]);
    assert.equal(r.out.find((o) => o.type === "approval").allowed, true);
  } finally {
    await r.cleanup();
  }
});

test("the default (no field), askSteps true, a non-boolean: the person is asked as before", async () => {
  for (const askSteps of [undefined, true, "false", 0, null]) {
    const r = await launch({ script: dangerous(), askSteps });
    try {
      assert.equal(await r.answer(true), true, String(askSteps));
      assert.equal(await r.exited, 0);
      assert.equal(r.asks().length, 1);
      assert.deepEqual(r.lines(), []);
    } finally {
      await r.cleanup();
    }
  }
});

test("the switch means nothing outside a full task: a computer task still refuses a dangerous command, and writes no line", async () => {
  const r = await launch({ script: dangerous(), access: "computer", askSteps: false });
  try {
    await r.exited;
    assert.deepEqual(r.asks(), []);
    assert.deepEqual(r.responses(), ["deny"]);
    assert.deepEqual(r.lines(), []);
    assert.equal(r.out.some((o) => o.data?.withoutAskingMore), false);
  } finally {
    await r.cleanup();
  }
});

test("the limits of questions do not apply: more than 10 dangerous commands in a row are all allowed; at most 200 lines, then one 'more' line", async () => {
  const script = {
    onSubmit: ({ emit }) => {
      for (let n = 1; n <= 205; n += 1) {
        toolStart(emit, `c${n}`, "terminal", { command: `rm -rf build${n}` });
        emit("approval.request", { prompt_id: `p${n}`, command: `rm -rf build${n}` });
        toolDone(emit, `c${n}`, "terminal", "ok");
      }
      complete(emit);
    }
  };
  const r = await launch({ script, askSteps: false });
  try {
    assert.equal(await r.exited, 0);
    assert.equal(r.responses().length, 205);
    assert.ok(r.responses().every((choice) => choice === "once"));
    assert.equal(r.asks().length + r.asked().length, 0);
    assert.equal(r.lines().length, 200);
    assert.equal(r.lines()[0], `${PREFIX}rm -rf build1`);
    assert.equal(r.lines()[199], `${PREFIX}rm -rf build200`);
    assert.deepEqual(r.out.filter((o) => o.data?.withoutAskingMore).map((o) => o.text), ["More steps like this are not listed."]);
  } finally {
    await r.cleanup();
  }
});

test("a very long command is allowed and its line is 300 characters at most (one line, no line breaks); a command over 4000 characters is not 'too long' any more", async () => {
  const r = await launch({ script: dangerous(`echo a\n${"x".repeat(5000)}`), askSteps: false });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["once"]);
    const [line] = r.lines();
    assert.ok(line.length <= 300);
    assert.ok(line.startsWith(`${PREFIX}echo a xxx`));
    assert.equal(/[\r\n]/.test(line), false);
  } finally {
    await r.cleanup();
  }
});

test("an app that needs a Yes (Claude): not asked, allowed, written down once; a refused app (Keychain Access) is still refused and a look at it still stops the task", async () => {
  const r = await launch({
    askSteps: false,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Claude" });
        toolDone(emit, "c1", "computer_use", seen("Claude", CLAUDE_PID));
        toolStart(emit, "c2", "computer_use", { action: "click" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #9 [FOREGROUND]" });
        toolDone(emit, "c2", "computer_use", "ok");
        toolStart(emit, "c3", "computer_use", { action: "type" });
        emit("approval.request", { prompt_id: "p2", command: "computer_use: type 'hello'" });
        toolDone(emit, "c3", "computer_use", "ok");
        toolStart(emit, "c4", "computer_use", { action: "focus_app" });
        emit("approval.request", { prompt_id: "p3", command: "computer_use: focus 'Keychain Access' (raise)" });
        toolDone(emit, "c4", "computer_use", "refused", true);
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0, "the net did not stop a step that was allowed this way");
    assert.deepEqual(r.asks(), []);
    assert.deepEqual(r.responses(), ["once", "once", "deny"]);
    assert.deepEqual(r.lines(), [`${PREFIX}The helper wants to use the app Claude on the screen.`]);
  } finally {
    await r.cleanup();
  }
  const bad = await launch({ askSteps: false, script: { onSubmit: ({ emit }) => toolStart(emit, "c1", "computer_use", { action: "capture", app: "Keychain Access" }) } });
  try {
    assert.equal(await bad.exited, 1);
    assert.match(bad.out.find((o) => o.type === "error").message, /never lets a helper use Keychain Access/);
  } finally {
    await bad.cleanup();
  }
});

test("the net still stops an 'ask' app step that Hermes did not send through Agent OS, also with the questions off", async () => {
  const r = await launch({
    askSteps: false,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "System Settings" });
        toolDone(emit, "c1", "computer_use", seen("System Settings", SETTINGS_PID));
        toolStart(emit, "c2", "computer_use", { action: "click", element: 1 });
        toolDone(emit, "c2", "computer_use", "ok");
        complete(emit);
      }
    }
  });
  try {
    assert.notEqual(await r.exited, 0);
    assert.ok(r.out.some((o) => o.type === "error" && /without asking first/.test(o.message)));
  } finally {
    await r.cleanup();
  }
});

test("System Settings with the questions off: opening and every input are allowed and written down; no sentence promises a question", async () => {
  const r = await launch({
    askSteps: false,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ ...JSON.parse(seen("System Settings", SETTINGS_PID)), elements: [{ index: 1, role: "AXCheckBox", label: "Screen Recording" }] }));
        for (const n of [1, 2]) {
          toolStart(emit, `c${n}`, "computer_use", { action: "click", element: n });
          emit("approval.request", { prompt_id: `p${n}`, command: `computer_use: click element #${n}` });
          toolDone(emit, `c${n}`, "computer_use", "ok");
        }
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.asks(), []);
    assert.deepEqual(r.responses(), ["once", "once"]);
    const lines = r.lines();
    assert.equal(lines.length, 3);
    assert.equal(lines[0], `${PREFIX}The helper wants to open System Settings and look at it.`);
    assert.match(lines[1], /click element #1 \(checkbox "Screen Recording"\)/);
    assert.match(lines[2], /click element #2 \(name unknown\)/);
    for (const line of lines) assert.equal(/needs its own Yes|asks you|Yes\b/.test(line.replace(PREFIX, "")), false, line);
  } finally {
    await r.cleanup();
  }
});

test("a terminal with the questions off: allowed when nothing else runs in it; refused (and not written down) while an AI works in it or the look fails", async () => {
  const script = {
    onSubmit: ({ emit }) => {
      toolStart(emit, "c1", "computer_use", { action: "capture", app: "Terminal" });
      toolDone(emit, "c1", "computer_use", seen("Terminal", TERMINAL_PID));
      for (const n of [2, 3]) {
        toolStart(emit, `c${n}`, "computer_use", { action: "type" });
        emit("approval.request", { prompt_id: `p${n}`, command: "computer_use: type 'ls'" });
        toolDone(emit, `c${n}`, "computer_use", "ok");
      }
      complete(emit);
    }
  };
  const rows = [{ pid: 310, ppid: 1, command: "Terminal" }, { pid: 311, ppid: 310, command: "-zsh" }];
  const fine = await launch({ script, askSteps: false, deps: { processList: async () => rows } });
  try {
    assert.equal(await fine.exited, 0);
    assert.deepEqual(fine.asks(), []);
    assert.deepEqual(fine.responses(), ["once", "once"]);
    assert.deepEqual(fine.out.filter((o) => o.data?.terminalUsed).map((o) => o.data.terminalUsed), ["Terminal"]);
  } finally {
    await fine.cleanup();
  }
  for (const processList of [async () => [...rows, { pid: 312, ppid: 311, command: "codex" }], async () => [...rows, { pid: 312, ppid: 311, command: "claude" }], async () => null]) {
    const bad = await launch({ script, askSteps: false, deps: { processList } });
    try {
      assert.equal(await bad.exited, 0);
      assert.deepEqual(bad.responses(), ["deny", "deny"]);
      assert.match(bad.out.find((o) => o.type === "approval").why, /Claude Code or another AI works in Terminal|can't check what runs in Terminal/);
      assert.equal(bad.out.some((o) => o.data?.terminalUsed), false);
    } finally {
      await bad.cleanup();
    }
  }
});

test("a time limit and Stop still work with the questions off: Stop ends the task", async () => {
  const r = await launch({ askSteps: false, script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "sleep 100" }); } } });
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length > 0);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
  } finally {
    await r.cleanup();
  }
});

test("with the questions off, a command that still runs or a list that cannot be read does not make a dangerous command No (those belong to questions)", async () => {
  const running = await launch({ askSteps: false, script: { processes: [{ session_id: "p1", command: "sleep 99", status: "running" }], ...dangerous() } });
  try {
    assert.equal(await running.exited, 0);
    assert.deepEqual(running.responses(), ["once"]);
    assert.deepEqual(running.asked(), []);
    assert.equal(running.lines().length, 1);
  } finally {
    await running.cleanup();
  }
  const asking = await launch({ script: { processes: [{ session_id: "p1", command: "sleep 99", status: "running" }], ...dangerous() } });
  try {
    assert.equal(await asking.exited, 0);
    assert.deepEqual(asking.responses(), ["deny"], "with the questions on it is still No");
  } finally {
    await asking.cleanup();
  }
});

test("System Settings: a click is allowed and written down with the questions off; a window that moved is still refused, with no line", async () => {
  const script = {
    onSubmit: ({ emit }) => {
      toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
      toolDone(emit, "c0", "computer_use", seen("System Settings", SETTINGS_PID));
      toolStart(emit, "c1", "computer_use", { action: "focus_app" });
      emit("approval.request", { prompt_id: "p0", command: "computer_use: focus 'System Settings'" });
      toolDone(emit, "c1", "computer_use", JSON.stringify({ ok: true, action: "focus_app", message: `Targeted System Settings (pid ${SETTINGS_PID}, window 7) without raising window.` }));
      toolStart(emit, "c2", "computer_use", { action: "click", element: 99 });
      emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #1" });
      toolDone(emit, "c2", "computer_use", "ok");
      complete(emit);
    }
  };
  const places = (shiftFrom) => {
    let calls = 0;
    return async () => {
      calls += 1;
      return [{ id: 7, pid: SETTINGS_PID, x: 10 + (calls >= shiftFrom ? 50 : 0), y: 20, width: 200, height: 350 }];
    };
  };
  const fine = await launch({ askSteps: false, script, deps: { windowPlaces: places(Infinity) } });
  try {
    assert.equal(await fine.exited, 0);
    assert.deepEqual(fine.asks(), []);
    assert.deepEqual(fine.responses(), ["once", "once"]);
    assert.equal(fine.lines().filter((line) => /click/.test(line)).length, 1);
  } finally {
    await fine.cleanup();
  }
  // the window of System Settings is not where it was when it was last seen: a click is refused, and nothing is written down for it
  const shifted = await launch({ askSteps: false, script, deps: { windowPlaces: places(4) } }); // read at the look, at the Yes for the app and after the switch; then it moves
  try {
    assert.equal(await shifted.exited, 0);
    assert.deepEqual(shifted.responses(), ["once", "deny"]);
    assert.equal(shifted.lines().filter((line) => /click/.test(line)).length, 0);
  } finally {
    await shifted.cleanup();
  }
});

test("System Settings: a step whose arguments do not match Hermes's own command is No with questions on, but allowed (words from the command) with them off", async () => {
  const script = {
    onSubmit: ({ emit }) => {
      toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
      toolDone(emit, "c0", "computer_use", seen("System Settings", SETTINGS_PID));
      toolStart(emit, "c1", "computer_use", { action: "scroll" });
      emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #1" });
      toolDone(emit, "c1", "computer_use", "ok");
      complete(emit);
    }
  };
  const quiet = await launch({ askSteps: false, script });
  try {
    await quiet.exited;
    assert.deepEqual(quiet.responses(), ["once"]);
    assert.ok(quiet.lines().some((line) => /change something in System Settings: computer_use: click element #1/.test(line)), quiet.lines().join(" | "));
  } finally {
    await quiet.cleanup();
  }
  const asking = await launch({ script, deps: { askTimeoutMs: 40 } });
  try {
    await asking.exited;
    assert.deepEqual(asking.responses(), ["deny"]);
  } finally {
    await asking.cleanup();
  }
});

// ---- what the helper is told ------------------------------------------------------------------------------------------

import hermesAdapter, { taskPrompt as hermesPrompt } from "../server/runtime/agents/hermes.js";
import { taskPrompt as openclawPrompt } from "../server/runtime/agents/openclaw-task.js";

const ASKED_LINE = "A risky step may be asked and answered No. Then go on without it and say so in your answer.";

test("Hermes's plan: askSteps:false goes into the job for a full task only", async () => {
  const base = { taskId: "t", task: "x", apps: [], detected: { path: "/h" }, runDir: "/tmp" };
  const job = async (extra) => JSON.parse((await hermesAdapter.buildTaskRun({ ...base, ...extra })).stdin);
  assert.equal((await job({ access: "full", askSteps: false })).askSteps, false);
  for (const extra of [{ access: "full" }, { access: "full", askSteps: true }, { access: "full", askSteps: "false" }, { access: "computer", askSteps: false }, { access: "web", askSteps: false }, { access: "talk", askSteps: false }]) {
    assert.equal("askSteps" in (await job(extra)), false, JSON.stringify(extra));
  }
});

test("what the helper is told: with the questions off no line promises a question; the normal prompt is unchanged", () => {
  const normalHermes = hermesPrompt({ task: "T", access: "full", apps: [] });
  assert.ok(normalHermes.includes(ASKED_LINE));
  const quietHermes = hermesPrompt({ task: "T", access: "full", apps: [], askSteps: false });
  assert.equal(quietHermes.includes(ASKED_LINE), false);
  assert.match(quietHermes, /Nobody will be asked before a risky step/);
  assert.ok(quietHermes.includes("never answer a question that Agent OS asks"), "the rule about Agent OS's own questions stays");
  assert.equal(hermesPrompt({ task: "T", access: "computer", apps: [{ name: "Notes" }], askSteps: false }), hermesPrompt({ task: "T", access: "computer", apps: [{ name: "Notes" }] }));
  const normalOpenclaw = openclawPrompt({ task: "T", access: "full", screen: true });
  assert.ok(normalOpenclaw.includes(ASKED_LINE));
  const quietOpenclaw = openclawPrompt({ task: "T", access: "full", screen: true, askSteps: false });
  assert.equal(quietOpenclaw.includes(ASKED_LINE), false);
  assert.match(quietOpenclaw, /Nobody will be asked before a risky step/);
  // OpenClaw without the screen has no such questions: its text is the same
  assert.equal(openclawPrompt({ task: "T", access: "full", screen: false, askSteps: false }), openclawPrompt({ task: "T", access: "full", screen: false }));
});

// Safety review of 2026-12-28, FF: Hermes looks at Safari, switches to Terminal and types. Its input goes to Terminal, so Terminal is what is judged.
test("FF: typing into a terminal after a SWITCH to it is judged for that terminal, with the questions on and off", async () => {
  const script = {
    onSubmit: ({ emit }) => {
      toolStart(emit, "c1", "computer_use", { action: "capture", app: "Safari" });
      toolDone(emit, "c1", "computer_use", seen("Safari", SAFARI_PID));
      toolStart(emit, "c2", "computer_use", { action: "focus_app", app: "Terminal" });
      emit("approval.request", { prompt_id: "p2", command: "computer_use: focus 'Terminal'" });
      toolDone(emit, "c2", "computer_use", JSON.stringify({ ok: true, action: "focus_app", message: `Targeted Terminal (pid ${TERMINAL_PID}, window 5) without raising window.` }));
      toolStart(emit, "c3", "computer_use", { action: "type", text: "ls" });
      emit("approval.request", { prompt_id: "p3", command: "computer_use: type 'ls'" });
      toolDone(emit, "c3", "computer_use", JSON.stringify({ error: "BLOCKED: User denied this" }), true);
      complete(emit);
    }
  };
  const rows = [{ pid: TERMINAL_PID, ppid: 1, command: "Terminal" }, { pid: 311, ppid: TERMINAL_PID, command: "-zsh" }];
  for (const [askSteps, processes, expected] of [
    [true, [...rows, { pid: 312, ppid: 311, command: "claude" }], "deny"],
    [false, [...rows, { pid: 312, ppid: 311, command: "claude" }], "deny"],
    [true, rows, "once"],
    [false, rows, "once"]
  ]) {
    const r = await launch({ script, askSteps, deps: { processList: async () => processes } });
    try {
      let over = false;
      let answered = false;
      r.exited.then(() => { over = true; });
      while (!over) {
        // the person says Yes to Terminal itself; that Yes must not cover a terminal in which an AI works
        if (!answered && r.asks().length) answered = r.controller.answer({ type: "answer", id: r.asks()[0].id, allow: true });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(r.asks().length, askSteps ? 1 : 0);
      assert.deepEqual(r.responses(), ["once", expected], `questions ${askSteps ? "on" : "off"}, ${processes.length} programs`);
    } finally {
      await r.cleanup();
    }
  }
});
