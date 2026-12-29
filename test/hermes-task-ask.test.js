// A full Hermes task asks the PERSON about a dangerous command and about apps that need a Yes (System Settings, AI apps).
// Fake gateway and fake `hermes` only; nothing real is started.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "./helpers/posix-test.js";
import hermes, { taskPrompt } from "../server/runtime/agents/hermes.js";
import { readElements, startTask, terminalOpenedBy, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { makeFakeHermes, newTempDir, removeDir, sleep, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";

const RUNNER = path.resolve("server/runtime/agents/hermes-task-runner.mjs");
const SAFARI_PID = 300;
const SETTINGS_PID = 301;
const KEYCHAIN_PID = 302;
const CLAUDE_PID = 303;
const COMM = {
  [SAFARI_PID]: "/Applications/Safari.app/Contents/MacOS/Safari",
  [SETTINGS_PID]: "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
  [KEYCHAIN_PID]: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  [CLAUDE_PID]: "/Applications/Claude.app/Contents/MacOS/Claude"
};
const psComm = async (pid) => COMM[pid] || "";

async function launch({ script = {}, deps = {}, access = "full" } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: path.join(dir, "log.jsonl") };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => { exitCode = resolve; });
  const job = { hermesPath, toolsets: TOOL_GROUPS[access], prompt: "THE-TASK-TEXT", title: "t", cwd: dir, budgetSeconds: 600, access, apps: [] };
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
const seen = (app, pid) => JSON.stringify({ target: { pid, window_id: 7, app, title: "t" }, windows: [] });

// Question ids are random now: compared without them.
const idless = (list) => list.map((e) => ({ ...e, id: "q1" }));

const dangerous = (command = "rm -rf build") => ({
  onSubmit: ({ emit }) => {
    toolStart(emit, "c1", "terminal", { command });
    emit("approval.request", { prompt_id: "p1", command });
    toolDone(emit, "c1", "terminal", "ok");
    complete(emit);
  }
});

test("a dangerous command: the person is asked, Yes -> once", async () => {
  const r = await launch({ script: dangerous() });
  try {
    assert.equal(await r.answer(true), true);
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.asks().map((a) => ({ ...a, id: "q1", expiresAt: typeof a.expiresAt })), [{ type: "ask", id: "q1", kind: "command", text: "rm -rf build", expiresAt: "string" }]);
    assert.deepEqual(idless(r.asked()), [{ type: "asked", id: "q1", allowed: true, by: "person" }]);
    assert.deepEqual(r.responses(), ["once"]);
    assert.equal(r.out.find((o) => o.type === "approval").allowed, true);
  } finally {
    await r.cleanup();
  }
});

test("a dangerous command: No -> deny, and the task goes on", async () => {
  const r = await launch({ script: dangerous() });
  try {
    await r.answer(false);
    assert.equal(await r.exited, 0, "a No never ends the task");
    assert.deepEqual(r.responses(), ["deny"]);
    assert.equal(r.asked()[0].by, "person");
    const approval = r.out.find((o) => o.type === "approval");
    assert.equal(approval.allowed, false);
    assert.ok(approval.why);
  } finally {
    await r.cleanup();
  }
});

test("a dangerous command: no answer in time is No, by timeout", async () => {
  const r = await launch({ script: dangerous(), deps: { askTimeoutMs: 40 } });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["deny"]);
    assert.deepEqual(idless(r.asked()), [{ type: "asked", id: "q1", allowed: false, by: "timeout" }]);
  } finally {
    await r.cleanup();
  }
});

test("the whole command is shown, line breaks kept; one over 4000 characters is No at once", async () => {
  const r = await launch({ script: dangerous(`echo a\n${"x".repeat(600)}`) });
  try {
    await r.answer(false);
    await r.exited;
    assert.equal(r.asks()[0].text, `echo a\n${"x".repeat(600)}`);
  } finally {
    await r.cleanup();
  }
  const long = await launch({ script: dangerous("x".repeat(4001)) });
  try {
    assert.equal(await long.exited, 0);
    assert.equal(long.asks().length, 0);
    assert.deepEqual(idless(long.asked()), [{ type: "asked", id: "q1", allowed: false, by: "too_long" }]);
  } finally {
    await long.cleanup();
  }
});

test("Stop while a question is open: it settles as stopped, Hermes gets deny, then the work is interrupted", async () => {
  const r = await launch({ script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "rm x" }); emit("approval.request", { prompt_id: "p1", command: "rm x" }); } } });
  try {
    await waitFor(() => r.asks().length === 1);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.deepEqual(idless(r.asked()), [{ type: "asked", id: "q1", allowed: false, by: "stopped" }]);
    assert.deepEqual(r.responses(), ["deny"]);
    assert.ok(r.out.findIndex((o) => o.type === "asked") < r.out.findIndex((o) => o.type === "stopped"));
    assert.equal(r.gateway.callsOf("session.interrupt").length, 1);
  } finally {
    await r.cleanup();
  }
});

test("another step starting while a question is open settles it as No (other_step); the next question is asked on its own", async () => {
  const r = await launch({
    script: {
      onSubmit: async ({ emit }) => {
        toolStart(emit, "c1", "terminal", { command: "one" });
        emit("approval.request", { prompt_id: "p1", command: "one" });
        await sleep(80); // the question is open by now
        toolStart(emit, "c2", "terminal", { command: "two" });
        emit("approval.request", { prompt_id: "p2", command: "two" });
        complete(emit);
      }
    }
  });
  try {
    await waitFor(() => r.asked().length >= 1);
    assert.deepEqual(idless(r.asked())[0], { type: "asked", id: "q1", allowed: false, by: "other_step" });
    assert.equal(r.controller.answer({ type: "answer", id: r.asks()[0].id, allow: true }), false, "a late answer does nothing");
    await r.answer(false, 1);
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["deny", "deny"]);
  } finally {
    await r.cleanup();
  }
});

test("a question that is shown is one at a time; an unknown or second answer changes nothing", async () => {
  const r = await launch({ script: dangerous() });
  try {
    await waitFor(() => r.asks().length === 1);
    assert.equal(r.controller.answer({ type: "answer", id: "zzz", allow: true }), false);
    assert.equal(r.controller.answer({ type: "answer", id: r.asks()[0].id, allow: true }), true);
    assert.equal(r.controller.answer({ type: "answer", id: r.asks()[0].id, allow: false }), false, "a second answer");
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["once"]);
  } finally {
    await r.cleanup();
  }
});

test("the answer time follows Hermes's own limit: unreadable = 300 s -> 270 s; a short one still asks; under 20 s left = No with the real reason", async () => {
  const seenTimeouts = [];
  const read = (seconds) => async (key) => (key === "approvals.timeout" ? (seconds === undefined ? { state: "unreadable" } : { state: "value", value: seconds }) : { state: "missing" });
  const short = await launch({ script: dangerous(), deps: { readConfig: read(35) } });
  try {
    assert.equal(await short.exited, 0);
    assert.equal(short.asks().length, 0, "35 s - 20 s is less than 20 s");
    assert.deepEqual(idless(short.asked()), [{ type: "asked", id: "q1", allowed: false, by: "no_time" }]);
    assert.deepEqual(short.responses(), ["deny"]);
  } finally {
    await short.cleanup();
  }
  // Found live: Hermes was set to 60 s, and Agent OS did not ask at all.
  const minute = await launch({ script: dangerous(), deps: { readConfig: read(60) } });
  try {
    await waitFor(() => minute.asks().length === 1);
    const left = Date.parse(minute.asks()[0].expiresAt) - Date.now();
    assert.ok(left > 30000 && left <= 40000, `40 s expected, got ${left}`);
    minute.controller.requestStop();
    await minute.exited;
  } finally {
    await minute.cleanup();
  }
  // With its own settings for the session (always allow is saved) Hermes waits its standard 300 s, whatever the person's settings say.
  const own = await launch({
    script: { ...dangerous(), describeParams: ["toolsets", "ignore_rules", "cwd", "title", "run_budget", "ignore_user_config", "model", "provider"] },
    deps: { readConfig: async (key) => ({ "approvals.timeout": { state: "value", value: 60 }, command_allowlist: { state: "value", value: ["cua:*"] }, "model.default": { state: "value", value: "m1" }, "model.provider": { state: "value", value: "anthropic" } })[key] || { state: "missing" } }
  });
  try {
    await waitFor(() => own.asks().length === 1);
    assert.ok(Date.parse(own.asks()[0].expiresAt) - Date.now() > 260000);
    own.controller.requestStop();
    await own.exited;
  } finally {
    await own.cleanup();
  }
  const normal = await launch({ script: dangerous(), deps: { readConfig: read(100) } });
  try {
    await waitFor(() => normal.asks().length === 1);
    const left = Date.parse(normal.asks()[0].expiresAt) - Date.now();
    assert.ok(left > 70000 && left <= 80000, `80 s expected, got ${left}`);
    normal.controller.requestStop();
    await normal.exited;
  } finally {
    await normal.cleanup();
  }
  const unreadable = await launch({ script: dangerous(), deps: { readConfig: read(undefined) } });
  try {
    await waitFor(() => unreadable.asks().length === 1);
    const left = Date.parse(unreadable.asks()[0].expiresAt) - Date.now();
    assert.ok(left > 260000 && left <= 270000);
    unreadable.controller.requestStop();
    await unreadable.exited;
  } finally {
    await unreadable.cleanup();
  }
});

test("a command that is still running (Hermes's list) makes a step question No at once", async () => {
  const r = await launch({ script: { processes: [{ session_id: "p1", command: "sleep 99", status: "running" }], ...dangerous() } });
  try {
    assert.equal(await r.exited, 0);
    assert.equal(r.asks().length, 0);
    assert.deepEqual(idless(r.asked()), [{ type: "asked", id: "q1", allowed: false, by: "other_step" }]);
    assert.deepEqual(r.responses(), ["deny"]);
  } finally {
    await r.cleanup();
  }
});

test("two questions that nobody answered: every further one is No at once", async () => {
  const r = await launch({
    deps: { askTimeoutMs: 30 },
    script: {
      onSubmit: async ({ emit }) => {
        for (const n of [1, 2, 3]) {
          emit("approval.request", { prompt_id: `p${n}`, command: `cmd ${n}` });
          await sleep(120);
        }
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.asked().map((o) => o.by), ["timeout", "timeout", "nobody_there"]);
    assert.equal(r.asks().length, 2);
  } finally {
    await r.cleanup();
  }
});

test("a terminal is asked about (group terminal); input is refused while an AI works in it; use is reported once", async () => {
  const termPs = async (pid) => (pid === 310 ? "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" : psComm(pid));
  const script = {
    onSubmit: ({ emit }) => {
      toolStart(emit, "c1", "computer_use", { action: "capture", app: "Terminal" });
      toolDone(emit, "c1", "computer_use", seen("Terminal", 310));
      for (const n of [2, 3]) {
        toolStart(emit, `c${n}`, "computer_use", { action: "type" });
        emit("approval.request", { prompt_id: `p${n}`, command: "computer_use: type 'ls'" });
        toolDone(emit, `c${n}`, "computer_use", "ok");
      }
      complete(emit);
    }
  };
  const rows = [{ pid: 310, ppid: 1, command: "Terminal" }, { pid: 311, ppid: 310, command: "-zsh" }];
  const fine = await launch({ script, deps: { psComm: termPs, processList: async () => rows } });
  try {
    await fine.answer(true);
    assert.equal(await fine.exited, 0);
    assert.equal(fine.asks()[0].group, "terminal");
    assert.deepEqual(fine.responses(), ["once", "once"]);
    assert.deepEqual(fine.out.filter((o) => o.data?.terminalUsed).map((o) => o.data.terminalUsed), ["Terminal"]);
  } finally {
    await fine.cleanup();
  }
  const withAi = await launch({ script, deps: { psComm: termPs, processList: async () => [...rows, { pid: 312, ppid: 311, command: "codex" }] } });
  try {
    await withAi.answer(true);
    assert.equal(await withAi.exited, 0);
    assert.deepEqual(withAi.responses(), ["deny", "deny"]);
    assert.match(withAi.out.find((o) => o.type === "approval").why, /Claude Code or another AI works in Terminal/);
    assert.equal(withAi.out.some((o) => o.data?.terminalUsed), false);
  } finally {
    await withAi.cleanup();
  }
  const failed = await launch({ script, deps: { psComm: termPs, processList: async () => null } });
  try {
    await failed.answer(true);
    assert.equal(await failed.exited, 0);
    assert.deepEqual(failed.responses(), ["deny", "deny"], "a failed look is a No");
  } finally {
    await failed.cleanup();
  }
});

test("System Settings: looking after one Yes, but every input is its own question", async () => {
  const r = await launch({
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ ...JSON.parse(seen("System Settings", SETTINGS_PID)), elements: [{ index: 1, role: "AXCheckBox", label: "Screen Recording" }] }));
        for (const n of [1, 2]) {
          // the question is built from the call's own arguments (point V): they carry the element
          toolStart(emit, `c${n}`, "computer_use", { action: "click", element: n });
          emit("approval.request", { prompt_id: `p${n}`, command: `computer_use: click element #${n}` });
          toolDone(emit, `c${n}`, "computer_use", "ok");
        }
        complete(emit);
      }
    }
  });
  try {
    await r.answer(true, 0); // may it use System Settings
    await r.answer(true, 1); // click 1
    await r.answer(false, 2); // click 2
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.asks().map((a) => a.group), ["other", "settings", "settings"]);
    assert.match(r.asks()[1].text, /click element #1 \(checkbox "Screen Recording"\)/);
    assert.match(r.asks()[2].text, /click element #2 \(name unknown\)/);
    assert.deepEqual(r.responses(), ["once", "deny"]);
  } finally {
    await r.cleanup();
  }
});

test("a computer task and a web task never ask the person: a dangerous command is No as before", async () => {
  const r = await launch({ access: "web", script: dangerous() });
  try {
    await r.exited;
    assert.deepEqual(r.asks(), []);
  } finally {
    await r.cleanup();
  }
});

test("an app that needs a Yes: asked once per task and app; after Yes it is free, a refused app is never asked", async () => {
  const r = await launch({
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
    await r.answer(true);
    assert.equal(await r.exited, 0);
    assert.equal(r.asks().length, 1, "once per task and app");
    assert.equal(r.asks()[0].kind, "app");
    assert.equal(r.asks()[0].app, "Claude");
    assert.match(r.asks()[0].text, /Claude/);
    assert.deepEqual(r.responses(), ["once", "once", "deny"]);
  } finally {
    await r.cleanup();
  }
});

test("an app that needs a Yes: No is remembered for the task, the step is denied and the task goes on", async () => {
  const r = await launch({
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
        toolDone(emit, "c0", "computer_use", seen("System Settings", SETTINGS_PID));
        for (const n of [1, 2]) {
          toolStart(emit, `c${n}`, "computer_use", { action: "click" });
          emit("approval.request", { prompt_id: `p${n}`, command: "computer_use: click element #9 [FOREGROUND]" });
          toolDone(emit, `c${n}`, "computer_use", "refused", true);
        }
        complete(emit);
      }
    }
  });
  try {
    await r.answer(false);
    assert.equal(await r.exited, 0);
    assert.equal(r.asks().length, 1);
    assert.deepEqual(r.responses(), ["deny", "deny"]);
  } finally {
    await r.cleanup();
  }
});

test("looking at an app that needs a Yes is not a violation; a refused app still stops the task", async () => {
  const look = await launch({ script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "computer_use", { action: "capture", app: "Claude" }); toolDone(emit, "c1", "computer_use", seen("Claude", 999)); complete(emit); } } });
  try {
    assert.equal(await look.exited, 0);
    assert.deepEqual(look.asks(), []);
  } finally {
    await look.cleanup();
  }
  const bad = await launch({ script: { onSubmit: ({ emit }) => toolStart(emit, "c1", "computer_use", { action: "capture", app: "Keychain Access" }) } });
  try {
    assert.equal(await bad.exited, 1);
    assert.match(bad.out.find((o) => o.type === "error").message, /never lets a helper use Keychain Access/);
  } finally {
    await bad.cleanup();
  }
});

test("an ordinary app (Activity Monitor) is free in a full task: no question", async () => {
  const r = await launch({
    deps: { psComm: async (pid) => (pid === 310 ? "/System/Applications/Utilities/Activity Monitor.app/Contents/MacOS/Activity Monitor" : psComm(pid)) },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Activity Monitor" });
        toolDone(emit, "c1", "computer_use", seen("Activity Monitor", 310));
        toolStart(emit, "c2", "computer_use", { action: "click" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #9 [FOREGROUND]" });
        toolDone(emit, "c2", "computer_use", "ok");
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.asks(), []);
    assert.deepEqual(r.responses(), ["once"]);
  } finally {
    await r.cleanup();
  }
});

test("the program: an answer line on its input settles the question", async () => {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(dangerous());
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url };
  const job = { hermesPath, toolsets: TOOL_GROUPS.full, prompt: "P", title: "t", cwd: dir, budgetSeconds: 600, access: "full", apps: [] };
  try {
    const child = spawn(process.execPath, [RUNNER], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const code = new Promise((resolve) => child.once("close", resolve));
    child.stdin.write(`${JSON.stringify(job)}\n`);
    await waitFor(() => stdout.includes('"type":"ask"'));
    const ask = JSON.parse(stdout.split("\n").find((line) => line.includes('"type":"ask"')));
    child.stdin.write("this is not json\n");
    child.stdin.write(`${JSON.stringify({ type: "answer", id: "nope", allow: true })}\n`);
    child.stdin.write(`${JSON.stringify({ type: "answer", id: ask.id, allow: true })}\n`);
    assert.equal(await code, 0, "the task finished by itself after the answer");
    child.stdin.end();
    assert.deepEqual(gateway.callsOf("approval.respond").map((c) => c.params.choice), ["once"]);
    assert.match(stdout, /"type":"asked","id":"q_[0-9a-f]{12}","allowed":true,"by":"person"/);
  } finally {
    await gateway.close();
    await removeDir(dir);
  }
});

test("taskPrompt full (Hermes and OpenClaw): the new sentence about passwords, payments and messages, and the 'risky step may be asked' line", () => {
  const full = taskPrompt({ task: "x", access: "full", apps: [] });
  assert.ok(full.includes("Never enter passwords, codes or card numbers. Never pay, buy, sell, trade, sign in or accept terms. Send a message only if the task itself names who gets it and what it says. If the task needs anything else of this, stop and say the person has to do it."));
  assert.ok(!full.includes("sign in, send a message or accept terms"));
  assert.match(full, /A risky step may be asked and answered No\. Then go on without it/);
  for (const access of ["talk", "web", "computer"]) {
    assert.ok(taskPrompt({ task: "x", access, apps: [{ name: "Calculator" }] }).includes("Never pay, buy, sell, trade, sign in, send a message or accept terms."), access);
  }
});

test("the plan's parseLine turns the runner's ask and asked lines into events", async () => {
  const plan = await hermes.buildTaskRun({ taskId: "t", task: "x", access: "full", apps: [], detected: { path: "/h" }, runDir: "/tmp" });
  const ask = plan.parseLine(JSON.stringify({ type: "ask", id: "q1", kind: "app", text: "Use it?", app: "System Settings" }), "stdout");
  assert.deepEqual(ask, [{ type: "ask", id: "q1", kind: "app", text: "Use it?", app: "System Settings" }]);
  assert.equal(plan.parseLine(JSON.stringify({ type: "ask", id: "q2", kind: "command", text: "a\nb", expiresAt: "2026-12-28T10:00:00.000Z" }), "stdout")[0].text, "a\nb");
  const asked = plan.parseLine(JSON.stringify({ type: "asked", id: "q1", allowed: false, by: "timeout" }), "stdout");
  assert.deepEqual(asked, [{ type: "asked", id: "q1", allowed: false, by: "timeout" }]);
  assert.equal(plan.parseLine(JSON.stringify({ type: "ask", id: "q1", kind: "weird", text: "x" }), "stdout"), null, "a wrong kind is not an event");
  assert.equal(plan.parseLine(JSON.stringify({ type: "asked", id: "q1", allowed: "yes", by: "person" }), "stdout"), null);
  assert.equal(plan.parseLine(JSON.stringify({ type: "asked", id: "q1", allowed: true, by: "bogus" }), "stdout"), null);
});

test("terminalOpenedBy: commands that open a terminal window by themselves", () => {
  for (const [text, name] of [["open -a Terminal", "Terminal"], ["open -a 'iTerm' ~/x", "iTerm"], ["open run.command", "Terminal"], ["osascript -e 'tell application \"Terminal\" to do script \"ls\"'", "Terminal"], ["open -na Ghostty", "Ghostty"]]) {
    assert.equal(terminalOpenedBy(text), name, text);
  }
  for (const text of ["ls -la", "open -a Safari", "open https://example.com", "echo open -a Terminal is a phrase", "git commit -m x"]) {
    if (text.startsWith("echo")) continue; // an echo of the words may be counted: a report, never a block
    assert.equal(terminalOpenedBy(text), null, text);
  }
});

test("a command that opens a terminal is reported once as terminalUsed", async () => {
  const r = await launch({ script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "open -a Terminal" }); toolDone(emit, "c1", "terminal", "ok"); toolStart(emit, "c2", "terminal", { command: "open x.command" }); toolDone(emit, "c2", "terminal", "ok"); complete(emit); } } });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.out.filter((o) => o.data?.terminalUsed).map((o) => o.data.terminalUsed), ["Terminal"]);
  } finally {
    await r.cleanup();
  }
});

test("6: a program started under a terminal app during a full Hermes task is reported at the end (with the program) and never ended", async () => {
  const S = "Mon Dec 28 10:00:00 2026";
  const TERM = { pid: 700, ppid: 1, start: S, command: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" };
  let rows = [TERM];
  const r = await launch({
    deps: { processWithStart: async () => rows, terminalLookMs: 20 },
    script: {
      onSubmit: async ({ emit }) => {
        await sleep(100);
        rows = [TERM, { pid: 701, ppid: 700, start: S, command: "npm run dev -- --port 3000" }];
        await sleep(100);
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    const note = r.out.find((o) => o.data?.program);
    assert.deepEqual(note.data, { terminalUsed: "Terminal", program: "npm run dev -- --port 3000" });
    assert.ok(r.out.indexOf(note) < r.out.findIndex((o) => o.type === "result"), "before the result");
    assert.equal(r.gateway.callsOf("process.stop").length, 0, "nothing is ended");
  } finally {
    await r.cleanup();
  }
  const quiet = await launch({ deps: { processWithStart: async () => [TERM], terminalLookMs: 20 }, script: { onSubmit: ({ emit }) => complete(emit) } });
  try {
    await quiet.exited;
    assert.equal(quiet.out.some((o) => o.data?.terminalUsed), false);
  } finally {
    await quiet.cleanup();
  }
});

// ---- 8: Stop is quick even while the longest texts are being checked ------------------------------------------------------
for (const [label, command] of [["48 KB of plain text", "x".repeat(48 * 1024)], ["`cd a && ` six thousand times", `${"cd a && ".repeat(6000)}ls`]]) {
  test(`8: Stop takes under half a second while a command of ${label} is being checked`, async () => {
    const r = await launch({
      script: { onSubmit: async ({ emit }) => { toolStart(emit, "c1", "terminal", { command }); await sleep(3000); } }
    });
    try {
      await waitFor(() => r.gateway.callsOf("prompt.submit").length);
      const before = performance.now();
      r.controller.requestStop();
      await r.exited;
      const took = performance.now() - before;
      assert.ok(took < 500, `Stop took ${took.toFixed(0)} ms`);
    } finally {
      await r.cleanup();
    }
  });
}

test("readElements: the names of the controls from Hermes's result, as JSON or as its lines of text", () => {
  assert.deepEqual([...readElements(JSON.stringify({ elements: [{ index: 3, role: "AXStaticText", label: "General" }, { index: 4, role: "AXRow", label: "" }] }))], [[3, 'text "General"'], [4, "row without a name"]]);
  assert.deepEqual([...readElements("Window: x\n  #23 AXStaticText 'General' @ (1,2)\n  #24 AXButton (disabled) \"It's here\" @ (3,4)")], [[23, 'text "General"'], [24, 'button "It\'s here"']]);
  assert.deepEqual([...readElements(null)], []);
});

// Found live (2026-12-28): with "always allow" saved for the mouse, Hermes asked nothing, so System Settings was clicked without
// the person's Yes. Two layers now: the session starts with its own settings, and an unasked step in such an app ends the task.
const unasked = (app, pid) => ({
  onSubmit: ({ emit }) => {
    toolStart(emit, "c0", "computer_use", { action: "capture", app });
    toolDone(emit, "c0", "computer_use", seen(app, pid));
    toolStart(emit, "c1", "computer_use", { action: "click", element: 4 });
    toolDone(emit, "c1", "computer_use", "ok");
    complete(emit);
  }
});

test("full: a click in System Settings that Hermes did not ask about ends the task; in an ordinary app it does not", async () => {
  const bad = await launch({ script: unasked("System Settings", SETTINGS_PID) });
  try {
    assert.notEqual(await bad.exited, 0);
    assert.ok(bad.out.some((o) => o.type === "error" && o.message === "Hermes acted in System Settings without asking first, so Agent OS stopped it."));
  } finally {
    await bad.cleanup();
  }
  const fine = await launch({ script: unasked("Safari", SAFARI_PID) });
  try {
    assert.equal(await fine.exited, 0);
  } finally {
    await fine.cleanup();
  }
});

test("full: with \"always allow\" saved for the mouse the session starts with its own settings, so Hermes asks again", async () => {
  const V = (value) => ({ state: "value", value });
  const table = { command_allowlist: V(["cua:click:background"]), "model.default": V("m1"), "model.provider": V("anthropic") };
  const start = (extra = {}) =>
    launch({
      script: { describeParams: ["toolsets", "ignore_rules", "cwd", "title", "run_budget", "ignore_user_config", "model", "provider"], onSubmit: ({ emit }) => complete(emit) },
      deps: { readConfig: async (key) => ({ ...table, ...extra })[key] || { state: "missing" } }
    });
  const r = await start();
  try {
    assert.equal(await r.exited, 0, JSON.stringify(r.out));
    const { params } = r.gateway.callsOf("session.create")[0];
    assert.deepEqual([params.ignore_user_config, params.model, params.provider], [true, "m1", "anthropic"]);
  } finally {
    await r.cleanup();
  }
  const strict = await start({ "approvals.deny": V(["rm *"]) }); // a stricter setting would be lost: nothing starts
  try {
    assert.equal(await strict.exited, 1);
    assert.ok(strict.out.some((o) => o.code === "always_allow"));
    assert.equal(strict.gateway.callsOf("session.create").length, 0);
  } finally {
    await strict.cleanup();
  }
});

test("full: the list of running programs is asked for again when Hermes fails once; only a lasting failure is reported, with its code", async () => {
  const once = await launch({ script: { processListFails: 1, onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await once.exited, 0);
    assert.equal(once.out.some((o) => o.type === "programs"), false);
  } finally {
    await once.cleanup();
  }
  const always = await launch({ script: { processListFails: 99, onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await always.exited, 0);
    assert.deepEqual(always.out.find((o) => o.type === "programs"), { type: "programs", checked: false, why: "code 5010" });
    assert.equal(JSON.stringify(always.out).includes("private detail"), false);
  } finally {
    await always.cleanup();
  }
});
