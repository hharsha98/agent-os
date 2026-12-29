// "Show the work": the setting, bringing the helper's app to the front (Hermes runner, OpenClaw screen gate, the shared raiser),
// the words each helper gets, and what the task manager does with it (the strip's start and end, and back to where the person was).
// Fakes only: no real `open`, `osascript`, `lsappinfo`, Hermes, OpenClaw or window is ever started, and the real Agent OS folder is never read.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach } from "node:test";
import test from "./helpers/posix-test.js";
import { getShowWork, setShowWork, SHOW_WORK_FILE } from "../server/runtime/tasks/show-work.js";
import { bringBack, bundleOf, createRaiser, frontApp } from "../server/runtime/agents/raise-app.js";
import hermes, { taskPrompt as hermesPrompt } from "../server/runtime/agents/hermes.js";
import { buildTaskRun as openclawBuild, fullScreenOverride, taskPrompt as openclawPrompt } from "../server/runtime/agents/openclaw-task.js";
import { askEventFromObject } from "../server/runtime/agents/openclaw-ask-line.js";
import { startTask, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { createGate, stepWord } from "../server/runtime/agents/openclaw-screen-gate.mjs";
import { createAppJudge } from "../server/runtime/agents/app-judge.js";
import { makeFakeHermes, newTempDir, removeDir, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { ASK, makeTaskStack, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the setting -------------------------------------------------------------------------------------------------------

async function withHome(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-show-work-"));
  const before = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = dir;
  try {
    return await run(dir);
  } finally {
    if (before === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = before;
    await rm(dir, { recursive: true, force: true });
  }
}

test("the setting is on by default, and only an exact false turns it off", async () => {
  await withHome(async () => {
    assert.equal(SHOW_WORK_FILE, "show-work.json");
    assert.equal(await getShowWork(), true, "no file means on");
    assert.deepEqual(await setShowWork(false), { show: false });
    assert.equal(await getShowWork(), false);
    assert.deepEqual(await setShowWork(true), { show: true });
    assert.equal(await getShowWork(), true);
  });
});

test("a broken or odd file means on; a value that is not true or false is refused with 400", async () => {
  await withHome(async (dir) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { runtimePaths } = await import("../server/runtime/store.js");
    const folder = runtimePaths().config;
    await mkdir(folder, { recursive: true });
    for (const text of ["not json", "[]", "null", '{"show":"false"}', '{"show":0}', '{"show":null}', "{}"]) {
      await writeFile(path.join(folder, SHOW_WORK_FILE), text);
      assert.equal(await getShowWork(), true, text);
    }
    await writeFile(path.join(folder, SHOW_WORK_FILE), '{"show":false}');
    assert.equal(await getShowWork(), false);
    for (const bad of ["false", 0, 1, null, undefined, {}]) {
      await assert.rejects(setShowWork(bad), (error) => error.status === 400 && /true or false/.test(error.message), String(bad));
    }
    assert.equal(await getShowWork(), false, "a refused value changes nothing");
    assert.ok(dir);
  });
});

// ---- the raiser --------------------------------------------------------------------------------------------------------

test("bundleOf: the outermost .app folder of an absolute path, nothing else", () => {
  assert.equal(bundleOf("/System/Applications/Calculator.app/Contents/MacOS/Calculator"), "/System/Applications/Calculator.app");
  assert.equal(bundleOf("/Applications/Foo Bar.app/Contents/MacOS/Foo Bar"), "/Applications/Foo Bar.app");
  assert.equal(bundleOf("/Applications/Outer.app/Contents/Frameworks/Inner.app/Contents/MacOS/x"), "/Applications/Outer.app");
  assert.equal(bundleOf("/Applications/Foo.app"), "/Applications/Foo.app");
  for (const odd of ["", null, undefined, "Calculator", "Calculator.app/Contents/x", "/usr/bin/python3", "/tmp/x/../Evil.app/y", "/Applications/Fo\no.app/x", "/Applications/Foo.application/x"]) {
    assert.equal(bundleOf(odd), null, String(odd));
  }
});

const COMM = {
  100: "/System/Applications/Calculator.app/Contents/MacOS/Calculator",
  101: "/Applications/Safari.app/Contents/MacOS/Safari",
  102: "/usr/bin/some-tool"
};
const comm = async (pid) => COMM[pid] || "";

test("the raiser opens the app once per change of app, by process number only", async () => {
  const opened = [];
  const raiser = createRaiser({ platform: "darwin", psComm: comm, open: async (bundle) => opened.push(bundle) });
  assert.deepEqual(await raiser.raise(100), { raised: true, bundle: "/System/Applications/Calculator.app" });
  assert.deepEqual(await raiser.raise(100), { raised: false, bundle: "/System/Applications/Calculator.app" }, "the same app again: nobody is fought");
  assert.deepEqual(await raiser.raise(101), { raised: true, bundle: "/Applications/Safari.app" });
  assert.deepEqual(await raiser.raise(100), { raised: true, bundle: "/System/Applications/Calculator.app" }, "a change of app raises again");
  assert.deepEqual(opened, ["/System/Applications/Calculator.app", "/Applications/Safari.app", "/System/Applications/Calculator.app"]);
  assert.equal(raiser.last(), "/System/Applications/Calculator.app");
});

test("the raiser does nothing for a program that is not in an .app folder, an unknown pid, or off a Mac", async () => {
  const opened = [];
  const open = async (bundle) => opened.push(bundle);
  const mac = createRaiser({ platform: "darwin", psComm: comm, open });
  for (const pid of [102, 999, 0, 1, -5, "x", null, undefined, 1.5]) assert.deepEqual(await mac.raise(pid), { raised: false, bundle: null }, String(pid));
  for (const platform of ["linux", "win32"]) assert.deepEqual(await createRaiser({ platform, psComm: comm, open }).raise(100), { raised: false, bundle: null });
  assert.deepEqual(opened, []);
  assert.deepEqual(await createRaiser({ platform: "darwin", psComm: async () => { throw new Error("no ps"); }, open }).raise(100), { raised: false, bundle: null });
});

test("a failing or a slow `open` never fails or blocks a step", async () => {
  const failing = createRaiser({ platform: "darwin", psComm: comm, open: async () => { throw new Error("boom"); } });
  assert.equal((await failing.raise(100)).raised, true);
  const never = createRaiser({ platform: "darwin", psComm: comm, open: () => new Promise(() => {}), limitMs: 40 });
  const started = Date.now();
  assert.equal((await never.raise(100)).raised, true);
  assert.ok(Date.now() - started < 1000, "gave up after its limit");
  assert.equal(await bringBack("/Applications/Safari.app", { platform: "darwin", open: () => new Promise(() => {}), limitMs: 30 }), true);
});

test("frontApp reads lsappinfo's two answers; bringBack opens only an absolute .app path on a Mac", async () => {
  const calls = [];
  const run = (command, args, options, done) => {
    calls.push([command, ...args]);
    done(null, args[0] === "front" ? "ASN:0x0-0x1234:\n" : '"LSBundlePath"="/Applications/Notes.app"\n"pid"=77\n');
  };
  assert.deepEqual(await frontApp({ platform: "darwin", run }), { bundle: "/Applications/Notes.app" });
  assert.deepEqual(calls, [["/usr/bin/lsappinfo", "front"], ["/usr/bin/lsappinfo", "info", "-only", "bundlepath", "ASN:0x0-0x1234:"]]);
  assert.equal(await frontApp({ platform: "linux", run }), null);
  assert.equal(await frontApp({ platform: "darwin", run: (c, a, o, done) => done(new Error("x"), "") }), null);
  assert.equal(await frontApp({ platform: "darwin", run: (c, a, o, done) => done(null, a[0] === "front" ? "ASN:0x0-0x1:" : '"LSBundlePath"="relative/Foo.app"') }), null);
  const opened = [];
  const open = async (bundle) => opened.push(bundle);
  assert.equal(await bringBack("/Applications/Notes.app", { platform: "darwin", open }), true);
  assert.equal(await bringBack("Notes", { platform: "darwin", open }), false);
  assert.equal(await bringBack("/Applications/Notes.app", { platform: "linux", open }), false);
  assert.deepEqual(opened, ["/Applications/Notes.app"]);
});

// ---- Hermes: the runner ------------------------------------------------------------------------------------------------

const CALC = { name: "Calculator", path: "/System/Applications/Calculator.app" };
const CALC_PID = 100;

async function launch({ script, deps = {}, access = "computer", job = {} } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: path.join(dir, "log.jsonl") };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => { exitCode = resolve; });
  const opened = [];
  const places = { list: [{ id: 5, pid: CALC_PID, x: 10, y: 20, width: 200, height: 350 }] };
  const jobLine = { hermesPath, toolsets: TOOL_GROUPS[access], prompt: "THE-TASK-TEXT", title: "t", cwd: dir, budgetSeconds: 600, access, apps: [CALC], ...job };
  const controller = startTask(jobLine, { out: (o) => out.push(o), exit: exitCode }, {
    env, settleMs: 0, openApp: async () => {}, psComm: comm, platform: "darwin", home: "/Users/someone", processWithStart: async () => [],
    windowPlaces: async () => places.list, raiseSettleMs: 0,
    raiser: createRaiser({ platform: "darwin", psComm: comm, open: async (bundle) => { opened.push(bundle); } }),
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
const seen = (app, pid) => JSON.stringify({ target: { pid, window_id: 5, app, title: "t" }, windows: [] });
// one capture, then one input step that Hermes asks about
const inputStep = (command, { app = "Calculator", pid = CALC_PID, args = { action: "click", element: 9 } } = {}) => ({
  onSubmit: ({ emit }) => {
    toolStart(emit, "c0", "computer_use", { action: "capture", app });
    toolDone(emit, "c0", "computer_use", seen(app, pid));
    toolStart(emit, "c1", "computer_use", args);
    emit("approval.request", { prompt_id: "p1", command });
    toolDone(emit, "c1", "computer_use", "ok");
    complete(emit);
  }
});

test("Hermes: with Show the work on, an allowed click brings the app to the front once and says which app it works in", async () => {
  const r = await launch({
    job: { showWork: true },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c0", "computer_use", seen("Calculator", CALC_PID));
        for (const [id, command] of [["c1", "computer_use: click element #9 [FOREGROUND]"], ["c2", "computer_use: key '5' [FOREGROUND]"]]) {
          toolStart(emit, id, "computer_use", { action: "click" });
          emit("approval.request", { prompt_id: `p${id}`, command });
          toolDone(emit, id, "computer_use", "ok");
        }
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["once", "once"]);
    assert.deepEqual(r.opened, ["/System/Applications/Calculator.app"], "raised once, not for every step");
    assert.deepEqual(r.of("raised"), [{ type: "raised", bundle: "/System/Applications/Calculator.app" }]);
    assert.deepEqual(r.of("working_in"), [{ type: "working_in", app: "Calculator" }], "told once per change of app");
  } finally {
    await r.cleanup();
  }
});

test("Hermes: with the switch off (no showWork in the job) nothing is raised and nothing is said", async () => {
  const r = await launch({ script: inputStep("computer_use: click element #9 [FOREGROUND]") });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["once"]);
    assert.deepEqual(r.opened, []);
    assert.equal(r.of("raised").length + r.of("working_in").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("Hermes: an app that is not allowed is never raised; an allowed one comes forward at the first look", async () => {
  // not an approved app: the capture itself ends the task, and a click in an app that is not the approved one is denied
  const refused = await launch({ job: { showWork: true }, script: inputStep("computer_use: click element #9", { app: "Safari", pid: 101 }) });
  try {
    await refused.exited;
    assert.deepEqual(refused.opened, []);
    assert.equal(refused.of("raised").length, 0);
  } finally {
    await refused.cleanup();
  }
  // the look brings the approved app forward once; an action Agent OS does not know is still denied
  const unknown = await launch({ job: { showWork: true }, script: inputStep("computer_use: format_disk") });
  try {
    assert.equal(await unknown.exited, 0);
    assert.deepEqual(unknown.responses(), ["deny"]);
    assert.deepEqual(unknown.opened, ["/System/Applications/Calculator.app"]);
  } finally {
    await unknown.cleanup();
  }
});

// A hidden window (minimised, or on another desktop) has no picture. The app comes forward when the look BEGINS, so the next look finds it.
test("Hermes: a full task shows an app when the look begins; an app that needs a Yes, a refused one and the whole screen do not come forward", async () => {
  const look = (args, windows = []) => launch({
    access: "full",
    job: { showWork: true, askSteps: false, apps: [] },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "desktop" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ windows }));
        toolStart(emit, "c1", "computer_use", { action: "capture", ...args });
        toolDone(emit, "c1", "computer_use", JSON.stringify({ error: "No window" }), true);
        complete(emit);
      }
    }
  });
  const windows = [{ pid: CALC_PID, app: "Calculator" }, { pid: 101, app: "Safari" }];
  for (const [args, expected] of [
    [{ pid: CALC_PID }, ["/System/Applications/Calculator.app"]],
    [{ app: "calculator" }, ["/System/Applications/Calculator.app"]],
    [{ app: "Not In The List" }, []],
    [{ app: "screen" }, []]
  ]) {
    const r = await look(args, windows);
    try {
      assert.equal(await r.exited, 0);
      assert.deepEqual(r.opened, expected, JSON.stringify(args));
    } finally {
      await r.cleanup();
    }
  }
});

test("Hermes: a program Hermes never ran is no step in an unknown app; any other unreadable answer still ends the task", async () => {
  const run = (answer) => launch({
    access: "full",
    job: { showWork: true, askSteps: false, apps: [] },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "desktop" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ windows: [] }));
        toolStart(emit, "c1", "computer_use", { action: "program", code: "emit(windows)" });
        toolDone(emit, "c1", "computer_use", JSON.stringify(answer));
        complete(emit);
      }
    }
  });
  const never = "program needs a fresh window capture; call shot()";
  for (const [answer, fine] of [[{ error: never }, true], [{ error: `${never} now` }, false], [{ error: never, ok: true }, false], [{ ok: true }, false]]) {
    const r = await run(answer);
    try {
      await r.exited;
      const stopped = r.out.some((line) => /could not tell without asking first/.test(JSON.stringify(line)));
      assert.equal(stopped, !fine, JSON.stringify(answer));
    } finally {
      await r.cleanup();
    }
  }
});

test("Hermes: a focus whose answer names no process says the app, but raises nothing", async () => {
  const r = await launch({
    job: { showWork: true },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "focus_app" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: focus 'Calculator' (raise)" });
        toolDone(emit, "c1", "computer_use", "ok");
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.of("working_in"), [{ type: "working_in", app: "Calculator" }]);
    assert.deepEqual(r.opened, []);
  } finally {
    await r.cleanup();
  }
});

test("Hermes: when the window has moved after the app came forward, a pointer step is refused (typing is not)", async () => {
  const dir = { places: [{ id: 5, pid: CALC_PID, x: 10, y: 20, width: 200, height: 350 }] };
  const makeMoving = (command) =>
    launch({
      job: { showWork: true },
      script: inputStep(command),
      deps: {
        windowPlaces: async () => dir.places,
        raiser: createRaiser({ platform: "darwin", psComm: comm, open: async () => { dir.places = [{ id: 5, pid: CALC_PID, x: 400, y: 20, width: 200, height: 350 }]; } })
      }
    });
  const click = await makeMoving("computer_use: click element #9 [FOREGROUND]");
  try {
    assert.equal(await click.exited, 0);
    assert.deepEqual(click.responses(), ["deny"]);
    assert.equal(click.of("approval")[0].allowed, false);
  } finally {
    await click.cleanup();
  }
  dir.places = [{ id: 5, pid: CALC_PID, x: 10, y: 20, width: 200, height: 350 }];
  const typed = await makeMoving("computer_use: type 'hi' [FOREGROUND]");
  try {
    assert.equal(await typed.exited, 0);
    assert.deepEqual(typed.responses(), ["once"], "typing goes to the program, not to a place");
  } finally {
    await typed.cleanup();
  }
});

test("Hermes: a slow or failing raiser never changes the verdict", async () => {
  for (const open of [() => new Promise(() => {}), async () => { throw new Error("boom"); }]) {
    const r = await launch({
      job: { showWork: true },
      script: inputStep("computer_use: click element #9 [FOREGROUND]"),
      deps: { raiser: createRaiser({ platform: "darwin", psComm: comm, open, limitMs: 30 }) }
    });
    try {
      assert.equal(await r.exited, 0);
      assert.deepEqual(r.responses(), ["once"]);
    } finally {
      await r.cleanup();
    }
  }
  const broken = await launch({
    job: { showWork: true },
    script: inputStep("computer_use: click element #9 [FOREGROUND]"),
    deps: { raiser: { raise: async () => { throw new Error("not even the raiser works"); } } }
  });
  try {
    assert.equal(await broken.exited, 0);
    assert.deepEqual(broken.responses(), ["once"]);
  } finally {
    await broken.cleanup();
  }
});

test("Hermes: a task without the screen never raises, even if the job says showWork", async () => {
  const r = await launch({
    access: "web",
    apps: [],
    job: { showWork: true, apps: [] },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "web_search", { q: "x" });
        toolDone(emit, "c1", "web_search", "ok");
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.opened, []);
    assert.equal(r.of("working_in").length, 0);
  } finally {
    await r.cleanup();
  }
});

// ---- the words each helper gets and the lines they send ---------------------------------------------------------------

const WATCHING = /person is watching the screen.*Calculator.*not silently with a command/;

test("Hermes: the sentence about watching is there for computer and full when Show the work is on, and nowhere else", () => {
  for (const access of ["computer", "full"]) {
    assert.match(hermesPrompt({ task: "t", access, apps: [CALC], showWork: true }), WATCHING, access);
    assert.doesNotMatch(hermesPrompt({ task: "t", access, apps: [CALC] }), /watching/, `${access} off`);
  }
  for (const access of ["talk", "web"]) assert.doesNotMatch(hermesPrompt({ task: "t", access, showWork: true }), /watching/, access);
});

test("Hermes: the job carries showWork only for a task that uses the screen, and only when it is on", async () => {
  const detected = { path: "/fake/hermes" };
  const job = async (access, extra = {}) => JSON.parse((await hermes.buildTaskRun({ taskId: "t1", task: "x", access, apps: [CALC], detected, runDir: "/tmp/x", ...extra })).stdin);
  for (const access of ["computer", "full"]) {
    assert.equal((await job(access, { showWork: true })).showWork, true);
    assert.equal("showWork" in (await job(access)), false);
    assert.equal("showWork" in (await job(access, { showWork: false })), false);
  }
  for (const access of ["talk", "web"]) assert.equal("showWork" in (await job(access, { showWork: true })), false);
});

test("Hermes: its working_in and raised lines become events, and nothing odd gets through", async () => {
  const plan = await hermes.buildTaskRun({ taskId: "t1", task: "x", access: "web", detected: { path: "/fake/hermes" }, runDir: "/tmp/x" });
  const read = (evt) => plan.parseLine(JSON.stringify(evt), "stdout");
  assert.deepEqual(read({ type: "working_in", app: "Calculator" }), [{ type: "working_in", app: "Calculator" }]);
  assert.deepEqual(read({ type: "working_in", app: `Cal\u0007cu\nlator${"x".repeat(80)}` })[0].app.length <= 40, true);
  assert.equal(read({ type: "working_in", app: "\u0001  " }), null);
  assert.deepEqual(read({ type: "raised", bundle: "/Applications/Notes.app" }), [{ type: "raised", bundle: "/Applications/Notes.app" }]);
  for (const bundle of ["Notes.app", "/Applications/Notes", "/Applications/N\notes.app", 5, "/" + "a".repeat(400) + ".app"]) assert.equal(read({ type: "raised", bundle }), null, String(bundle));
});

test("OpenClaw: the prompt sentence needs the screen, the gate gets AGENT_OS_GATE_SHOW, and the lines pass field by field", () => {
  assert.match(openclawPrompt({ task: "t", access: "full", screen: true, showWork: true }), WATCHING);
  assert.doesNotMatch(openclawPrompt({ task: "t", access: "full", screen: true }), /watching/);
  assert.doesNotMatch(openclawPrompt({ task: "t", access: "full", screen: false, showWork: true }), /watching/, "no screen, no sentence");
  for (const access of ["talk", "web"]) assert.doesNotMatch(openclawPrompt({ task: "t", access, showWork: true, screen: true }), /watching/);
  const env = (extra) => fullScreenOverride({ gatePath: "/g.mjs", node: "node", driver: "/d", socket: "/s", token: "t", ...extra }).mcp.servers.screen.env;
  assert.equal(env({ showWork: true }).AGENT_OS_GATE_SHOW, "1");
  assert.equal("AGENT_OS_GATE_SHOW" in env({}), false);
  assert.equal("AGENT_OS_GATE_SHOW" in env({ showWork: false }), false);
  // through buildTaskRun: only with the screen
  const build = (extra) => openclawBuild({ taskId: "t1", task: "x", access: "full", detected: { path: "/fake/openclaw" }, runDir: "/tmp/x", screenDriver: { command: "/fake/driver" }, ...extra }, (parse) => ({ parse }));
  assert.match(JSON.parse(build({ showWork: true }).stdin).prompt, WATCHING);
  assert.equal(JSON.parse(build({ showWork: true }).stdin).args.some((arg) => arg.includes("AGENT_OS_GATE_SHOW")), true);
  assert.equal(JSON.parse(build({}).stdin).args.some((arg) => arg.includes("AGENT_OS_GATE_SHOW")), false);
  assert.equal(JSON.parse(build({ showWork: true, screenDriver: null }).stdin).args.some((arg) => arg.includes("AGENT_OS_GATE_SHOW")), false);
  // the lines
  assert.deepEqual(askEventFromObject({ type: "working_in", app: "Calculator", step: "Clicking" }), { type: "working_in", app: "Calculator", step: "Clicking" });
  assert.deepEqual(askEventFromObject({ type: "working_in", app: "Calculator", step: "rm -rf /" }), { type: "working_in", app: "Calculator" }, "a step is only ever a fixed word");
  assert.equal(askEventFromObject({ type: "working_in", step: "rm -rf /" }), null);
  assert.deepEqual(askEventFromObject({ type: "raised", bundle: "/Applications/Notes.app" }), { type: "raised", bundle: "/Applications/Notes.app" });
  assert.equal(askEventFromObject({ type: "raised", bundle: "Notes" }), null);
});

// ---- OpenClaw: the screen gate -----------------------------------------------------------------------------------------

const GCOMM = {
  100: "/Applications/Safari.app/Contents/MacOS/Safari",
  101: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access"
};
function makeGate({ showWork = true, windows = [], raiser } = {}) {
  const toClient = [];
  const toDriver = [];
  const notes = [];
  const raised = [];
  const gate = createGate({
    toClient: (m) => toClient.push(m),
    toDriver: (m) => toDriver.push(m),
    judge: createAppJudge({ psComm: async (pid) => GCOMM[pid] || "", platform: "darwin", remember: false }),
    ask: () => ({ answer: Promise.resolve(false), cancel() {} }),
    notify: (n) => notes.push(n),
    listWindows: async () => windows,
    listProcesses: async () => [],
    ownPid: 9000,
    platform: "darwin",
    showWork,
    raiser: raiser || createRaiser({ platform: "darwin", psComm: async (pid) => GCOMM[pid] || "", open: async (bundle) => { raised.push(bundle); } }),
    sleep: async () => {}
  });
  const call = (id, name, args = {}) => gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const reply = (id, result = { content: [{ type: "text", text: "ok" }] }) => gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const select = async (id, name, pid) => {
    call(id, "apps", { select: pid });
    await sleep(15);
    reply(id, { content: [{ type: "text", text: `Selected ${name} (pid ${pid}). Observe it with computer({}).` }], isError: false });
  };
  return { gate, toClient, toDriver, notes, raised, call, reply, select };
}

test("gate: an allowed acting call raises the app once, and tells the runner the app and the kind of step", async () => {
  const t = makeGate();
  await t.select(1, "Safari", 100);
  t.call(2, "computer", { actions: [{ click: { name: "Reload" } }] });
  await sleep(30);
  t.reply(2);
  t.call(3, "computer", { actions: [{ type: { text: "my secret text" } }] });
  await sleep(30);
  t.reply(3);
  assert.deepEqual(t.raised, ["/Applications/Safari.app"], "once for the same app");
  assert.deepEqual(t.notes.filter((n) => n.raised), [{ raised: "/Applications/Safari.app" }]);
  assert.deepEqual(t.notes.filter((n) => n.workingIn).map((n) => [n.workingIn, n.step]), [["Safari", "Clicking"], ["Safari", "Typing"]]);
  assert.equal(JSON.stringify(t.notes).includes("secret"), false, "typed text never goes on the strip");
  assert.equal(JSON.stringify(t.notes).includes("Reload"), false);
});

test("gate: an app comes forward when the helper picks it, so the first look finds its window", async () => {
  const t = makeGate();
  await t.select(1, "Safari", 100);
  t.call(2, "computer", {});
  await sleep(30);
  assert.deepEqual(t.raised, ["/Applications/Safari.app"]);
  assert.deepEqual(t.notes, [{ raised: "/Applications/Safari.app" }, { showing: 100 }, { workingIn: "Safari", step: "Looking at the window" }]);
});

test("gate: a refused app is never raised and never named; the switch off means nothing is raised or said", async () => {
  const never = makeGate();
  never.call(1, "apps", { select: 101 });
  await sleep(20);
  never.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(20);
  assert.deepEqual(never.raised, []);
  assert.deepEqual(never.notes, []);
  const off = makeGate({ showWork: false });
  await off.select(1, "Safari", 100);
  off.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(30);
  assert.equal(off.toDriver.length, 2, "the call itself still goes through");
  assert.deepEqual(off.raised, []);
  assert.deepEqual(off.notes, []);
});

test("gate: a failing raiser never fails the call; the kind of step is a fixed word", async () => {
  const t = makeGate({ raiser: { raise: async () => { throw new Error("boom"); } } });
  await t.select(1, "Safari", 100);
  t.call(2, "computer", { actions: [{ click: { name: "x" } }] });
  await sleep(30);
  assert.equal(t.toDriver.length, 2);
  assert.equal(t.toClient.some((m) => m.result?.isError), false);
  assert.equal(stepWord(undefined), "Looking at the window");
  assert.equal(stepWord([]), "Looking at the window");
  assert.equal(stepWord([{ click: {} }]), "Clicking");
  assert.equal(stepWord([{ type: { text: "x" } }]), "Typing");
  assert.equal(stepWord([{ key: ["cmd", "q"] }]), "Pressing keys");
  assert.equal(stepWord([{ scroll: {} }]), "Scrolling");
  assert.equal(stepWord([{ drag: {} }]), "Dragging");
  assert.equal(stepWord([{ set: { row: 1, value: "x" } }]), "Filling in a field");
  assert.equal(stepWord([{ menu: ["File", "Quit"] }]), "Using a menu");
  assert.equal(stepWord([{ "rm -rf /": 1 }]), "Working in the window", "an odd action is still only a fixed word");
});

// ---- the task manager --------------------------------------------------------------------------------------------------

function fakeStrip() {
  const calls = [];
  return { calls, begin: (x) => calls.push(["begin", x]), event: (id, e) => calls.push(["event", id, e]), end: (id, o) => calls.push(["end", id, o]), stop() {} };
}
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
const result = { type: "result", text: "All done.\nChecked: x\nNot checked: y", data: { outcome: "completed" } };

async function managed(over = {}) {
  const strip = fakeStrip();
  const fronts = [{ bundle: "/Applications/Notes.app" }];
  const switched = [];
  const stack = await makeTaskStack({
    showWork: async () => true,
    workStrip: strip,
    frontApp: async () => (fronts.length > 1 ? fronts.shift() : fronts[0]),
    bringBack: async (bundle) => { switched.push(bundle); },
    putBackMs: 20,
    ...over
  });
  return { ...stack, strip, fronts, switched };
}

test("manager: with the switch on, the helper's job says showWork, the strip starts only when work starts, and ends with the task", async () => {
  const s = await managed();
  for (const access of ["talk", "web", "computer", "full"]) {
    const { task } = await s.manager.ask({ ...ASK, access, ...(access === "computer" ? { apps: ["Notes"] } : {}), task: `t ${access}` });
    const beginsBefore = s.strip.calls.filter((c) => c[0] === "begin").length;
    assert.equal(beginsBefore, ["talk", "web", "computer", "full"].indexOf(access), "nothing starts while the task waits for the Yes");
    assert.equal((await yes(s, task)).ok, true, access);
    const run = s.runManager.started.at(-1);
    assert.equal(s.hermes.builds.at(-1).showWork, true, access);
    assert.deepEqual(s.strip.calls.at(-1), ["begin", { id: task.id, helper: "Hermes", askedBy: "Claude Code" }]);
    s.runManager.emit(run.id, { type: "tool", name: "web_search", text: "web_search" });
    s.runManager.finish(run.id, "succeeded", [result]);
    await until(async () => (await s.manager.get(task.id)).state === "done");
    assert.deepEqual(s.strip.calls.at(-1), ["end", task.id, { state: "done" }]);
    assert.ok(s.strip.calls.some((c) => c[0] === "event" && c[2].type === "tool"));
  }
});

test("manager: with the switch off, or off a Mac, the helper's job has no showWork and the strip is never touched", async () => {
  const off = await managed({ showWork: async () => false });
  const { task } = await off.manager.ask({ ...ASK, access: "web", task: "off" });
  await yes(off, task);
  assert.equal("showWork" in off.hermes.builds[0], false);
  off.runManager.finish(off.runManager.started[0].id, "succeeded", [result]);
  await until(async () => (await off.manager.get(task.id)).state === "done");
  assert.deepEqual(off.strip.calls, []);
  const linux = await managed({ platform: "linux" });
  const again = await linux.manager.ask({ ...ASK, access: "talk", task: "linux" });
  await yes(linux, again.task);
  assert.equal("showWork" in linux.hermes.builds[0], false);
  assert.deepEqual(linux.strip.calls, []);
  const broken = await managed({ showWork: async () => { throw new Error("unreadable"); } });
  const third = await broken.manager.ask({ ...ASK, access: "talk", task: "broken" });
  await yes(broken, third.task);
  assert.equal("showWork" in broken.hermes.builds[0], false, "unreadable counts as off, quietly");
});

test("manager: events it does not know (working_in, raised, anything) never disturb a task", async () => {
  const s = await managed();
  const { task } = await s.manager.ask({ ...ASK, access: "web", task: "odd events" });
  await yes(s, task);
  const run = s.runManager.started[0];
  for (const event of [{ type: "working_in", app: "Calculator" }, { type: "raised", bundle: "/Applications/Calculator.app" }, { type: "mystery", x: 1 }, { type: "working_in" }]) s.runManager.emit(run.id, event);
  s.runManager.finish(run.id, "succeeded", [result]);
  await until(async () => (await s.manager.get(task.id)).state === "done");
  const view = await s.manager.get(task.id);
  assert.match(view.answer, /All done/);
  assert.equal(view.activity.some((line) => /Calculator|mystery/.test(line)), false, "no new line for them in the activity list");
});

async function finishWith(s, task, { raised = true, stop = false } = {}) {
  await yes(s, task);
  const run = s.runManager.started.at(-1);
  if (raised) s.runManager.emit(run.id, { type: "raised", bundle: "/System/Applications/Calculator.app" });
  if (stop) {
    await s.manager.stop(task.id, { byPerson: true });
    return;
  }
  s.runManager.finish(run.id, "succeeded", [result]);
  await until(async () => (await s.manager.get(task.id)).state === "done");
}

test("manager: back to where the person was, once the answer could be seen, only if the raised app is still in front", async () => {
  // the person was in Notes; the helper raised Calculator, which is still in front 2.5 s later: Notes comes back
  const back = await managed();
  back.fronts.splice(0, 1, { bundle: "/Applications/Notes.app" }, { bundle: "/System/Applications/Calculator.app" });
  const { task } = await back.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "calc" });
  await finishWith(back, task);
  assert.deepEqual(back.switched, [], "not at once: the answer is shown first");
  await until(() => back.switched.length === 1);
  assert.deepEqual(back.switched, ["/Applications/Notes.app"]);
  // the person moved on (Safari is in front): nothing is switched
  const moved = await managed();
  moved.fronts.splice(0, 1, { bundle: "/Applications/Notes.app" }, { bundle: "/Applications/Safari.app" });
  const two = await moved.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "moved" });
  await finishWith(moved, two.task);
  await sleep(120);
  assert.deepEqual(moved.switched, []);
  // nothing was raised: nothing is switched
  const none = await managed();
  none.fronts.splice(0, 1, { bundle: "/Applications/Notes.app" }, { bundle: "/System/Applications/Calculator.app" });
  const three = await none.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "none" });
  await finishWith(none, three.task, { raised: false });
  await sleep(120);
  assert.deepEqual(none.switched, []);
  // the app that was in front is the one that was raised: nothing to do
  const same = await managed();
  same.fronts.splice(0, 1, { bundle: "/System/Applications/Calculator.app" });
  const four = await same.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "same" });
  await finishWith(same, four.task);
  await sleep(120);
  assert.deepEqual(same.switched, []);
});

test("manager: a Stop by the person switches nothing, and the strip hears that it stopped", async () => {
  const s = await managed();
  s.fronts.splice(0, 1, { bundle: "/Applications/Notes.app" }, { bundle: "/System/Applications/Calculator.app" });
  const { task } = await s.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "stop me" });
  await finishWith(s, task, { stop: true });
  await sleep(120);
  assert.deepEqual(s.switched, []);
  assert.deepEqual(s.strip.calls.at(-1)?.slice(0, 2), ["end", task.id]);
  assert.match(s.strip.calls.at(-1)[2].state, /stopped/);
});

test("manager: when the front app cannot be read or Show the work is off, nothing is ever switched", async () => {
  const unreadable = await managed({ frontApp: async () => { throw new Error("no lsappinfo"); } });
  const { task } = await unreadable.manager.ask({ ...ASK, access: "computer", apps: ["Notes"], task: "unreadable" });
  await finishWith(unreadable, task);
  await sleep(100);
  assert.deepEqual(unreadable.switched, []);
});

test("a test run never reads the real setting and never starts the real strip", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask({ ...ASK, access: "web", task: "plain" });
  await yes(s, task);
  assert.equal("showWork" in s.hermes.builds[0], false);
  s.runManager.finish(s.runManager.started[0].id, "succeeded", [result]);
  await until(async () => (await s.manager.get(task.id)).state === "done");
});

// keeps the unused helpers honest for the linter
void waitFor;
