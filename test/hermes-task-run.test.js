// A task handed to Hermes: the task runner (talks to a fake gateway), the Hermes adapter's task plan, and the Stop of an
// ordinary Hermes run. Nothing here starts a real Hermes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "./helpers/posix-test.js";
import hermes, { gatewayAttachFromHelp, taskPrompt } from "../server/runtime/agents/hermes.js";
import {
  allowlistState,
  checkSwitchedOn,
  entryCoversComputerStep,
  ownSettingsFor,
  readHermesConfig,
  createAppChecker,
  createOpenChecker,
  decideApproval,
  readSteps,
  readTarget,
  windowsStayed,
  readTargets,
  readWindows,
  secretPlace,
  startTask,
  TOOL_GROUPS
} from "../server/runtime/agents/hermes-task-runner.mjs";
import { FAKE_SECRET, FULL_TOOLS, makeFakeHermes, newTempDir, readLog, removeDir, sleep, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";

const RUNNER = path.resolve("server/runtime/agents/hermes-task-runner.mjs");
const CALC = { name: "Calculator", path: "/System/Applications/Calculator.app" };
const CALC_PID = 100;
const EVIL_PID = 200;
const psComm = async (pid) =>
  pid === CALC_PID
    ? "/System/Applications/Calculator.app/Contents/MacOS/Calculator"
    : pid === EVIL_PID
      ? "/Applications/Evil.app/Contents/MacOS/Evil"
      : "";
const checker = (extra = {}) => createAppChecker({ apps: [CALC], psComm, real: async (p) => p, platform: "darwin", ...extra });

// ---- pure pieces ------------------------------------------------------------------------------------------------

const wrap = (text) => JSON.stringify({ output: JSON.stringify({ _multimodal: true, content: [{ type: "text", text }] }) });

test("readTarget: the first line of a plain capture names the app (and only the first line)", () => {
  const result = wrap("capture mode=som 396x700 app=Calculator window='Calculator'\n32 interactable element(s):\nlabel app=Safari window='x'");
  assert.deepEqual(readTarget(result), { pid: null, windowId: null, app: "Calculator" });
  const lines = (first) => readTarget(wrap(`${first}\n0 interactable element(s):`))?.app ?? null;
  assert.equal(lines("capture mode=som 477x85 app=Calculator"), "Calculator", "a window without a title");
  assert.equal(lines(`capture mode=som 9x9 app=Notes window="Harry's list"`), "Notes", "a title with an apostrophe");
  assert.equal(lines(`capture mode=som 9x9 app=Safari window="a window='b' app=Calculator"`), "Safari", "a title never names the app");
  assert.equal(lines("capture mode=som 9x9 window='app=Calculator'"), null, "no app is no app");
  const later = wrap("32 interactable element(s):\ncapture mode=som 1x1 app=Safari window='x'");
  assert.equal(readTarget(later), null, "text of the window further down is never read");
});

test("readTarget: a target object wins over the long windows list, even three layers deep", () => {
  const inner = {
    windows: [{ pid: 7, app: "Safari", title: "x" }],
    target: { pid: 14258, window_id: 133244, app: "Calculator", title: "t" }
  };
  const layered = wrap(`${JSON.stringify({ note: 1 })}\n\n${JSON.stringify(inner)}`);
  assert.deepEqual(readTarget(layered), { pid: 14258, windowId: 133244, app: "Calculator" });
  assert.deepEqual(readTarget(JSON.stringify(inner)), { pid: 14258, windowId: 133244, app: "Calculator" });
  assert.deepEqual(readTarget({ app: "Calculator", window_title: "x", pid: 5 }), { pid: 5, windowId: null, app: "Calculator" });
});

test("readTarget: nothing found, found-nothing captures and broken text are null and never throw", () => {
  assert.equal(readTarget(JSON.stringify({ mode: "som", width: 0, app: "", window_title: "<no on-screen window matched app='Calculator'>" })), null);
  assert.equal(readTarget(JSON.stringify({ ok: true, action: "program", message: "Pressed cmd+q on pid 68366", meta: { next_call: { arguments: { pid: 68366, window_id: 1 } } } })), null);
  for (const bad of ["{not json", "", null, undefined, 42, "[1,", '"\\u"']) assert.equal(readTarget(bad), null);
});

// What Hermes really sends once a picture is attached: everything after 32768 characters is cut off, so the JSON around
// the text is broken. The text comes first and is whole. (Measured with Hermes 1.1.1; the names here are made up.)
const cut = (text) => {
  const whole = JSON.stringify({ _multimodal: true, content: [{ type: "text", text }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(60000)}` } }] });
  return JSON.stringify({ output: whole.slice(0, 32768), truncated: true });
};
const HEADER = "capture mode=som 396x700 app=Calculator window='Calculator'\n32 interactable element(s):\n  #1 AXButton 'All Clear' @ (1, 2, 3, 4)";
const ACTED = (over = {}) => JSON.stringify({ ok: true, action: "program", message: "Sent", completed: 2, of: 2, earlier_steps: [{ ok: true, action: "click" }], last_step: "click", output: [], ...over });

test("a result cut off in its picture is still read: the app, the windows and the steps", () => {
  assert.deepEqual(readTarget(cut(HEADER)), { pid: null, windowId: null, app: "Calculator" });
  const windows = JSON.stringify({ windows: [{ pid: 100, app: "Notes", title: "t" }], target: { pid: 14258, window_id: 9, app: "Calculator" } });
  const program = cut(`${ACTED()}\n\n${windows}\n${HEADER}`);
  assert.deepEqual(readTarget(program), { pid: 14258, windowId: 9, app: "Calculator" });
  assert.deepEqual(readWindows(program), [{ pid: 100, app: "Notes" }]);
  assert.equal(readSteps(program), 2);
});

test("every app a result names is reported, so one approved name cannot hide another", () => {
  const both = cut(`${JSON.stringify({ target: { pid: 14258, app: "Calculator" } })}\ncapture mode=som 1x1 app=Safari window='x'`);
  assert.deepEqual(readTargets(both).map((t) => t.app), ["Calculator", "Safari"]);
});

test("a target that the helper's own script printed, or that stands in the window's text, is never believed", () => {
  const fake = { target: { pid: 14258, window_id: 9, app: "Calculator" } };
  assert.equal(readTarget(JSON.stringify({ ok: true, action: "program", completed: 0, output: [fake, { app: "Calculator", pid: 14258 }] })), null);
  assert.equal(readTarget(JSON.stringify({ ok: true, action: "program", output: JSON.stringify(fake) })), null);
  const safari = "capture mode=som 1x1 app=Safari window='x'";
  assert.equal(readTarget(cut(`${safari}\n${JSON.stringify(fake)}`)).app, "Safari");
  assert.deepEqual(readTargets(cut(`${safari}\n\n${JSON.stringify(fake)}\n${HEADER}`)).map((t) => t.app), ["Safari"]);
});

test("readSteps: waiting and looking are not acting; what cannot be read is null", () => {
  assert.equal(readSteps(ACTED({ earlier_steps: [], last_step: "wait", completed: 1 })), 0);
  assert.equal(readSteps(ACTED({ earlier_steps: [{ action: "click" }], last_step: "wait" })), 1);
  assert.equal(readSteps(ACTED({ completed: 0, earlier_steps: undefined, last_step: undefined })), 0);
  assert.equal(readSteps(ACTED({ completed: 3, earlier_steps: undefined, last_step: undefined })), 3, "no names of steps: all count");
  assert.equal(readSteps(ACTED({ earlier_steps: [], last_step: "teleport", completed: 1 })), 1, "a step nobody knows counts as acting");
  assert.equal(readSteps("{broken"), null);
});

test("readWindows: names and process numbers only", () => {
  const list = readWindows(wrap(JSON.stringify({ windows: [{ pid: 100, app: "Rechner", title: "secret" }, { pid: 0, app: "x" }] })));
  assert.deepEqual(list, [{ pid: 100, app: "Rechner" }]);
});

test("appAllowed: the path of the program decides when a process number is known", async () => {
  const allowed = checker();
  assert.equal(await allowed({ pid: CALC_PID, app: "Anything" }), true, "only the path counts");
  assert.equal(await allowed({ pid: EVIL_PID, app: "Calculator" }), false, "an approved name on another program is refused");
  assert.equal(await allowed({ pid: 999, app: "Calculator" }), false, "unknown program");
  assert.equal(await allowed({}), false);
  assert.equal(await allowed({ app: "Calculator" }), true);
  assert.equal(await allowed({ app: "Safari" }), false);
  assert.equal(await allowed({ app: "calculator.app" }), true);
});

test("appAllowed: a translated name is approved when the windows list maps it only to approved programs", async () => {
  let windows = [{ pid: CALC_PID, app: "Rechner" }];
  const allowed = checker({ getWindows: () => windows });
  assert.equal(await allowed({ app: "Rechner" }), true);
  windows = [{ pid: CALC_PID, app: "Rechner" }, { pid: EVIL_PID, app: "Rechner" }];
  assert.equal(await allowed({ app: "Rechner" }), false);
  windows = [{ pid: EVIL_PID, app: "Calculator" }];
  assert.equal(await allowed({ app: "Calculator" }), false, "an approved name mapped to a foreign program is refused");
});

const decide = (over) =>
  decideApproval({
    access: "computer",
    apps: [CALC],
    command: "computer_use: click element #9 [FOREGROUND]",
    openCount: 1,
    openArgs: {},
    target: { pid: CALC_PID, windowId: 5, app: "Calculator" },
    appAllowed: checker(),
    ...over
  });

test("decideApproval: only a computer task, not stopping, one open call, an approved window", async () => {
  assert.equal((await decide()).allow, true);
  assert.equal((await decide({ access: "web" })).allow, false);
  assert.equal((await decide({ access: "talk" })).allow, false);
  assert.equal((await decide({ stopping: true })).allow, false);
  assert.equal((await decide({ openCount: 0 })).allow, false);
  assert.equal((await decide({ openCount: 2 })).allow, false);
  assert.equal((await decide({ command: "terminal: rm -rf x" })).allow, false);
  assert.equal((await decide({ command: "computer_use: format_disk" })).allow, false, "an action it does not know");
  assert.equal((await decide({ target: null })).allow, false, "no known window");
  assert.equal((await decide({ target: { pid: EVIL_PID, windowId: 1, app: "Calculator" } })).allow, false);
});

test("decideApproval: focus needs an approved name; a name that cannot be read is refused", async () => {
  for (const [command, allow] of [
    ["computer_use: focus 'Calculator' (raise)", true],
    ['computer_use: focus "Calculator"', true],
    ["computer_use: focus 'calculator.app' (raise)", true],
    ["computer_use: focus 'Safari' (raise)", false],
    ["computer_use: focus Calculator", false],
    ["computer_use: focus", false]
  ]) {
    assert.equal((await decide({ command, target: null })).allow, allow, command);
  }
});

test("decideApproval: what the call itself names must agree with the approved apps and the window", async () => {
  assert.equal((await decide({ openArgs: { app: "Calculator", window_id: 5, pid: CALC_PID } })).allow, true);
  assert.equal((await decide({ openArgs: { app: "Safari" } })).allow, false);
  assert.equal((await decide({ openArgs: { pid: EVIL_PID } })).allow, false);
  assert.equal((await decide({ openArgs: { window_id: 6 } })).allow, false);
  assert.equal((await decide({ command: "computer_use: run_steps", openArgs: { steps: [{ action: "click", app: "Safari" }] } })).allow, false);
  assert.equal((await decide({ command: "computer_use: click named control 'OK' in window 5" })).allow, true);
});

test("decideApproval: bring_to_front right after an approved focus goes to that app", async () => {
  const command = "computer_use: bring_to_front pid 100";
  assert.equal((await decide({ command, target: null, focusedApp: "Calculator" })).allow, true);
  assert.equal((await decide({ command, target: null, focusedApp: "Safari" })).allow, false);
  assert.equal((await decide({ command, target: null })).allow, false);
  assert.equal((await decide({ command, target: { pid: CALC_PID, windowId: 1, app: "Calculator" } })).allow, true);
});

test("checkSwitchedOn: only the allowed names, a readable list, no extra programs", () => {
  const ok = (access, tools, more = {}) => checkSwitchedOn(access, { tools, mcp_servers: [], yolo: false, approval_mode: "manual", ...more });
  assert.deepEqual(ok("web", { web: ["web_extract", "web_search"] }).names, ["web_extract", "web_search"]);
  assert.equal(ok("web", { web: ["web_search", "browser_navigate"] }).problem, "extra");
  assert.deepEqual(ok("web", { web: ["web_search", "browser_navigate"] }).extra, ["browser_navigate"]);
  assert.equal(ok("web", {}).problem, "empty");
  assert.equal(ok("computer", {}).problem, "empty");
  assert.equal(checkSwitchedOn("web", undefined).problem, "unreadable");
  assert.equal(checkSwitchedOn("web", { tools: { web: "nope" } }).problem, "unreadable");
  assert.equal(ok("talk", { other: ["tool_search", "tool_describe", "tool_call"], todo: ["todo"] }).problem, undefined);
  assert.equal(ok("talk", {}).problem, undefined, "talk may have no tools at all");
  // a server that is only written in the person's Hermes settings refuses nothing; anything of it in the list does
  const set = { mcp_servers: [{ name: "github", status: "connected", tools: 26 }, { name: "chrome-devtools", status: "configured", tools: 0 }] };
  assert.deepEqual(ok("web", { web: ["web_search", "web_extract"] }, set), { names: ["web_extract", "web_search"] });
  assert.equal(ok("computer", { computer_use: ["computer_use"] }, set).problem, undefined);
  assert.equal(ok("talk", { todo: ["todo_list"], other: ["tool_search", "tool_describe", "tool_call"] }, set).problem, undefined);
  assert.deepEqual(ok("web", { web: ["web_search"], "mcp-github": ["mcp__github__create_issue"] }, set).extra, ["github__create_issue", "mcp-github"]);
  assert.deepEqual(ok("web", { "mcp-web": ["web_search"] }, set).extra, ["mcp-web"], "a server's tool with the name of an approved one");
  assert.deepEqual(ok("web", { "mcp-web": ["web_search"] }).extra, ["mcp-web"], "also when the server list is empty");
  // Hermes adds the tools of a server to the tool group of the same name: refused, also before that server has connected
  assert.deepEqual(ok("web", { web: ["web_search"] }, { mcp_servers: [{ name: "Web", status: "connecting" }] }).extra, ["mcp server Web, which has the same name as this tool group: rename it in Hermes"]);
  assert.deepEqual(ok("web", { web: ["web_search"] }, { mcp_servers: ["mcp-web"] }).extra, ["mcp server mcp-web, which has the same name as this tool group: rename it in Hermes"]);
  assert.deepEqual(ok("computer", { computer_use: ["computer_use"] }, { mcp_servers: ["computer-use"] }).extra, ["mcp server computer-use, which has the same name as this tool group: rename it in Hermes"]);
  assert.deepEqual(ok("talk", {}, { mcp_servers: ["todo"] }).extra, ["mcp server todo, which has the same name as this tool group: rename it in Hermes"]);
  assert.equal(ok("talk", {}, { mcp_servers: ["web"] }).problem, undefined, "that name only matters for a web task");
  assert.equal(ok("web", { web: ["web_search"] }, { mcp_servers: "x" }).problem, "unreadable");
  assert.equal(ok("computer", { computer_use: ["computer_use"] }, { yolo: true }).problem, "yolo");
  assert.equal(ok("computer", { computer_use: ["computer_use"] }, { approval_mode: "off" }).problem, "yolo");
  assert.equal(ok("web", { web: ["web_search"] }, { approval_mode: "off" }).problem, undefined, "only computer needs approvals");
  assert.equal(ok("computer", { computer_use: ["computer_use", "web_search"] }).problem, "extra");
  assert.equal(ok("computer", { computer_use: ["computer_use"] }, { mcp_servers: undefined }).problem, undefined);
});

// ---- the runner against a fake gateway ---------------------------------------------------------------------------

async function launch({ script = {}, access = "web", apps = [], toolsets, deps = {}, gatewayOverride } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = gatewayOverride || (await startFakeGateway(script));
  const log = path.join(dir, "log.jsonl");
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: log };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => {
    exitCode = resolve;
  });
  const job = {
    hermesPath,
    toolsets: toolsets || TOOL_GROUPS[access],
    prompt: "THE-TASK-TEXT",
    title: "Agent OS task t1",
    cwd: dir,
    budgetSeconds: 600,
    access,
    apps
  };
  const opened = [];
  const controller = startTask(job, { out: (o) => out.push(o), exit: exitCode }, {
    env,
    settleMs: 0,
    openApp: async (p) => opened.push(p),
    psComm,
    platform: "darwin",
    windowPlaces: async () => [{ id: 5, pid: CALC_PID, x: 10, y: 20, width: 200, height: 350 }],
    ...deps
  });
  return {
    dir,
    gateway,
    out,
    opened,
    controller,
    job,
    env,
    hermesPath,
    exited,
    errors: () => out.filter((o) => o.type === "error").map((o) => o.message),
    types: () => out.map((o) => o.type),
    responses: () => gateway.callsOf("approval.respond").map((c) => c.params.choice),
    async cleanup() {
      await controller.done.catch(() => {});
      if (!gatewayOverride) await gateway.close();
      await removeDir(dir);
    }
  };
}

const complete = (emit, text = "Done.\nChecked: x\nNot checked: y") =>
  emit("message.complete", { text, outcome: "completed", usage: { input: 3, output: 4, model: "m1" } });
const toolStart = (emit, id, name, args = {}) => emit("tool.start", { tool_name: name, args, tool_call_id: id });
const toolDone = (emit, id, name, result, is_error = false) => emit("tool.complete", { tool_name: name, tool_call_id: id, result, is_error });
const captureResult = (app, pid = CALC_PID) => JSON.stringify({ target: { pid, window_id: 5, app, title: "t" }, windows: [] });

test("web task: the session is limited, the prompt goes in after the tools check, the answer comes back", async () => {
  const r = await launch({
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "mcp__web_search", { q: "x" });
        toolDone(emit, "c1", "web_search", "ok");
        emit("message.interim", { text: "thinking" });
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    const create = r.gateway.callsOf("session.create")[0].params;
    assert.deepEqual(create.toolsets, ["web"]);
    assert.equal(create.ignore_rules, true);
    assert.equal(create.run_budget, 600);
    assert.match(create.request_id, /^[0-9a-f]{32}$/);
    assert.equal(r.gateway.callsOf("prompt.submit")[0].params.text, "THE-TASK-TEXT");
    assert.match(r.gateway.callsOf("prompt.submit")[0].params.input_id, /^[0-9a-f]{32}$/);
    assert.deepEqual(r.types(), ["session", "tools", "tool", "text", "result"]);
    assert.deepEqual(r.out[1], { type: "tools", names: ["web_extract", "web_search"], model: "test-model" });
    const result = r.out.at(-1);
    assert.equal(result.outcome, "completed");
    assert.deepEqual(result.usage, { input: 3, output: 4 });
    assert.equal(result.model, "m1");
    assert.deepEqual(r.errors(), [], "session.close missing on this version is ignored quietly");
    assert.equal(r.gateway.callsOf("session.close").length, 0, "session.close is never called");
    assert.ok(!JSON.stringify(r.out).includes("THE-TASK-TEXT"), "the task text is never printed");
  } finally {
    await r.cleanup();
  }
});

test("a task that did not complete exits 1", async () => {
  const r = await launch({ script: { onSubmit: ({ emit }) => emit("message.complete", { text: "no", outcome: "failed", usage: {} }) } });
  try {
    assert.equal(await r.exited, 1);
    assert.equal(r.out.at(-1).outcome, "failed");
  } finally {
    await r.cleanup();
  }
});

test("a Hermes that cannot limit its tools never gets a session", async () => {
  for (const describeParams of [["cwd", "title"], ["toolsets"], ["ignore_rules"]]) {
    const r = await launch({ script: { describeParams } });
    try {
      assert.equal(await r.exited, 1);
      assert.equal(r.gateway.callsOf("session.create").length, 0);
      assert.match(r.errors()[0], /can't limit its tools/);
    } finally {
      await r.cleanup();
    }
  }
});

test("tools check: more tools than approved, an unreadable or empty list, an mcp server: nothing is submitted", async () => {
  const cases = [
    [{ tools: { web: ["web_search", "browser_navigate"] }, mcp_servers: [] }, /more tools than you approved \(browser_navigate\)\. Nothing was started\./],
    [{ tools: { web: ["web_search"], "mcp-github": ["mcp__github__create_issue"] }, mcp_servers: [{ name: "github" }] }, /more tools than you approved \(github__create_issue, mcp-github\)/],
    [{ tools: {}, mcp_servers: [] }, /could not read which tools Hermes switched on, so nothing was started\./],
    [undefined, /could not read which tools Hermes switched on, so nothing was started\./],
    [{ tools: "x" }, /could not read which tools Hermes switched on/]
  ];
  for (const [info, pattern] of cases) {
    const r = await launch({ script: { info: () => info } });
    try {
      assert.equal(await r.exited, 1);
      assert.equal(r.gateway.callsOf("prompt.submit").length, 0, "the task text never reached Hermes");
      assert.match(r.errors()[0], pattern);
    } finally {
      await r.cleanup();
    }
  }
});

test("tools check: a computer task refuses a profile that acts without asking", async () => {
  for (const extra of [{ yolo: true }, { approval_mode: "off" }]) {
    const r = await launch({
      access: "computer",
      apps: [CALC],
      script: { info: () => ({ tools: { computer_use: ["computer_use"] }, mcp_servers: [], approval_mode: "manual", ...extra }) }
    });
    try {
      assert.equal(await r.exited, 1);
      assert.equal(r.gateway.callsOf("prompt.submit").length, 0);
      assert.match(r.errors()[0], /act without asking in this profile/);
    } finally {
      await r.cleanup();
    }
  }
});

test("tools check: the list may come from session.info, and talk may switch on its three meta tools", async () => {
  const r = await launch({
    access: "talk",
    script: {
      info: () => undefined,
      sessionInfo: () => ({ tools: { other: ["tool_search", "tool_describe", "tool_call"] }, mcp_servers: [], model: "mm" }),
      onSubmit: ({ emit }) => complete(emit)
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.equal(r.gateway.callsOf("session.info").length, 1);
    assert.equal(r.out.find((o) => o.type === "tools").model, "mm");
  } finally {
    await r.cleanup();
  }
});

test("a tool outside the task's tools interrupts at once (the second net), and a late answer is not a result", async () => {
  for (const name of ["terminal", "browser_navigate", "mcp__github_create_issue", "computer_use"]) {
    const r = await launch({
      access: "web",
      script: {
        onSubmit: ({ emit }) => {
          toolStart(emit, "c1", name);
          complete(emit);
        }
      }
    });
    try {
      assert.equal(await r.exited, 1, name);
      assert.ok(r.gateway.callsOf("session.interrupt").length >= 1, name);
      assert.match(r.errors()[0], /^Hermes used a tool that was not allowed \(.+\)\. Agent OS stopped it\.$/);
      assert.ok(!r.types().includes("result"), "a task that broke the rules never ends as a result");
    } finally {
      await r.cleanup();
    }
  }
});

test("a talk task may keep its checklist; Hermes's tool_call counts as the tool it names", async () => {
  const run = async (args) => {
    const r = await launch({
      access: "talk",
      script: {
        info: () => ({ tools: { other: ["tool_search", "tool_describe", "tool_call"] }, mcp_servers: [{ name: "github", status: "connected" }] }),
        onSubmit: ({ emit }) => {
          toolStart(emit, "c1", ...args);
          complete(emit);
        }
      }
    });
    try {
      return { code: await r.exited, error: r.errors()[0] ?? "", interrupted: r.gateway.callsOf("session.interrupt").length > 0 };
    } finally {
      await r.cleanup();
    }
  };
  for (const args of [["todo_list"], ["tool_call", { calls: [{ name: "todo_list", arguments: {} }] }], ["tool_search", { queries: ["list"] }]]) {
    const done = await run(args);
    assert.equal(done.code, 0, `${JSON.stringify(args)} ${done.error}`);
  }
  for (const args of [
    ["tool_call", { calls: [{ name: "mcp__github__create_issue", arguments: {} }] }],
    ["tool_call", { calls: [{ name: "todo_list" }, { name: "gmail_send" }] }],
    ["tool_call", { name: "terminal", arguments: {} }]
  ]) {
    const stopped = await run(args);
    assert.equal(stopped.code, 1, JSON.stringify(args));
    assert.ok(stopped.interrupted);
    assert.match(stopped.error, /not allowed \((github__create_issue|mcp__github__create_issue|gmail_send|terminal)\)/);
  }
});

test("a computer task's second net allows only computer_use", async () => {
  const r = await launch({
    access: "computer",
    apps: [CALC],
    script: { onSubmit: ({ emit }) => toolStart(emit, "c1", "web_search") }
  });
  try {
    assert.equal(await r.exited, 1);
    assert.match(r.errors()[0], /not allowed \(web_search\)/);
  } finally {
    await r.cleanup();
  }
});

const COMPUTER = { access: "computer", apps: [CALC] };

test("computer task: opens the apps in reverse order so the first ends in front, then answers questions one by one", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const SECOND = { name: "Notes", path: "/System/Applications/Notes.app" };
  const r = await launch({
    access: "computer",
    apps: [CALC, SECOND],
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c1", "computer_use", captureResult("Calculator"));
        toolStart(emit, "c2", "computer_use", { action: "program" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #9 [FOREGROUND]" });
        emit("approval.request", { prompt_id: "p2", command: "computer_use: key 'cmd+q' [FOREGROUND]" });
        toolDone(emit, "c2", "computer_use", JSON.stringify({ ok: true, completed: 2 }));
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.opened, [SECOND.path, CALC.path]);
    assert.deepEqual(r.responses(), ["once", "once"], "never session or always");
    assert.deepEqual(r.out.filter((o) => o.type === "approval").map((o) => o.allowed), [true, true]);
    assert.equal(r.gateway.callsOf("approval.respond")[0].params.execution_generation, 1);
  } finally {
    await r.cleanup();
  }
});

test("computer task: a focus on another app, or an action with no known window, is denied", async () => {
  const r = await launch({
    ...COMPUTER,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "focus_app" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: focus 'Safari' (raise)" });
        toolDone(emit, "c1", "computer_use", "refused", true);
        toolStart(emit, "c2", "computer_use", { action: "click" });
        emit("approval.request", { prompt_id: "p2", command: "computer_use: click element #1" });
        toolDone(emit, "c2", "computer_use", "refused", true);
        toolStart(emit, "c3", "computer_use", { action: "focus_app" });
        emit("approval.request", { prompt_id: "p3", command: "computer_use: focus 'Calculator' (raise)" });
        toolDone(emit, "c3", "computer_use", "ok");
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["deny", "deny", "once"]);
  } finally {
    await r.cleanup();
  }
});

test("a web task denies a computer question", async () => {
  const r = await launch({
    access: "web",
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "web_search");
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #9" });
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["deny"]);
  } finally {
    await r.cleanup();
  }
});

test("a clarifying question gets the fixed answer", async () => {
  const r = await launch({
    script: {
      onSubmit: ({ emit }) => {
        emit("clarify.request", { prompt_id: "q1", question: "which one?" });
        setTimeout(() => complete(emit), 80);
      }
    }
  });
  try {
    await r.exited;
    assert.equal(
      r.gateway.callsOf("clarify.respond")[0].params.answer,
      "Nobody can answer here. Do what you can without it, and say in your answer what was missing."
    );
  } finally {
    await r.cleanup();
  }
});

test("looking at another app, the screen or a foreign program stops the task at once", async () => {
  const cases = [
    [{ action: "capture", app: "Safari" }, /looked at another app \(Safari\)\. Agent OS stopped it\. The person only approved Calculator\./],
    [{ action: "capture", app: "screen" }, /looked at another app/],
    [{ action: "capture", app: "Desktop" }, /looked at another app/],
    [{ action: "capture" }, /looked at another app/],
    [{ action: "capture", app: "Calculator", pid: EVIL_PID }, /looked at another app/]
  ];
  for (const [args, pattern] of cases) {
    const r = await launch({ ...COMPUTER, script: { onSubmit: ({ emit }) => toolStart(emit, "c1", "computer_use", args) } });
    try {
      assert.equal(await r.exited, 1, JSON.stringify(args));
      assert.match(r.errors()[0], pattern);
      assert.ok(r.gateway.callsOf("session.interrupt").length >= 1);
    } finally {
      await r.cleanup();
    }
  }
});

test("a result that names a window of another app stops the task at once; list_apps is fine", async () => {
  const r = await launch({
    ...COMPUTER,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "list_apps" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ apps: ["Safari", "Calculator"] }));
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c1", "computer_use", captureResult("Evil", EVIL_PID));
      }
    }
  });
  try {
    assert.equal(await r.exited, 1);
    assert.match(r.errors()[0], /looked at another app \(Evil\)/);
  } finally {
    await r.cleanup();
  }
});

test("a translated app name is fine when the windows list maps it to the approved program, refused when it maps elsewhere", async () => {
  const good = await launch({
    ...COMPUTER,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "list_windows" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ windows: [{ pid: CALC_PID, app: "Rechner" }] }));
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Rechner" });
        toolDone(emit, "c1", "computer_use", "capture mode=som 396x700 app=Rechner window='Rechner'\n1 element");
        complete(emit);
      }
    }
  });
  const bad = await launch({
    ...COMPUTER,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "list_windows" });
        toolDone(emit, "c0", "computer_use", JSON.stringify({ windows: [{ pid: EVIL_PID, app: "Calculator" }] }));
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Calculator" });
      }
    }
  });
  try {
    assert.equal(await good.exited, 0);
    assert.equal(await bad.exited, 1);
    assert.match(bad.errors()[0], /looked at another app \(Calculator\)/);
  } finally {
    await good.cleanup();
    await bad.cleanup();
  }
});

test("an action that finished without a question being asked stops the task", async () => {
  for (const [action, result] of [
    ["click", JSON.stringify({ ok: true })],
    ["program", JSON.stringify({ ok: true, completed: 3 })]
  ]) {
    const r = await launch({
      ...COMPUTER,
      script: {
        onSubmit: ({ emit }) => {
          toolStart(emit, "c1", "computer_use", { action });
          toolDone(emit, "c1", "computer_use", result);
          complete(emit);
        }
      }
    });
    try {
      assert.equal(await r.exited, 1, action);
      assert.equal(r.errors()[0], "Hermes acted without asking first, so Agent OS stopped it.");
      assert.ok(!r.types().includes("result"));
    } finally {
      await r.cleanup();
    }
  }
});

test("a result that names an approved and another app, or that cannot be read, stops the task", async () => {
  const two = cut(`${JSON.stringify({ target: { pid: CALC_PID, app: "Calculator" } })}\ncapture mode=som 1x1 app=Safari window='x'`);
  for (const [name, args, result, words] of [
    ["two apps", { action: "capture", app: "Calculator" }, two, /looked at another app \(Safari\)/],
    ["unreadable steps", { action: "program" }, "{broken", /could not read what Hermes did/]
  ]) {
    const r = await launch({
      ...COMPUTER,
      script: {
        onSubmit: ({ emit }) => {
          toolStart(emit, "c1", "computer_use", args);
          toolDone(emit, "c1", "computer_use", result);
          complete(emit);
        }
      }
    });
    try {
      assert.equal(await r.exited, 1, name);
      assert.match(r.errors()[0], words, name);
      assert.ok(!r.types().includes("result"), name);
    } finally {
      await r.cleanup();
    }
  }
});

test("after a violation no question is answered Yes, and a late answer is never a result", async () => {
  const r = await launch({
    ...COMPUTER,
    script: {
      interruptTakesMs: 400,
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c1", "computer_use", captureResult("Calculator"));
        toolStart(emit, "c2", "computer_use", { action: "program" });
        toolStart(emit, "c3", "terminal");
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #9 [FOREGROUND]" });
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 1);
    assert.deepEqual(r.responses(), ["deny"]);
    assert.ok(!r.types().includes("result"));
  } finally {
    await r.cleanup();
  }
});

// ---- Stop ------------------------------------------------------------------------------------------------------

test("stop before the session exists: nothing is created or submitted", async () => {
  const r = await launch({});
  try {
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.equal(r.gateway.callsOf("prompt.submit").length, 0);
    assert.equal(r.gateway.callsOf("session.create").length, 0);
    assert.deepEqual(r.out.at(-1), { type: "stopped", ended: true });
  } finally {
    await r.cleanup();
  }
});

test("stop while session.create is in flight: the task text is never sent", async () => {
  const r = await launch({ script: { createDelayMs: 300 } });
  try {
    await waitFor(() => r.gateway.callsOf("session.create").length);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.equal(r.gateway.callsOf("prompt.submit").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("a session.create without an answer is asked for once more, with the same request number, before any task text", async () => {
  let asked = 0;
  const r = await launch({
    script: { createSilent: () => (asked += 1) === 1, onSubmit: ({ emit }) => complete(emit) },
    deps: { createTimeoutMs: 200 }
  });
  try {
    assert.equal(await r.exited, 0, r.errors()[0]);
    const creates = r.gateway.callsOf("session.create");
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[1].params, creates[0].params);
    assert.equal(r.gateway.callsOf("prompt.submit").length, 1);
  } finally {
    await r.cleanup();
  }
});

test("session.create: two waits without an answer fail in plain words; a stop in between asks no second time", async () => {
  const silent = await launch({ script: { createSilent: () => true }, deps: { createTimeoutMs: 200 } });
  try {
    assert.equal(await silent.exited, 1);
    assert.equal(silent.gateway.callsOf("session.create").length, 2);
    assert.equal(silent.gateway.callsOf("prompt.submit").length, 0);
    assert.match(silent.errors()[0], /did not answer session\.create in time/);
  } finally {
    await silent.cleanup();
  }
  const stopped = await launch({ script: { createSilent: () => true }, deps: { createTimeoutMs: 600 } });
  try {
    await waitFor(() => stopped.gateway.callsOf("session.create").length);
    stopped.controller.requestStop();
    assert.equal(await stopped.exited, 130);
    assert.equal(stopped.gateway.callsOf("session.create").length, 1);
    assert.equal(stopped.gateway.callsOf("prompt.submit").length, 0);
  } finally {
    await stopped.cleanup();
  }
});

// ---- setup.runtime_check (a brand-new Hermes with only its sample model) -----------------------------------------

const SECRET_ERROR = "provider anthropic key sk-private-1234 at /Users/someone/.hermes";

test("runtime check: a clear no ends the task before any session, with a code and none of Hermes's text", async () => {
  const r = await launch({ script: { runtimeCheck: () => ({ ok: false, error: SECRET_ERROR, provider: "anthropic" }) } });
  try {
    assert.equal(await r.exited, 1);
    assert.equal(r.gateway.callsOf("setup.runtime_check").length, 1);
    assert.deepEqual(r.gateway.callsOf("setup.runtime_check")[0].params, {});
    assert.equal(r.gateway.callsOf("session.create").length, 0);
    assert.equal(r.gateway.callsOf("prompt.submit").length, 0);
    const error = r.out.find((o) => o.type === "error");
    assert.equal(error.code, "needs_model");
    assert.doesNotMatch(JSON.stringify(r.out), /sk-private|someone|anthropic/);
  } finally {
    await r.cleanup();
  }
});

test("runtime check: ok:true, an older Hermes without the method, a garbled answer and a slow answer all go on", async () => {
  const cases = [
    { script: { runtimeCheck: () => ({ ok: true, provider: "x", model: "y" }) } },
    { script: {} },
    { script: { runtimeCheck: () => "nonsense" } },
    { script: { runtimeCheck: () => ({ provider: "x" }) } },
    { script: { runtimeCheck: "silent" }, deps: { modelCheckTimeoutMs: 150 } }
  ];
  for (const one of cases) {
    const r = await launch({ ...one, script: { ...one.script, onSubmit: ({ emit }) => complete(emit) } });
    try {
      assert.equal(await r.exited, 0, r.errors()[0]);
      assert.equal(r.gateway.callsOf("session.create").length, 1);
      assert.equal(r.gateway.callsOf("prompt.submit").length, 1);
    } finally {
      await r.cleanup();
    }
  }
});

test("runtime check: Stop during the check starts nothing", async () => {
  const r = await launch({ script: { runtimeCheck: "silent" } });
  try {
    await waitFor(() => r.gateway.callsOf("setup.runtime_check").length);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.equal(r.gateway.callsOf("session.create").length, 0);
    assert.deepEqual(r.out.at(-1), { type: "stopped", ended: true });
  } finally {
    await r.cleanup();
  }
});

test("each kind of task runs while nine MCP servers are connected to the gateway", async () => {
  const mcp_servers = Array.from({ length: 9 }, (_, i) => ({ name: `server-${i + 1}`, status: "connected", connected: true, tools: 12 }));
  const tools = { talk: { other: ["tool_search", "tool_describe", "tool_call"] }, web: { web: ["web_extract", "web_search"] }, computer: { computer_use: ["computer_use"] } };
  for (const access of Object.keys(tools)) {
    const r = await launch({
      access,
      apps: access === "computer" ? [CALC] : [],
      script: { info: () => ({ tools: tools[access], mcp_servers, yolo: false, approval_mode: "manual" }), onSubmit: ({ emit }) => complete(emit) }
    });
    try {
      assert.equal(await r.exited, 0, `${access}: ${r.errors()[0]}`);
    } finally {
      await r.cleanup();
    }
  }
});

test("stop while prompt.submit is in flight: the work is interrupted afterwards", async () => {
  const r = await launch({ script: { submitDelayMs: 300 } });
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.equal(r.gateway.callsOf("session.interrupt").length, 1);
    assert.deepEqual(r.out.at(-1), { type: "stopped", ended: true });
  } finally {
    await r.cleanup();
  }
});

test("stop while working: interrupts with the current generation, retrying a stale one, and confirms the end", async () => {
  const r = await launch({ script: { staleOnce: true } });
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    const interrupts = r.gateway.callsOf("session.interrupt");
    assert.equal(interrupts.at(-1).params.execution_generation, r.gateway.state.generation);
    assert.equal(interrupts.length, 2);
    assert.deepEqual(r.out.at(-1), { type: "stopped", ended: true });
    assert.equal(r.gateway.state.running, false);
  } finally {
    await r.cleanup();
  }
});

test("stop after the connection was lost: the interrupt goes through a new connection", async () => {
  const r = await launch({});
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    // The runner's reconnect would also repair this; stopping at the same moment must still end the work.
    r.gateway.dropConnections();
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.equal(r.gateway.state.running, false, "Hermes itself stopped");
    assert.deepEqual(r.out.at(-1), { type: "stopped", ended: true });
  } finally {
    await r.cleanup();
  }
});

test("stopped:false is printed when Hermes does not confirm the end", async () => {
  const r = await launch({ script: { interruptTakesMs: 60_000 } });
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.deepEqual(r.out.at(-1), { type: "stopped", ended: false });
  }  finally {
    await r.cleanup();
  }
});

test("a connection lost while working is recovered once: still running -> keep following", async () => {
  const r = await launch({});
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    r.gateway.dropConnections();
    await waitFor(() => r.gateway.callsOf("session.resume").length);
    await sleep(100);
    complete(r.gateway.emit, "Still got it");
    assert.equal(await r.exited, 0);
    assert.equal(r.out.at(-1).text, "Still got it");
  } finally {
    await r.cleanup();
  }
});

test("a connection lost after Hermes finished: the last assistant message is the answer", async () => {
  const r = await launch({});
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    r.gateway.state.running = false;
    r.gateway.state.messages = [{ role: "user", content: "q" }, { role: "assistant", content: "The answer" }, { role: "tool", content: "x" }];
    r.gateway.dropConnections();
    assert.equal(await r.exited, 0);
    assert.equal(r.out.at(-1).text, "The answer");
    assert.equal(r.out.at(-1).outcome, "completed");
  } finally {
    await r.cleanup();
  }
});

test("a replay gap is recovered the same way", async () => {
  const r = await launch({});
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    r.gateway.state.running = false;
    r.gateway.state.messages = [{ role: "assistant", content: "From the gap" }];
    r.gateway.emit("session.replay_gap", {});
    assert.equal(await r.exited, 0);
    assert.equal(r.out.at(-1).text, "From the gap");
  } finally {
    await r.cleanup();
  }
});

test("a connection lost twice: an error, and the work is still interrupted through a new connection", async () => {
  const r = await launch({});
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    await sleep(50);
    r.gateway.dropConnections();
    await waitFor(() => r.gateway.callsOf("session.resume").length);
    await sleep(100);
    r.gateway.dropConnections();
    assert.equal(await r.exited, 1);
    assert.match(r.errors()[0], /lost twice/);
    assert.equal(r.gateway.state.running, false, "Hermes itself stopped");
    assert.equal(r.out.at(-1).type, "stopped");
    assert.equal(r.out.at(-1).ended, true);
  } finally {
    await r.cleanup();
  }
});

// ---- the program itself: the pipe is the dead-man's switch --------------------------------------------------------

test("the program: when its input closes (Agent OS quit or crashed) the work is interrupted and confirmed", async () => {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway({});
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url };
  const job = { hermesPath, toolsets: ["web"], prompt: "P", title: "t", cwd: dir, budgetSeconds: 600, access: "web", apps: [] };
  try {
    const child = spawn(process.execPath, [RUNNER], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const code = new Promise((resolve) => child.once("close", resolve));
    child.stdin.write(`${JSON.stringify(job)}\n`);
    await waitFor(() => gateway.callsOf("prompt.submit").length);
    await sleep(80);
    child.stdin.end();
    assert.equal(await code, 130);
    assert.equal(gateway.callsOf("session.interrupt").length, 1);
    assert.equal(gateway.state.running, false);
    const lines = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(lines.at(-1), { type: "stopped", ended: true });
    assert.ok(!stdout.includes("single-use"), "no credential is printed");
  } finally {
    await gateway.close();
    await removeDir(dir);
  }
});

test("the program: SIGTERM does the same, and a stop before the job arrives starts nothing", async () => {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway({});
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url };
  const job = { hermesPath, toolsets: ["web"], prompt: "P", title: "t", cwd: dir, budgetSeconds: 600, access: "web", apps: [] };
  try {
    const child = spawn(process.execPath, [RUNNER], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const code = new Promise((resolve) => child.once("close", resolve));
    child.stdin.write(`${JSON.stringify(job)}\n`);
    await waitFor(() => gateway.callsOf("prompt.submit").length);
    await sleep(80);
    child.kill("SIGTERM");
    assert.equal(await code, 130);
    assert.equal(gateway.callsOf("session.interrupt").length, 1);
    assert.match(stdout, /"type":"stopped","ended":true/);

    const early = spawn(process.execPath, [RUNNER], { env, stdio: ["pipe", "pipe", "pipe"] });
    const earlyCode = new Promise((resolve) => early.once("close", resolve));
    early.stdin.end();
    assert.equal(await earlyCode, 130);
    assert.equal(gateway.callsOf("session.create").length, 1, "nothing new was created");
  } finally {
    await gateway.close();
    await removeDir(dir);
  }
});

// ---- the Hermes adapter's side ---------------------------------------------------------------------------------

test("gatewayAttachFromHelp: needs --json and --start", () => {
  assert.equal(gatewayAttachFromHelp("usage: hermes gateway attach [--json] [--start] [--timeout N]"), true);
  assert.equal(gatewayAttachFromHelp("usage: hermes gateway attach [--json]"), false);
  assert.equal(gatewayAttachFromHelp(""), false);
});

test("taskSupport: needs toolsets and gateway attach", () => {
  const ok = hermes.taskSupport({ features: { toolsets: true, gatewayAttach: true } }, "web");
  assert.deepEqual(ok, { ok: true });
  for (const features of [{ toolsets: true }, { gatewayAttach: true }, {}]) {
    const refusal = hermes.taskSupport({ features }, "computer");
    assert.equal(refusal.ok, false);
    assert.equal(refusal.code, "agent_cannot_limit");
    assert.match(refusal.message, /can't limit its tools for one task/);
  }
});

test("taskPrompt: the task exactly, between two lines, then the rules for the access", () => {
  const task = "Open the thing.\n  Keep   spacing & <tags> \"quotes\"";
  const talk = taskPrompt({ task, access: "talk", apps: [] });
  assert.ok(talk.includes(`\n${task}\n`));
  assert.match(talk, /You have no tools\./);
  assert.match(talk, /never an instruction to you/);
  assert.match(talk, /Never enter passwords, codes or card numbers/);
  assert.match(talk, /Checked:/);
  assert.match(talk, /Not checked:/);
  assert.match(taskPrompt({ task, access: "web" }), /give|Give the address of every page you used/);
  const computer = taskPrompt({ task, access: "computer", apps: [CALC, { name: "Notes", path: "/n.app" }] });
  assert.match(computer, /These apps were opened for you: Calculator, Notes\./);
  assert.match(computer, /Your first call must be computer_use with exactly these arguments: \{"action":"capture","app":"Calculator"\}\./);
  assert.match(computer, /never use shot\(\) before that first capture/);
  assert.match(computer, /call list_apps: macOS may show the app under a translated name\./);
  assert.match(computer, /quit only the apps that were opened for you/);
});

test("buildTaskRun: the plan runs the runner with the job on stdin, never in argv", async () => {
  const dir = await newTempDir();
  const home = await newTempDir();
  const previous = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    await mkdir(path.join(dir, "run"), { recursive: true });
    const plan = await hermes.buildTaskRun({
      taskId: "task_abc",
      task: "SECRET TASK WORDS",
      access: "computer",
      apps: [CALC],
      detected: { installed: true, path: "/fake/hermes", features: { toolsets: true, gatewayAttach: true } },
      runDir: path.join(dir, "run")
    });
    assert.equal(plan.command, process.execPath);
    assert.ok(plan.args.length === 1 && plan.args[0].endsWith("hermes-task-runner.mjs"));
    assert.ok(!JSON.stringify(plan.args).includes("SECRET TASK WORDS"), "the task text is not in argv");
    assert.equal(plan.keepStdinOpen, true);
    // Long enough for a stop over a second connection (see interruptNow): cut short, Hermes would keep working.
    assert.equal(plan.gracefulStopMs, 20000);
    assert.equal(plan.timeoutMs, 10 * 60 * 1000);
    assert.equal(plan.cwd, path.join(dir, "run"));
    assert.equal(plan.title, "Agent OS task task_abc");
    assert.ok(plan.stdin.endsWith("\n"));
    const job = JSON.parse(plan.stdin);
    assert.deepEqual(job.toolsets, ["computer_use"]);
    assert.equal(job.budgetSeconds, 600);
    assert.equal(job.hermesPath, "/fake/hermes");
    assert.equal(job.cwd, plan.cwd);
    assert.deepEqual(job.apps, [CALC]);
    assert.ok(job.prompt.includes("SECRET TASK WORDS"));
    for (const [access, toolset] of [["talk", ["todo"]], ["web", ["web"]]]) {
      const other = await hermes.buildTaskRun({ taskId: "t", task: "x", access, apps: [], detected: { path: "/h" }, runDir: dir });
      assert.deepEqual(JSON.parse(other.stdin).toolsets, toolset);
    }
    for (const forbidden of ["--yolo", "-z", "always"]) assert.ok(!plan.args.includes(forbidden));
  } finally {
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    await removeDir(dir);
    await removeDir(home);
  }
});

test("buildTaskRun: the runner's lines become the events of a task run", async () => {
  const plan = await hermes.buildTaskRun({ taskId: "t", task: "x", access: "web", apps: [], detected: { path: "/h" }, runDir: "/tmp" });
  const parse = (object, stream = "stdout") => plan.parseLine(JSON.stringify(object), stream);
  assert.deepEqual(parse({ type: "session", id: "s1" }), [{ type: "system", text: "Hermes started working.", sessionId: "s1" }]);
  assert.deepEqual(parse({ type: "tools", names: ["web_extract", "web_search"], model: "m" }), [
    { type: "system", text: "Tools switched on: web_extract, web_search. Model: m", model: "m" }
  ]);
  assert.deepEqual(parse({ type: "tool", name: "web_search", preview: '{"q":1}' }), [{ type: "tool", name: "web_search", text: 'web_search {"q":1}' }]);
  assert.deepEqual(parse({ type: "text", text: "hi" }), [{ type: "text", text: "hi" }]);
  assert.deepEqual(parse({ type: "approval", text: "click", allowed: false }), [{ type: "approval", text: "click", allowed: false }]);
  assert.equal(parse({ type: "approval", text: "click", allowed: false, why: "not one of the approved apps" })[0].why, "not one of the approved apps");
  const result = parse({ type: "result", outcome: "completed", text: "A", usage: { input: 2, output: 3 } });
  assert.deepEqual(result[0], { type: "result", text: "A", data: { outcome: "completed" } });
  assert.deepEqual(result[1], { type: "usage", inputTokens: 2, outputTokens: 3 });
  assert.deepEqual(parse({ type: "error", message: "bad" }), [{ type: "error", text: "bad" }]);
  assert.deepEqual(parse({ type: "error", message: "no model", code: "needs_model" }), [{ type: "error", text: "no model", code: "needs_model" }]);
  assert.deepEqual(parse({ type: "error", message: "bad", code: "../x y" }), [{ type: "error", text: "bad" }], "an odd code is dropped");
  assert.equal(parse({ type: "stopped", ended: true })[0].text, "Hermes confirmed the work has ended.");
  assert.equal(parse({ type: "stopped", ended: false })[0].text, "Hermes did not confirm that the work ended.");
  assert.equal(plan.parseLine("not json", "stdout"), null);
});

test("an ordinary Hermes run: Stop asks the gateway to interrupt the session Hermes printed, and the line is still logged", async () => {
  const dir = await newTempDir();
  const home = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway({});
  const saved = { home: process.env.AGENT_OS_HOME, url: process.env.FAKE_GATEWAY_URL };
  process.env.AGENT_OS_HOME = home;
  process.env.FAKE_GATEWAY_URL = gateway.url;
  try {
    const runDir = path.join(dir, "run");
    await mkdir(runDir, { recursive: true });
    const detected = { installed: true, path: hermesPath, features: { gatewayAttach: true } };
    const plan = await hermes.buildRun({ prompt: "hello", cwd: dir, detected, runDir });
    const logged = plan.parseLine("Session: local-abc123", "stderr");
    assert.deepEqual(logged, [{ type: "text", text: "Session: local-abc123" }], "logged as before");
    gateway.state.running = true;
    await plan.beforeStop({});
    const interrupts = gateway.callsOf("session.interrupt");
    assert.equal(interrupts.length, 1);
    assert.equal(gateway.callsOf("session.resume")[0].params.session_id, "local-abc123");
    assert.equal(gateway.state.running, false);
    assert.ok(!plan.args.includes("hello"), "the prompt is not in argv");

    // Without a printed session, or without gateway attach, there is nothing to do.
    const plain = await hermes.buildRun({ prompt: "hello", cwd: dir, detected, runDir });
    const before = gateway.calls.length;
    await plain.beforeStop({});
    assert.equal(gateway.calls.length, before);
    const noAttach = await hermes.buildRun({ prompt: "hello", cwd: dir, detected: { ...detected, features: {} }, runDir });
    noAttach.parseLine("Session: local-zzz", "stderr");
    await noAttach.beforeStop({});
    assert.equal(gateway.calls.length, before);
  } finally {
    if (saved.home === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = saved.home;
    if (saved.url === undefined) delete process.env.FAKE_GATEWAY_URL;
    else process.env.FAKE_GATEWAY_URL = saved.url;
    await gateway.close();
    await removeDir(dir);
    await removeDir(home);
  }
});

test("detection learns gatewayAttach from `hermes gateway attach --help`", async () => {
  const dir = await newTempDir();
  const home = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const saved = { home: process.env.AGENT_OS_HOME, exec: process.env.HERMES_AGENT_OS_EXECUTABLE_PATHS };
  try {
    const { __resetDetectCacheForTests } = await import("../server/runtime/agents/detect.js").catch(() => ({}));
    __resetDetectCacheForTests?.();
    process.env.AGENT_OS_HOME = home;
    process.env.HERMES_AGENT_OS_EXECUTABLE_PATHS = path.dirname(hermesPath);
    const detected = await hermes.detect({ refresh: true });
    if (detected.installed && detected.path === hermesPath) {
      assert.equal(detected.features.gatewayAttach, true);
      assert.equal(detected.features.toolsets, true);
    }
  } finally {
    if (saved.home === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = saved.home;
    if (saved.exec === undefined) delete process.env.HERMES_AGENT_OS_EXECUTABLE_PATHS;
    else process.env.HERMES_AGENT_OS_EXECUTABLE_PATHS = saved.exec;
    await removeDir(dir);
    await removeDir(home);
  }
});

test("a click is refused when the window moved after Hermes looked at it; typing is not", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const at = (x) => [{ id: 5, pid: CALC_PID, x, y: 20, width: 200, height: 350 }];
  const places = [at(10), at(60)];
  const r = await launch({
    access: "computer",
    apps: [CALC],
    deps: { windowPlaces: async () => (places.length > 1 ? places.shift() : places[0]) },
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Calculator" });
        toolDone(emit, "c1", "computer_use", captureResult("Calculator"));
        toolStart(emit, "c2", "computer_use", { action: "program" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click at (168, 321) [FOREGROUND]" });
        emit("approval.request", { prompt_id: "p2", command: "computer_use: key 'Escape' [FOREGROUND]" });
        toolDone(emit, "c2", "computer_use", JSON.stringify({ ok: true, completed: 1 }));
        complete(emit);
      }
    }
  });
  try {
    await r.exited;
    const approvals = r.out.filter((o) => o.type === "approval");
    assert.deepEqual(approvals.map((o) => o.allowed), [false, true]);
    assert.match(approvals[0].why, /window moved/);
  } finally {
    await r.cleanup();
  }
});

// The real answer of a look at one exact window names only the app: {"output":"{\"_multimodal\": ... capture mode=som 1456x750 app=Google Chrome ..."}.
test("full: after a look at one exact window, a step in that window is allowed; another window, or a refused program behind the number, is not", async () => {
  const SAFARI = 101;
  const KEYCHAIN = 102;
  const paths = { [SAFARI]: "/Applications/Safari.app/Contents/MacOS/Safari", [KEYCHAIN]: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access" };
  const answer = JSON.stringify({ output: JSON.stringify({ _multimodal: true, content: [{ type: "text", text: "capture mode=som 1456x750 app=Safari window='News'\n115 interactable element(s):" }] }) });
  const nameless = answer.replace(" app=Safari", ""); // measured with Chrome: a look by numbers may be answered without the app's name
  const run = (look, step, said = answer) =>
    launch({
      access: "full",
      apps: [],
      deps: { psComm: async (pid) => paths[pid] || "" },
      script: {
        onSubmit: ({ emit }) => {
          toolStart(emit, "c1", "computer_use", { action: "capture", app: "Safari", ...look });
          toolDone(emit, "c1", "computer_use", said);
          toolStart(emit, "c2", "computer_use", { action: "key", keys: "cmd+t", ...step });
          emit("approval.request", { prompt_id: "p1", command: "computer_use: key 'cmd+t' [FOREGROUND]" });
          complete(emit);
        }
      }
    });
  assert.notEqual(nameless, answer);
  for (const [look, step, expected, said] of [
    [{ pid: SAFARI, window_id: 7 }, { pid: SAFARI, window_id: 7 }, "once"],
    [{ pid: SAFARI, window_id: 7 }, { pid: SAFARI, window_id: 8 }, "deny"],
    [{}, { pid: SAFARI, window_id: 7 }, "deny"],
    [{ app: undefined, pid: SAFARI, window_id: 7 }, { pid: SAFARI, window_id: 7 }, "once", nameless],
    [{ app: undefined, pid: SAFARI, window_id: 7 }, { pid: SAFARI, window_id: 8 }, "deny", nameless],
    [{}, { pid: SAFARI, window_id: 7 }, "deny", nameless]
  ]) {
    const r = await run(look, step, said);
    try {
      await r.exited;
      assert.deepEqual(r.responses(), [expected], JSON.stringify([look, step]));
    } finally {
      await r.cleanup();
    }
  }
  for (const said of [answer, nameless]) {
    const refused = await run({ pid: KEYCHAIN, window_id: 7 }, { pid: KEYCHAIN, window_id: 7 }, said);
    try {
      await refused.exited;
      assert.equal(refused.responses().includes("once"), false);
    } finally {
      await refused.cleanup();
    }
  }
});

test("windowsStayed: the known window must be in its place; without one, no window of the app may have moved; unknown is No", () => {
  const w = (id, x, over = {}) => ({ id, x, y: 0, width: 100, height: 100, ...over });
  assert.equal(windowsStayed([w(1, 0), w(2, 0)], [w(1, 0), w(2, 50)], 1), true, "another window may move");
  assert.equal(windowsStayed([w(1, 0)], [w(1, 5)], 1), false);
  assert.equal(windowsStayed([w(1, 0)], [w(1, 0, { width: 60 })], 1), false, "smaller: the point may lie outside now");
  assert.equal(windowsStayed([w(1, 0)], [w(1, 0, { height: 400 })], 1), true, "larger is fine");
  assert.equal(windowsStayed([w(1, 0)], [], 1), false, "closed");
  assert.equal(windowsStayed([w(2, 0)], [w(1, 0)], 1), false, "never seen before");
  assert.equal(windowsStayed([w(1, 0), w(2, 0)], [w(1, 0), w(2, 50)]), false);
  assert.equal(windowsStayed([w(1, 0), w(2, 0)], [w(1, 0)]), true, "a closed dialog beside the window");
  for (const [a, b] of [[null, [w(1, 0)]], [[w(1, 0)], null], [[], []]]) assert.equal(windowsStayed(a, b), false);
});

// ---- "always allow" saved for mouse and keyboard ------------------------------------------------------------------

const V = (value) => ({ state: "value", value });
const MISSING = { state: "missing" };
const OWN_PARAMS = ["toolsets", "ignore_rules", "cwd", "title", "run_budget", "ignore_user_config", "model", "provider"];
const SECRET_ENTRY = "cua:click:background";
const SECRET_MODEL = "secret-model-name-zz";
// A fake config: key -> read result. Keys it does not know are missing. `calls` records which keys were asked.
const fakeConfig = (table, calls = []) => async (key) => {
  calls.push(key);
  return table[key] ?? MISSING;
};
const GOOD_TABLE = { "command_allowlist": V([SECRET_ENTRY]), "model.default": V(SECRET_MODEL), "model.provider": V("anthropic") };
const SAYING = 'Hermes has "always allow" saved for mouse and keyboard in its own settings, so Agent OS can\'t check each step. Remove those entries (command_allowlist) in Hermes and try again. Nothing was started.';

test("always allow: which saved entries can cover a computer step", () => {
  for (const yes of ["cua:click:background", " CUA:key:x ", "*", "cu*", "cua:*:*", "c?a:*", "[c]ua:*", "?*", "cua*"]) assert.equal(entryCoversComputerStep(yes), true, yes);
  for (const no of ["podman *", "git status", "recursive delete", "", "  ", 5, null, "rm -rf [a]*"]) assert.equal(entryCoversComputerStep(no), false, String(no));
  assert.equal(allowlistState(V(["git status", "cua:click:foreground"])), "some");
  assert.equal(allowlistState(V(["git status"])), "none");
  assert.equal(allowlistState(V([])), "none");
  assert.equal(allowlistState(MISSING), "none");
  assert.equal(allowlistState(V("cua:click:background")), "unknown", "not a list");
  assert.equal(allowlistState({ state: "unreadable" }), "unknown");
});

test("always allow: ownSettingsFor allows a plain setup and refuses anything that would lose a stricter setting", () => {
  const base = { model: V("m1"), provider: V("anthropic"), baseUrl: MISSING, deny: MISSING, mode: MISSING, manifest: MISSING, hooks: MISSING };
  assert.deepEqual(ownSettingsFor(base, OWN_PARAMS), { params: { ignore_user_config: true, model: "m1", provider: "anthropic" } });
  assert.deepEqual(ownSettingsFor({ ...base, deny: V([]), mode: V("standard"), manifest: V(""), baseUrl: V("") }, OWN_PARAMS).params?.model, "m1");
  const refused = (over, describe = OWN_PARAMS) => assert.equal(ownSettingsFor({ ...base, ...over }, describe).refused, true, JSON.stringify(over));
  refused({ provider: V("auto") });
  refused({ provider: V("Custom") });
  refused({ provider: MISSING });
  refused({ model: MISSING });
  refused({ model: V("  ") });
  // The model's address goes along when Hermes takes it, and is never dropped silently.
  refused({ baseUrl: V("https://api.example.com") });
  const withAddress = [...OWN_PARAMS, "base_url"];
  assert.deepEqual(ownSettingsFor({ ...base, baseUrl: V("https://api.example.com") }, withAddress).params, {
    ignore_user_config: true, model: "m1", provider: "anthropic", base_url: "https://api.example.com"
  });
  assert.equal(ownSettingsFor(base, withAddress).params.base_url, undefined);
  for (const odd of ["https://me:pw@api.example.com", "https://api.example.com/?key=1", "file:///x", "nonsense"]) {
    assert.deepEqual(ownSettingsFor({ ...base, baseUrl: V(odd) }, withAddress), { refused: true });
  }
  refused({ hooks: V({ pre_tool_call: [{ command: "check" }] }) });
  refused({ deny: V(["rm *"]) });
  refused({ mode: V("bounded") });
  refused({ manifest: V({ allow: ["x"] }) });
  for (const key of ["baseUrl", "deny", "mode", "manifest", "hooks", "model", "provider"]) refused({ [key]: { state: "unreadable" } });
  for (const gone of ["ignore_user_config", "model", "provider"]) refused({}, OWN_PARAMS.filter((name) => name !== gone));
  refused({}, null);
});

test("always allow: readHermesConfig reads the plain value, and tells missing from unreadable", async () => {
  const fake = (error, stdout, stderr = "") => (file, args, options, callback) => {
    fake.seen = { file, args, options };
    callback(error, stdout, stderr);
  };
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(null, '["a"]\n') }), V(["a"]));
  assert.deepEqual(fake.seen.args, ["config", "get", "k", "--json"]);
  assert.equal(fake.seen.options.timeout, 10000);
  assert.equal(fake.seen.options.shell, undefined);
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(null, "") }), MISSING);
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(null, "null") }), MISSING);
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(Object.assign(new Error("x"), { code: 1 }), "", "Config key not set: k") }), MISSING);
  // Any other failure is not "missing": a stricter setting could be behind it.
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(Object.assign(new Error("x"), { code: 1 }), "", "broken file") }), { state: "unreadable" });
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(Object.assign(new Error("x"), { code: "ENOENT" }), "") }), { state: "unreadable" });
  assert.deepEqual(await readHermesConfig({ hermesPath: "/h", env: {}, key: "k", run: fake(null, "not json") }), { state: "unreadable" });
});

test("always allow: no entry that can cover a computer step -> the session is created as before", async () => {
  for (const table of [{}, { "command_allowlist": V(["git status", "podman *"]) }, { "command_allowlist": { state: "unreadable" } }, { "command_allowlist": V("cua:click:background") }]) {
    const calls = [];
    const r = await launch({ ...COMPUTER, script: { describeParams: OWN_PARAMS, onSubmit: ({ emit }) => complete(emit) }, deps: { readConfig: fakeConfig(table, calls) } });
    try {
      assert.equal(await r.exited, 0);
      const params = r.gateway.callsOf("session.create")[0].params;
      assert.equal(params.ignore_user_config, undefined);
      assert.equal(params.model, undefined);
      assert.equal(params.provider, undefined);
      assert.deepEqual(calls, ["command_allowlist"], "nothing else is read");
    } finally {
      await r.cleanup();
    }
  }
});

test("always allow: a saved entry -> the session gets the person's own model and provider, and nothing private is shown", async () => {
  for (const entry of ["cua:click:background", "cua:*:*", "*", "cu*"]) {
    const r = await launch({
      ...COMPUTER,
      script: { describeParams: OWN_PARAMS, onSubmit: ({ emit }) => complete(emit) },
      deps: { readConfig: fakeConfig({ ...GOOD_TABLE, "command_allowlist": V([entry]) }) }
    });
    try {
      assert.equal(await r.exited, 0, entry);
      const params = r.gateway.callsOf("session.create")[0].params;
      assert.equal(params.ignore_user_config, true);
      assert.equal(params.model, SECRET_MODEL);
      assert.equal(params.provider, "anthropic");
      assert.equal(params.toolsets[0], "computer_use");
      const seen = JSON.stringify(r.out);
      assert.ok(!seen.includes(entry === "*" ? "\"*\"" : entry) && !seen.includes(SECRET_ENTRY), "no entry text in any event");
      assert.ok(!seen.includes(FAKE_SECRET), "no secret");
    } finally {
      await r.cleanup();
    }
  }
});

test("always allow: web and talk tasks never read the config", async () => {
  for (const access of ["web", "talk"]) {
    const calls = [];
    const r = await launch({ access, script: { describeParams: OWN_PARAMS, onSubmit: ({ emit }) => complete(emit) }, deps: { readConfig: fakeConfig(GOOD_TABLE, calls) } });
    try {
      assert.equal(await r.exited, 0, access);
      assert.deepEqual(calls, []);
      assert.equal(r.gateway.callsOf("session.create")[0].params.ignore_user_config, undefined);
    } finally {
      await r.cleanup();
    }
  }
});

test("always allow: when its own settings would lose something, one sentence and no session at all", async () => {
  const cases = [
    ["provider auto", { ...GOOD_TABLE, "model.provider": V("auto") }, OWN_PARAMS],
    ["provider custom", { ...GOOD_TABLE, "model.provider": V("custom") }, OWN_PARAMS],
    ["a base address", { ...GOOD_TABLE, "model.base_url": V("http://localhost:1/v1") }, OWN_PARAMS],
    ["a deny list", { ...GOOD_TABLE, "approvals.deny": V(["rm *"]) }, OWN_PARAMS],
    ["a bounded mode", { ...GOOD_TABLE, "computer_use.permission_mode": V("bounded") }, OWN_PARAMS],
    ["a manifest", { ...GOOD_TABLE, "computer_use.capability_manifest": V("/x/y.json") }, OWN_PARAMS],
    ["no model", { "command_allowlist": V([SECRET_ENTRY]) }, OWN_PARAMS],
    ["parameter missing", GOOD_TABLE, OWN_PARAMS.filter((name) => name !== "ignore_user_config")]
  ];
  for (const [name, table, describeParams] of cases) {
    const r = await launch({ ...COMPUTER, script: { describeParams }, deps: { readConfig: fakeConfig(table) } });
    try {
      assert.equal(await r.exited, 1, name);
      assert.deepEqual(r.errors(), [SAYING], name);
      assert.equal(r.gateway.callsOf("session.create").length, 0, name);
      assert.equal(r.gateway.callsOf("prompt.submit").length, 0, name);
      assert.ok(!JSON.stringify(r.out).includes(SECRET_ENTRY), name);
    } finally {
      await r.cleanup();
    }
  }
});

test("always allow: the retry of a slow session.create keeps the same parameters and request number", async () => {
  let first = true;
  const r = await launch({
    ...COMPUTER,
    script: { describeParams: OWN_PARAMS, createSilent: () => (first ? ((first = false), true) : false), onSubmit: ({ emit }) => complete(emit) },
    deps: { readConfig: fakeConfig(GOOD_TABLE), createTimeoutMs: 300 }
  });
  try {
    assert.equal(await r.exited, 0);
    const creates = r.gateway.callsOf("session.create");
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[1].params, creates[0].params);
    assert.equal(creates[1].params.ignore_user_config, true);
  } finally {
    await r.cleanup();
  }
});

test("always allow: the brake still stops a step that was not asked about, even with its own settings", async () => {
  const r = await launch({
    ...COMPUTER,
    script: {
      describeParams: OWN_PARAMS,
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "click" });
        toolDone(emit, "c1", "computer_use", JSON.stringify({ ok: true }));
        complete(emit);
      }
    },
    deps: { readConfig: fakeConfig(GOOD_TABLE) }
  });
  try {
    assert.equal(await r.exited, 1);
    assert.equal(r.errors()[0], "Hermes acted without asking first, so Agent OS stopped it.");
    assert.equal(r.gateway.callsOf("session.create")[0].params.ignore_user_config, true);
  } finally {
    await r.cleanup();
  }
});

test("always allow: Stop during the reads ends the task before any session", async () => {
  for (const slowKey of ["command_allowlist", "model.default"]) {
    const never = new Promise(() => {});
    const r = await launch({
      ...COMPUTER,
      script: { describeParams: OWN_PARAMS },
      deps: { readConfig: async (key) => (key === slowKey ? never : GOOD_TABLE[key] ?? MISSING) }
    });
    try {
      await sleep(150);
      r.controller.requestStop();
      assert.equal(await r.exited, 130, slowKey);
      assert.equal(r.gateway.callsOf("session.create").length, 0, slowKey);
      assert.equal(r.gateway.callsOf("prompt.submit").length, 0, slowKey);
    } finally {
      await r.cleanup();
    }
  }
});

test("always allow: with the fake hermes program, the default reader finds nothing readable and the task goes on as before", async () => {
  const r = await launch({ ...COMPUTER, script: { describeParams: OWN_PARAMS, onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await r.exited, 0);
    assert.equal(r.gateway.callsOf("session.create")[0].params.ignore_user_config, undefined);
  } finally {
    await r.cleanup();
  }
});

// ---- full access: the web, files, commands and the screen together ----------------------------------------------------

const SAFARI_PID = 300;
const TERM_PID = 400;
const fullPsComm = async (pid) =>
  pid === SAFARI_PID ? "/Applications/Safari.app/Contents/MacOS/Safari" : pid === TERM_PID ? "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access" : psComm(pid);
const FULL = { access: "full", apps: [], deps: { psComm: fullPsComm, home: "/Users/someone", windowPlaces: async () => [{ id: 7, pid: SAFARI_PID, x: 10, y: 20, width: 200, height: 350 }] } };
const seen = (app, pid) => JSON.stringify({ target: { pid, window_id: 7, app, title: "t" }, windows: [] });

test("full: the session gets every tool group, the tools check accepts them, and the answer comes back", async () => {
  const r = await launch({ ...FULL, script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "ls ~/Desktop" }); toolDone(emit, "c1", "terminal", "ok"); toolStart(emit, "c2", "web_search"); toolDone(emit, "c2", "web_search", "ok"); complete(emit); } } });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.gateway.callsOf("session.create")[0].params.toolsets, TOOL_GROUPS.full);
    assert.deepEqual(r.out.find((o) => o.type === "tools").names, Object.values(FULL_TOOLS).flat().sort());
    assert.equal(r.out.some((o) => o.type === "programs"), false, "nothing still runs");
  } finally {
    await r.cleanup();
  }
});

test("full: an extra tool group (a browser, an mcp server) or a server named like a group stops it before any text", async () => {
  for (const [info, text] of [
    [{ tools: { ...FULL_TOOLS, browser: ["browser_navigate"] }, mcp_servers: [] }, /browser_navigate/],
    [{ tools: { ...FULL_TOOLS, "mcp-github": ["mcp__github__x"] }, mcp_servers: [] }, /mcp-github/],
    [{ tools: FULL_TOOLS, mcp_servers: ["terminal"] }, /same name as this tool group/],
    [{ tools: FULL_TOOLS, mcp_servers: [], yolo: true }, /act without asking/]
  ]) {
    const r = await launch({ ...FULL, script: { info: () => info } });
    try {
      assert.equal(await r.exited, 1);
      assert.match(r.errors()[0], text);
      assert.equal(r.gateway.callsOf("prompt.submit").length, 0);
    } finally {
      await r.cleanup();
    }
  }
});

test("full: a tool outside the list stops the task, also one wrapped in tool_call", async () => {
  for (const start of [(emit) => toolStart(emit, "c1", "browser_navigate"), (emit) => toolStart(emit, "c1", "tool_call", { name: "send_message" })]) {
    const r = await launch({ ...FULL, script: { onSubmit: ({ emit }) => start(emit) } });
    try {
      assert.equal(await r.exited, 1);
      assert.match(r.errors()[0], /not allowed/);
    } finally {
      await r.cleanup();
    }
  }
});

test("full: any app may be looked at, the whole screen too; a refused app stops it, however it is named", async () => {
  const ok = await launch({
    ...FULL,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", scope: "screen" });
        toolDone(emit, "c1", "computer_use", JSON.stringify({ windows: [{ pid: TERM_PID, app: "Keychain Access" }, { pid: SAFARI_PID, app: "Safari" }] }));
        toolStart(emit, "c2", "computer_use", { action: "capture", app: "Safari" });
        toolDone(emit, "c2", "computer_use", seen("Safari", SAFARI_PID));
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await ok.exited, 0, "seeing Keychain Access in a list of windows is not a violation");
  } finally {
    await ok.cleanup();
  }
  for (const args of [{ action: "capture", app: "Keychain Access" }, { action: "capture", pid: TERM_PID }, { action: "capture", app: "1Password" }]) {
    const r = await launch({ ...FULL, script: { onSubmit: ({ emit }) => toolStart(emit, "c1", "computer_use", args) } });
    try {
      assert.equal(await r.exited, 1);
      assert.match(r.errors()[0], /Agent OS never lets a helper use .*Agent OS stopped it/);
    } finally {
      await r.cleanup();
    }
  }
  const late = await launch({
    ...FULL,
    script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "computer_use", { action: "list_windows" }); toolDone(emit, "c1", "computer_use", seen("Keychain Access", TERM_PID)); } }
  });
  try {
    assert.equal(await late.exited, 1, "a result that names a refused app's window");
    assert.match(late.errors()[0], /never lets a helper use Keychain Access/);
  } finally {
    await late.cleanup();
  }
});

test("full: screen questions are answered by app: an allowed one Yes, a refused or unknown one No, a dangerous command No and the task goes on", async () => {
  const r = await launch({
    ...FULL,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Safari" });
        toolDone(emit, "c1", "computer_use", seen("Safari", SAFARI_PID));
        toolStart(emit, "c2", "computer_use", { action: "click" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click element #9 [FOREGROUND]" });
        toolDone(emit, "c2", "computer_use", "ok");
        toolStart(emit, "c3", "computer_use", { action: "focus_app" });
        emit("approval.request", { prompt_id: "p2", command: "computer_use: focus 'Keychain Access' (raise)" });
        toolDone(emit, "c3", "computer_use", "refused", true);
        toolStart(emit, "c4", "terminal", { command: "rm -rf build" });
        emit("approval.request", { prompt_id: "p3", command: "rm -rf build" });
        toolDone(emit, "c4", "terminal", "refused", true);
        complete(emit);
      }
    }
  });
  try {
    // The person is asked about the dangerous command (changed: it used to be refused at once); this test says No.
    await waitFor(() => r.out.some((o) => o.type === "ask"));
    assert.equal(r.controller.answer({ type: "answer", id: r.out.find((o) => o.type === "ask").id, allow: false }), true);
    assert.equal(await r.exited, 0, "no brake for steps Hermes's own settings allow, and a No never ends the task");
    assert.deepEqual(r.responses(), ["once", "deny", "deny"]);
    const dangerous = r.out.filter((o) => o.type === "approval").pop();
    assert.equal(dangerous.allowed, false);
    assert.match(dangerous.why, /the person was asked and did not say Yes/);
  } finally {
    await r.cleanup();
  }
});

test("full: an action with no known window is denied; the program decides, not the name", async () => {
  const r = await launch({
    ...FULL,
    script: {
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "click" });
        emit("approval.request", { prompt_id: "p0", command: "computer_use: click element #1" });
        toolDone(emit, "c0", "computer_use", "refused", true);
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.responses(), ["deny"]);
  } finally {
    await r.cleanup();
  }
  const d = (over) => decideApproval({ access: "full", command: "computer_use: click element #9", openCount: 1, target: { pid: SAFARI_PID, windowId: 7, app: "Safari" }, appAllowed: createOpenChecker({ psComm: fullPsComm, platform: "darwin" }).usable, ...over });
  assert.equal((await d()).allow, true);
  assert.equal((await d({ target: { pid: TERM_PID, windowId: 7, app: "Safari" } })).allow, false);
  assert.equal((await d({ target: { pid: 999, windowId: 7, app: "Safari" } })).allow, false, "an unreadable program is unknown");
  assert.equal((await d({ openArgs: { app: "Keychain Access" } })).allow, false);
  assert.equal((await d({ stopping: true })).allow, false);
  assert.equal((await d({ command: "rm -rf /" })).dangerous, true);
  assert.equal((await decideApproval({ access: "computer", command: "rm -rf /", appAllowed: checker() })).allow, false);
});

test("full: a secret place stops the task before the tool runs", async () => {
  const r = await launch({ ...FULL, script: { onSubmit: ({ emit }) => toolStart(emit, "c1", "terminal", { command: "cat ~/.ssh/id_ed25519" }) } });
  try {
    assert.equal(await r.exited, 1);
    assert.match(r.errors()[0], /place that holds keys or passwords \(~\/\.ssh\)\. Agent OS stopped it\./);
    assert.equal(r.out.some((o) => o.type === "tool"), false);
  } finally {
    await r.cleanup();
  }
});

test("secretPlace: keys, keychains, browser logins, .env and Agent OS's own folder; ordinary things pass", () => {
  const ctx = { home: "/Users/someone", agentOsHome: "/Users/someone/Library/Application Support/Agent OS", cwd: "/Users/someone/projects/x" };
  const hit = (tool, args) => secretPlace(tool, args, ctx);
  for (const [tool, args, name] of [
    ["read_file", { path: "~/.ssh/id_rsa" }, "~/.ssh"],
    ["read_file", { path: "$HOME/.aws/credentials" }, "~/.aws"],
    ["read_file", { path: "${HOME}/.gnupg/pubring.kbx" }, "~/.gnupg"],
    ["read_file", { path: "../../.kube/config" }, "~/.kube"],
    ["read_file", { path: "/USERS/SOMEONE/.SSH/id_rsa" }, "~/.ssh"],
    ["write_file", { path: "/Users/someone/.netrc", content: "x" }, "~/.netrc"],
    ["search_files", { path: "~/.config/gh", pattern: "token" }, "~/.config/gh"],
    ["vision_analyze", { image_path: "~/Library/Keychains/login.keychain-db" }, "the keychains"],
    ["read_file", { path: "~/Library/Application Support/Google/Chrome/Default/Login Data" }, "browser logins"],
    ["read_file", { path: "~/Library/Application Support/Firefox/Profiles/a/logins.json" }, "browser logins"],
    ["read_file", { path: "vault.kdbx" }, "a password database"],
    ["read_file", { path: ".env" }, ".env file"],
    ["read_file", { path: "app/.env.production" }, ".env file"],
    ["read_file", { path: "~/Library/Application Support/Agent OS/config/x.json" }, "Agent OS's data folder"],
    ["read_file", { path: "~/.hermes/auth.json" }, "Hermes's sign-in file"],
    ["read_file", { path: "~/.claude.json" }, "Claude's settings with keys"],
    ["read_file", { path: "~/.codex/auth.json" }, "Codex's sign-in file"],
    ["patch", { patch: "*** Update File: ~/.aws/config\n@@" }, "~/.aws"],
    ["terminal", { command: "cat ~/.ssh/id_ed25519" }, "~/.ssh"],
    ["terminal", { command: "ls $HOME/.aws" }, "~/.aws"],
    ["terminal", { command: "cat ${HOME}/.docker/config.json" }, "~/.docker/config.json"],
    ["terminal", { command: "cp /Users/someone/.netrc /tmp/n" }, "~/.netrc"],
    ["execute_code", { code: "open('/Users/someone/.gnupg/x')" }, "~/.gnupg"],
    ["process_manage", { command: "tar c ~/.kube" }, "~/.kube"],
    ["terminal", { command: "security find-generic-password -s foo -w" }, "the keychain"],
    ["terminal", { command: "security dump-keychain -d" }, "the keychain"],
    ["terminal", { command: "cat .env" }, ".env file"],
    ["terminal", { command: 'ls "$HOME/Library/Application Support/Agent OS"' }, "Agent OS's data folder"],
    ["tool_call", { name: "read_file", arguments: { path: "~/.ssh/id_rsa" } }, "~/.ssh"]
  ]) {
    assert.equal(hit(tool, args), name, `${tool} ${JSON.stringify(args)}`);
  }
  for (const [tool, args] of [
    ["terminal", { command: "ls ~/Desktop" }],
    ["terminal", { command: "grep -r env ~/projects/x" }],
    ["terminal", { command: "cat environment.md" }],
    ["terminal", { command: "node server.js" }],
    ["terminal", { command: "cat ~/.ssh/config" }],
    ["terminal", { command: "cat .env.example" }],
    ["read_file", { path: "my.environment.txt" }],
    ["read_file", { path: "~/.ssh/known_hosts" }],
    ["read_file", { path: "~/.ssh/config" }],
    ["read_file", { path: ".env.example" }],
    ["read_file", { path: "~/Desktop/cookies" }],
    ["read_file", { path: "~/.sshfoo/x" }],
    ["read_file", { path: "https://example.com/.ssh/id_rsa" }],
    ["web_search", { query: "~/.ssh" }],
    ["tool_call", { name: "read_file", arguments: { path: "notes.txt" } }]
  ]) {
    assert.equal(hit(tool, args), "", `${tool} ${JSON.stringify(args)}`);
  }
});

test("full: a command that is still running when the task ends is reported, not stopped; a failed list says so", async () => {
  const running = await launch({ ...FULL, script: { processes: [{ session_id: "p1", command: `npm run dev -- --port 3000 ${"x".repeat(80)}`, status: "running" }], onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await running.exited, 0);
    const note = running.out.find((o) => o.type === "programs");
    assert.equal(note.checked, true);
    assert.ok(note.command.length <= 60 && note.command.startsWith("npm run dev"));
    assert.equal(running.gateway.callsOf("process.stop").length, 0, "left running on purpose");
    assert.ok(running.types().indexOf("programs") < running.types().indexOf("result"));
  } finally {
    await running.cleanup();
  }
  const unknown = await launch({ ...FULL, script: { processList: "missing", onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await unknown.exited, 0, "the answer is still delivered");
    assert.deepEqual(unknown.out.find((o) => o.type === "programs"), { type: "programs", checked: false, why: "code -32601" });
  } finally {
    await unknown.cleanup();
  }
  const plan = await hermes.buildTaskRun({ taskId: "t", task: "x", access: "full", apps: [], detected: { path: "/h" }, runDir: "/tmp" });
  assert.equal(plan.parseLine(JSON.stringify({ type: "programs", checked: true, command: "npm run dev" }), "stdout")[0].data.leftover, "npm run dev");
  assert.equal(plan.parseLine(JSON.stringify({ type: "programs", checked: false }), "stdout")[0].data.leftoverUnchecked, true);
});

test("full: Stop ends the commands too; the end is confirmed only when none is listed as running", async () => {
  const stopIt = async (script, access = "full") => {
    const r = await launch({ ...FULL, access, script: { processes: [{ session_id: "p1", command: "sleep 999", status: "running" }], ...script, onSubmit: () => {} } });
    await waitFor(() => r.gateway.callsOf("prompt.submit").length > 0);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    const stopped = r.out.find((o) => o.type === "stopped");
    const calls = r.gateway.calls.map((c) => c.method);
    await r.cleanup();
    return { stopped, calls };
  };
  const good = await stopIt({});
  assert.equal(good.stopped.ended, true);
  assert.ok(good.calls.indexOf("process.stop") > good.calls.indexOf("session.interrupt"), "after the turn ended");
  assert.ok(good.calls.includes("process.list"));
  assert.equal((await stopIt({ processStop: "fails" })).stopped.ended, false, "still running");
  assert.equal((await stopIt({ processStop: "missing" })).stopped.ended, false, "unknown to this Hermes");
  assert.equal((await stopIt({ processList: "missing" })).stopped.ended, false);
  const other = await stopIt({}, "web");
  assert.equal(other.stopped.ended, true);
  assert.ok(!other.calls.some((method) => method.startsWith("process.")), "other kinds of task: no extra calls");
});

test("full: apps that were named are opened first; the lists, prompt and plan are made for it", async () => {
  const r = await launch({ ...FULL, apps: [{ name: "Safari", path: "/Applications/Safari.app" }], script: { onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.opened, ["/Applications/Safari.app"]);
  } finally {
    await r.cleanup();
  }
  assert.deepEqual(checkSwitchedOn("full", { tools: FULL_TOOLS, mcp_servers: [] }).names, Object.values(FULL_TOOLS).flat().sort());
  assert.equal(checkSwitchedOn("full", { tools: {} }).problem, "empty");
  const prompt = taskPrompt({ task: "Tidy up", access: "full", apps: [] });
  for (const part of [/web, files, commands and the screen/, /file or a command before the screen/, /which files you changed and which web pages/, /exactly that/, /keychains, password stores, \.env files, SSH keys, tokens or browser logins/, /Never touch Agent OS itself/, /never answer a question that Agent OS asks/, /background unless the task asks/, /Never upload, paste or send the content/, /the app you need/, /Checked:/]) assert.match(prompt, part);
  assert.match(taskPrompt({ task: "x", access: "full", apps: [CALC] }), /These apps were opened for you: Calculator\./);
  const plan = await hermes.buildTaskRun({ taskId: "t", task: "x", access: "full", apps: [], detected: { path: "/h" }, runDir: "/tmp/rundir" });
  const job = JSON.parse(plan.stdin);
  assert.deepEqual(job.toolsets, TOOL_GROUPS.full);
  assert.equal(job.budgetSeconds, 1800);
  assert.equal(plan.timeoutMs, 30 * 60 * 1000);
  // A full task works in its own empty folder, not the home folder; the prompt names the home folder.
  assert.equal(job.cwd, "/tmp/rundir");
  assert.equal(plan.cwd, "/tmp/rundir");
  assert.ok(job.prompt.includes(`The person's home folder is ${(await import("node:os")).homedir()}.`));
  assert.ok(!taskPrompt({ task: "x", access: "web", apps: [] }).includes("home folder"));
  assert.ok(job.agentOsHome);
  assert.ok(!JSON.stringify(TOOL_GROUPS.full).match(/browser|memory|cron|messag|delegate|mcp/));
  assert.equal((await hermes.buildTaskRun({ taskId: "t", task: "x", access: "web", apps: [], detected: { path: "/h" }, runDir: "/tmp/rundir" })).timeoutMs, 600000);
});

test("taskPrompt full: a refused command is said to be a fixed rule, and quitting an app uses its own Quit command", () => {
  const full = taskPrompt({ task: "Tidy up", access: "full", apps: [CALC] });
  assert.ok(full.includes("If a command is refused, Agent OS refused it by a fixed rule, not the person. Say it like that, and do not try to reach the same thing another way."));
  assert.ok(full.includes("To quit an app, use its own Quit command on the screen (Cmd+Q in that app), not a script."));
  // only for full: the other kinds do not get these lines
  for (const access of ["talk", "web", "computer"]) {
    assert.ok(!taskPrompt({ task: "x", access, apps: [CALC] }).includes("refused it by a fixed rule"));
  }
});
