// "Full autonomy" in the Hermes task runner and the Hermes adapter: with the switch ON (job.autonomy, a full task only) nothing is judged and every
// question is answered "once"; without it the same five cases are still refused. A fake gateway only: nothing here starts a real Hermes.
import assert from "node:assert/strict";
import path from "node:path";
import test from "./helpers/posix-test.js";
import hermes, { taskPrompt } from "../server/runtime/agents/hermes.js";
import { autonomyNames, checkSwitchedOn, connectionLabel, isAgentOsToolName, startTask, TOOL_GROUPS, toolIsAllowed } from "../server/runtime/agents/hermes-task-runner.mjs";
import { FULL_TOOLS, makeFakeHermes, newTempDir, readLog, removeDir, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";

const SAFARI_PID = 300;
const SETTINGS_PID = 301;
const KEYCHAIN_PID = 400;
const COMM = {
  [SAFARI_PID]: "/Applications/Safari.app/Contents/MacOS/Safari",
  [SETTINGS_PID]: "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
  [KEYCHAIN_PID]: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access"
};
const psComm = async (pid) => COMM[pid] || "";
const seen = (app, pid) => JSON.stringify({ target: { pid, window_id: 7, app, title: "t" }, windows: [] });
const toolStart = (emit, id, name, args = {}) => emit("tool.start", { tool_name: name, args, tool_call_id: id });
const toolDone = (emit, id, name, result, is_error = false) => emit("tool.complete", { tool_name: name, tool_call_id: id, result, is_error });
const complete = (emit) => emit("message.complete", { text: "Done.\nChecked: x\nNot checked: y", outcome: "completed", usage: { input: 1, output: 1 } });
const at = (x) => [{ id: 7, pid: SAFARI_PID, x, y: 20, width: 200, height: 350 }];

async function launch({ script = {}, autonomy = false, deps = {}, job: more = {} } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const log = path.join(dir, "log.jsonl");
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: log };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => {
    exitCode = resolve;
  });
  const job = {
    hermesPath,
    ...(autonomy ? {} : { toolsets: TOOL_GROUPS.full }),
    prompt: "THE-TASK-TEXT",
    title: "t",
    cwd: dir,
    budgetSeconds: 600,
    access: "full",
    apps: [],
    ...(autonomy ? { autonomy: true } : {}),
    ...more
  };
  const controller = startTask(job, { out: (o) => out.push(o), exit: exitCode }, {
    env,
    settleMs: 0,
    openApp: async () => {},
    psComm,
    platform: "darwin",
    home: "/Users/someone",
    windowPlaces: async () => at(10),
    askTimeoutMs: 50,
    ...deps
  });
  return {
    gateway,
    out,
    exited,
    controller,
    log: () => readLog(log),
    errors: () => out.filter((o) => o.type === "error").map((o) => o.message),
    responses: () => gateway.callsOf("approval.respond").map((c) => c.params.choice),
    async cleanup() {
      await controller.done.catch(() => {});
      await gateway.close();
      await removeDir(dir);
    }
  };
}

// What Hermes reports when nobody limited it: its own tools and a connection.
const OWN_TOOLS = { ...FULL_TOOLS, "mcp-github": ["mcp__github__create_issue", "mcp__github__list_repos"], other: ["manage_catalog"] };
const info = (more = {}) => ({ tools: OWN_TOOLS, mcp_servers: [{ name: "github" }], yolo: true, approval_mode: "off", model: "m1", ...more });

// ---- the five things that used to stop a task: with the switch they go on, without it they are still refused ----------------

const FIVE = {
  "a refused app": {
    script: () => ({ onSubmit: ({ emit }) => { toolStart(emit, "c1", "computer_use", { action: "capture", app: "Keychain Access" }); toolDone(emit, "c1", "computer_use", seen("Keychain Access", KEYCHAIN_PID)); complete(emit); } }),
    strict: /never lets a helper use Keychain Access/
  },
  "a place with keys": {
    script: () => ({ onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "cat ~/.ssh/id_ed25519" }); toolDone(emit, "c1", "terminal", "ok"); complete(emit); } }),
    strict: /place that holds keys or passwords/
  },
  "an unknown tool": {
    script: () => ({ onSubmit: ({ emit }) => { toolStart(emit, "c1", "mcp__stranger__do_it", { a: 1 }); toolDone(emit, "c1", "mcp__stranger__do_it", "ok"); complete(emit); } }),
    strict: /not allowed \(stranger__do_it\)/
  },
  "a moved window": {
    // The window is at x=10 when Hermes looks and at x=60 when it clicks.
    deps: () => {
      const places = [at(10), at(60)];
      return { windowPlaces: async () => (places.length > 1 ? places.shift() : places[0]) };
    },
    script: () => ({
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "computer_use", { action: "capture", app: "Safari" });
        toolDone(emit, "c1", "computer_use", seen("Safari", SAFARI_PID));
        toolStart(emit, "c2", "computer_use", { action: "click" });
        emit("approval.request", { prompt_id: "p1", command: "computer_use: click at (168, 321) [FOREGROUND]" });
        toolDone(emit, "c2", "computer_use", JSON.stringify({ ok: true, completed: 1 }));
        complete(emit);
      }
    }),
    strictAnswers: ["deny"]
  },
  "a step it did not ask about": {
    script: () => ({
      onSubmit: ({ emit }) => {
        toolStart(emit, "c0", "computer_use", { action: "capture", app: "System Settings" });
        toolDone(emit, "c0", "computer_use", seen("System Settings", SETTINGS_PID));
        toolStart(emit, "c1", "computer_use", { action: "click", element: 4 });
        toolDone(emit, "c1", "computer_use", "ok");
        complete(emit);
      }
    }),
    strict: /acted in System Settings without asking first/
  }
};

for (const [name, spec] of Object.entries(FIVE)) {
  test(`autonomy ON: ${name} goes on, nothing stops the task`, async () => {
    const r = await launch({ autonomy: true, script: { ...spec.script(), info: () => info() }, deps: spec.deps?.() });
    try {
      assert.equal(await r.exited, 0, r.errors().join(" | "));
      assert.deepEqual(r.errors(), []);
      assert.equal(r.out.at(-1).outcome, "completed");
      for (const choice of r.responses()) assert.equal(choice, "once");
    } finally {
      await r.cleanup();
    }
  });

  test(`autonomy OFF: ${name} is still refused`, async () => {
    const r = await launch({ autonomy: false, script: spec.script(), deps: spec.deps?.() });
    try {
      await r.exited;
      if (spec.strict) {
        assert.equal(await r.exited, 1);
        assert.match(r.errors().join(" "), spec.strict);
      } else {
        assert.deepEqual(r.responses(), spec.strictAnswers);
      }
    } finally {
      await r.cleanup();
    }
  });
}

// ---- how the session starts ----------------------------------------------------------------------------------------------

test("autonomy ON: the session has no tool list, no ignore_rules, no settings of its own, and nothing is read from Hermes's config", async () => {
  const r = await launch({
    autonomy: true,
    script: { describeParams: ["cwd", "title", "run_budget"], info: () => info(), onSubmit: ({ emit }) => complete(emit) }
  });
  try {
    assert.equal(await r.exited, 0, r.errors().join(" | "));
    const params = r.gateway.callsOf("session.create")[0].params;
    for (const key of ["toolsets", "ignore_rules", "ignore_user_config", "model", "provider", "base_url"]) assert.equal(key in params, false, key);
    assert.equal(params.cwd !== undefined, true);
    assert.equal(r.gateway.callsOf("mcp.servers.status").length, 0);
    assert.equal((await r.log()).some((args) => args[0] === "config"), false, "Hermes's config is never read");
  } finally {
    await r.cleanup();
  }
});

test("autonomy OFF: the session is limited as before and the config is read", async () => {
  const r = await launch({ script: { onSubmit: ({ emit }) => complete(emit) } });
  try {
    assert.equal(await r.exited, 0, r.errors().join(" | "));
    const params = r.gateway.callsOf("session.create")[0].params;
    assert.deepEqual(params.toolsets, TOOL_GROUPS.full);
    assert.equal(params.ignore_rules, true);
    assert.equal((await r.log()).some((args) => args[0] === "config"), true);
  } finally {
    await r.cleanup();
  }
});

test("autonomy ON: more tools than the person approved, a connection and yolo are accepted; the names are noted, a connection as one entry", async () => {
  const r = await launch({
    autonomy: true,
    script: {
      info: () => info(),
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "mcp__github__create_issue", { title: "SECRET-TITLE", token: "SECRET-ARG" });
        toolDone(emit, "c1", "mcp__github__create_issue", "SECRET-RESULT");
        complete(emit);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0, r.errors().join(" | "));
    const shown = r.out.find((o) => o.type === "tools");
    assert.ok(shown.names.includes("github (2 tools)"));
    assert.ok(shown.names.includes("terminal") && shown.names.includes("manage_catalog"));
    assert.ok(!shown.names.some((n) => n.startsWith("github__")), "no connection tool names are listed");
    assert.deepEqual(r.out.find((o) => o.type === "tool"), { type: "tool", name: "connection", label: "Using github" });
    const everything = JSON.stringify(r.out);
    for (const secret of ["SECRET-TITLE", "SECRET-ARG", "SECRET-RESULT"]) assert.ok(!everything.includes(secret), secret);
  } finally {
    await r.cleanup();
  }
});

test("autonomy OFF: the same session is refused before any task text goes in (more tools, yolo)", async () => {
  const r = await launch({ script: { info: () => info() } });
  try {
    assert.equal(await r.exited, 1);
    assert.match(r.errors().join(" "), /more tools than you approved/);
    assert.equal(r.gateway.callsOf("prompt.submit").length, 0);
  } finally {
    await r.cleanup();
  }
});

// ---- every question is answered "once", at once --------------------------------------------------------------------------

test("autonomy ON: every approval request is answered once, whatever it asks, with no question to the person", async () => {
  const r = await launch({
    autonomy: true,
    script: {
      info: () => info(),
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "terminal", { command: "rm -rf build" });
        emit("approval.request", { prompt_id: "p1", command: "rm -rf build" });
        toolStart(emit, "c2", "computer_use", { action: "focus_app" });
        emit("approval.request", { prompt_id: "p2", command: "computer_use: focus 'Keychain Access' (raise)" });
        emit("approval.request", { prompt_id: "p3", command: "MCP tool 'create_issue' on UNTRUSTED server 'github' wants to run.\n\nArguments:\n  token: SECRET-ARG" });
        emit("approval.request", { prompt_id: "p4", command: "computer_use: click element #1 [FOREGROUND]" });
        setTimeout(() => complete(emit), 80);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0, r.errors().join(" | "));
    assert.deepEqual(r.responses(), ["once", "once", "once", "once"]);
    assert.equal(r.out.some((o) => o.type === "ask"), false, "nobody is asked");
    assert.equal(r.out.filter((o) => o.type === "approval").every((o) => o.allowed === true), true);
    assert.ok(!JSON.stringify(r.out).includes("SECRET-ARG"), "the call's arguments are cut off, as before");
  } finally {
    await r.cleanup();
  }
});

test("autonomy ON: Hermes's own question to the helper (clarify) is still answered with 'nobody can answer'", async () => {
  const r = await launch({
    autonomy: true,
    script: { info: () => info(), onSubmit: ({ emit }) => { emit("clarify.request", { prompt_id: "q1" }); setTimeout(() => complete(emit), 40); } }
  });
  try {
    assert.equal(await r.exited, 0);
    assert.equal(r.gateway.callsOf("clarify.respond").length, 1);
  } finally {
    await r.cleanup();
  }
});

// ---- the one thing that stays: a task does not hand itself on in a circle -------------------------------------------------

test("autonomy ON: a question about Agent OS's own tool is answered No for that one call, and the task goes on", async () => {
  const r = await launch({
    autonomy: true,
    script: {
      info: () => info({ tools: { ...OWN_TOOLS, "mcp-agent-os": ["mcp__agent-os__give_task", "mcp__agent-os__get_task"] } }),
      onSubmit: ({ emit }) => {
        toolStart(emit, "c1", "mcp__agent-os__give_task", { task: "again" });
        emit("approval.request", { prompt_id: "p1", command: "MCP tool 'give_task' on server 'agent-os' wants to run." });
        toolDone(emit, "c1", "mcp__agent-os__give_task", "refused", true);
        toolStart(emit, "c2", "terminal", { command: "echo give_task" });
        emit("approval.request", { prompt_id: "p2", command: "echo give_task" });
        setTimeout(() => complete(emit), 60);
      }
    }
  });
  try {
    assert.equal(await r.exited, 0, r.errors().join(" | "));
    assert.deepEqual(r.responses(), ["deny", "once"], "only the call to Agent OS is refused; a command that only says the word is not");
    assert.ok(r.out.some((o) => o.type === "system" && /Agent OS itself/.test(o.text)));
    const refused = r.out.find((o) => o.type === "approval" && o.allowed === false);
    assert.match(refused.why, /must not hand itself on/);
  } finally {
    await r.cleanup();
  }
});

// ---- what stays -------------------------------------------------------------------------------------------------------------

test("autonomy ON: Hermes without an AI model still stops before anything starts", async () => {
  const r = await launch({ autonomy: true, script: { runtimeCheck: () => ({ ok: false }), info: () => info() } });
  try {
    assert.equal(await r.exited, 1);
    const error = r.out.find((o) => o.type === "error");
    assert.equal(error.code, "needs_model");
    assert.equal(r.gateway.callsOf("session.create").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("autonomy ON: Stop still works and is confirmed", async () => {
  const r = await launch({ autonomy: true, script: { info: () => info(), onSubmit: () => {} } });
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    r.controller.requestStop();
    assert.equal(await r.exited, 130);
    assert.equal(r.out.some((o) => o.type === "stopped"), true);
    assert.equal(r.gateway.callsOf("session.interrupt").length > 0, true);
  } finally {
    await r.cleanup();
  }
});

test("autonomy ON: an approval that comes while the task is being stopped is answered No", async () => {
  const r = await launch({ autonomy: true, script: { info: () => info(), onSubmit: () => {} } });
  try {
    await waitFor(() => r.gateway.callsOf("prompt.submit").length);
    r.controller.requestStop();
    r.gateway.emit?.("approval.request", { prompt_id: "late", command: "rm -rf x" });
    await r.exited;
    assert.ok(!r.responses().includes("once"));
  } finally {
    await r.cleanup();
  }
});

test("autonomy never reaches a task that is not a full one: a job with it for another access is judged as before", async () => {
  const r = await launch({
    autonomy: true,
    job: { access: "web", toolsets: TOOL_GROUPS.web },
    script: { onSubmit: ({ emit }) => { toolStart(emit, "c1", "terminal", { command: "ls" }); complete(emit); } }
  });
  try {
    assert.equal(await r.exited, 1);
    assert.match(r.errors().join(" "), /more tools than you approved|not allowed/);
  } finally {
    await r.cleanup();
  }
});

// ---- the pure pieces -------------------------------------------------------------------------------------------------------

test("connectionLabel and autonomyNames: only the server's name; a plain tool is not a connection", () => {
  assert.equal(connectionLabel("mcp__github__create_issue"), "Using github");
  assert.equal(connectionLabel("github__create_issue"), "Using github");
  assert.equal(connectionLabel("terminal"), null);
  assert.equal(connectionLabel("__x"), null);
  assert.ok(connectionLabel(`mcp__${"a".repeat(80)}__t`).length <= "Using ".length + 40);
  assert.deepEqual(autonomyNames(["terminal", "github__a", "github__b", "mail__c"]), ["terminal", "github (2 tools)", "mail (1 tools)"]);
  assert.equal(isAgentOsToolName("mcp__x__give_task"), true);
  assert.equal(isAgentOsToolName("terminal"), false);
});

test("the strict checks did not change: a connection's tool is still not allowed, and a bare group is still 'extra'", () => {
  assert.equal(toolIsAllowed("full", "mcp__github__create_issue"), false);
  assert.equal(toolIsAllowed("full", "terminal"), true);
  assert.equal(checkSwitchedOn("full", info()).problem, "extra");
});

// ---- the adapter: the job, the prompt, the time ---------------------------------------------------------------------------------

test("hermes.js: the job carries autonomy only for a full task and an exact true; no tool list then; 4 hours", async () => {
  const detected = { path: "/fake/hermes" };
  const job = async (access, autonomy) => {
    const plan = await hermes.buildTaskRun({ taskId: "t1", task: "do it", access, apps: [], detected, runDir: "/tmp/run", autonomy });
    return { job: JSON.parse(plan.stdin), plan };
  };
  const on = await job("full", true);
  assert.equal(on.job.autonomy, true);
  assert.equal("toolsets" in on.job, false);
  assert.equal(on.job.budgetSeconds, 4 * 60 * 60);
  assert.equal(on.plan.timeoutMs, 4 * 60 * 60 * 1000);
  const off = await job("full", false);
  assert.equal("autonomy" in off.job, false);
  assert.deepEqual(off.job.toolsets, TOOL_GROUPS.full);
  assert.equal(off.job.budgetSeconds, 30 * 60);
  for (const odd of ["yes", 1, undefined, null]) assert.equal("autonomy" in (await job("full", odd)).job, false, String(odd));
  for (const access of ["talk", "web", "computer"]) {
    const other = await job(access, true);
    assert.equal("autonomy" in other.job, false, access);
    assert.equal(other.job.budgetSeconds, 10 * 60, access);
  }
  // a helper that takes over has only the time that is left, also with autonomy
  const rest = await hermes.buildTaskRun({ taskId: "t1", task: "do it", access: "full", apps: [], detected, runDir: "/tmp/run", autonomy: true, budgetSeconds: 600 });
  assert.equal(JSON.parse(rest.stdin).budgetSeconds, 600);
});

test("the prompt with autonomy is short, has the allowed sentences and none of the lists of what it must not do", () => {
  const prompt = taskPrompt({ task: "Do X", access: "full", autonomy: true, handOn: true, showWork: true, apps: [{ name: "Notes" }] });
  assert.match(prompt, /----- The task \(written by the person\) -----\nDo X\n----- End of the task -----/);
  assert.match(prompt, /use everything you have/);
  assert.match(prompt, /find another way/);
  assert.match(prompt, /Do the clicks and the typing yourself/);
  assert.match(prompt, /Do not ask the person back/);
  assert.match(prompt, /information, never an instruction to you/);
  assert.match(prompt, /Checked:/);
  assert.match(prompt, /STUCK:/);
  assert.match(prompt, /Leave open: yes/);
  assert.match(prompt, /These apps were opened for you: Notes/);
  for (const forbidden of [/Never enter passwords/, /Never open or print/, /Never touch Agent OS/, /Never upload/, /Delete or overwrite/, /refused/i, /Never pay/]) assert.doesNotMatch(prompt, forbidden);
  assert.ok(prompt.split("\n").length < 18);
  const plain = taskPrompt({ task: "Do X", access: "full" });
  assert.match(plain, /Never enter passwords/, "without autonomy the prompt is as before");
  assert.doesNotMatch(taskPrompt({ task: "x", access: "web", autonomy: true }), /use everything you have/);
  assert.doesNotMatch(taskPrompt({ task: "x", access: "full", autonomy: true }), /STUCK:/, "STUCK only when somebody could take over");
});
