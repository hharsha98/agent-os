// A full Hermes task that runs with its own settings (ignore_user_config) is run by Hermes in a worker program of its own
// (`python3 -m agent.managed_worker`), and Hermes answers nothing about its commands. So the runner finds the programs of the task in the
// process list. Fake gateway, fake process list, fake kill: nothing real is started or ended.
import assert from "node:assert/strict";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { startTask, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { makeFakeHermes, newTempDir, removeDir, sleep, startFakeGateway, waitFor } from "./helpers/fake-gateway.js";

const V = (value) => ({ state: "value", value });
const OWN = { command_allowlist: V(["cua:click:background"]), "model.default": V("m1"), "model.provider": V("anthropic") };
const DESCRIBE = ["toolsets", "ignore_rules", "cwd", "title", "run_budget", "ignore_user_config", "model", "provider"];
const T = "Mon Dec 28 10:05:00 2026";
const row = (pid, ppid, command, start = T) => ({ pid, ppid, start, command });
const GW = row(500, 1, "/opt/py/bin/python3 -m hermes_cli gateway run", "Mon Dec 28 08:00:00 2026");
const OLD = row(550, 500, "/opt/py/bin/python3 -m agent.managed_worker", "Mon Dec 28 09:00:00 2026");
const WORKER = row(600, 500, "/opt/py/bin/python3 -m agent.managed_worker");
const SHELL = row(701, 600, "/bin/zsh -lic set +m; __hermes_exit_file=/tmp/x; sleep 71", "Mon Dec 28 10:05:03 2026");
const SLEEP = row(702, 701, "sleep 71", "Mon Dec 28 10:05:03 2026");
const orphan = (r) => ({ ...r, ppid: 1 });

// `world.rows` is what `ps` shows; a test changes it. `kills` records every signal; a signal ends the program unless `world.immune` has its pid.
async function launch({ script = {}, deps = {}, config = OWN, rows = [GW, OLD] } = {}) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway({ describeParams: DESCRIBE, ...script });
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: path.join(dir, "log.jsonl") };
  const world = { rows, kills: [], immune: new Set(), fail: false };
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => { exitCode = resolve; });
  const job = { hermesPath, toolsets: TOOL_GROUPS.full, prompt: "THE-TASK-TEXT", title: "t", cwd: dir, budgetSeconds: 600, access: "full", apps: [] };
  const controller = startTask(job, { out: (o) => out.push(o), exit: exitCode }, {
    env, settleMs: 0, openApp: async () => {}, psComm: async () => "", platform: "darwin", home: "/Users/someone",
    processWithStart: async () => (world.fail ? null : world.rows),
    readConfig: async (key) => config[key] || { state: "missing" },
    terminalLookMs: 15,
    sleep: async () => {},
    kill: (pid, signal) => {
      world.kills.push([pid, signal]);
      if (!world.immune.has(pid)) world.rows = world.rows.filter((r) => r.pid !== pid);
    },
    readStart: async (pid) => {
      const found = world.rows.find((r) => r.pid === pid);
      return found ? { state: "ok", start: found.start } : { state: "gone" };
    },
    windowPlaces: async () => [],
    ...deps
  });
  return {
    out, gateway, controller, exited, world,
    programs: () => out.filter((o) => o.type === "programs"),
    async cleanup() {
      await controller.done.catch(() => {});
      await gateway.close();
      await removeDir(dir);
    }
  };
}

const complete = (emit) => emit("message.complete", { text: "Done.", outcome: "completed", usage: { input: 1, output: 1, model: "m" } });
// The turn: the worker starts, a background command starts, the worker ends and the command goes on (what Hermes really does).
const background = (world, { orphaned = true } = {}) => ({
  onSubmit: async ({ emit }) => {
    world.rows = [GW, OLD, WORKER];
    await sleep(80);
    world.rows = [GW, OLD, WORKER, SHELL, SLEEP];
    await sleep(80);
    world.rows = orphaned ? [GW, OLD, orphan(SHELL), SLEEP] : [GW, OLD];
    complete(emit);
  }
});

// A script whose rows come from the world that the launch makes: the script is built after.
async function run(makeScript, options = {}) {
  const holder = { world: null };
  const script = {};
  script.onSubmit = (ctx) => makeScript(holder.world).onSubmit(ctx);
  const r = await launch({ ...options, script: { ...script, ...(options.script || {}) } });
  holder.world = r.world;
  return r;
}

test("own settings: a background command that outlives the worker is told, as the leaf and its wrapper, and is NOT ended", async () => {
  const r = await run((w) => background(w));
  try {
    assert.equal(await r.exited, 0, JSON.stringify(r.out));
    assert.equal(r.gateway.callsOf("process.list").length, 0, "Hermes is not asked about commands");
    assert.deepEqual(r.programs(), [
      { type: "programs", checked: true, command: "sleep 71", pid: 702, start: SLEEP.start },
      { type: "programs", checked: true, command: "/bin/zsh -lic set +m; __hermes_exit_file=/tmp/x; sleep 71", pid: 701, start: SHELL.start, wrapper: true }
    ]);
    assert.deepEqual(r.world.kills, [], "a command the task may have asked for is left running");
    assert.ok(r.out.findIndex((o) => o.type === "programs") < r.out.findIndex((o) => o.type === "result"));
  } finally {
    await r.cleanup();
  }
});

test("own settings: nothing left after the worker -> no programs line at all", async () => {
  const r = await run((w) => background(w, { orphaned: false }));
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.programs(), []);
  } finally {
    await r.cleanup();
  }
});

test("own settings: two new workers -> programs unchecked 'ambiguous'", async () => {
  const other = row(650, 500, "/opt/py/bin/python3 -m agent.managed_worker --x", "Mon Dec 28 10:05:01 2026");
  const r = await run((w) => ({ onSubmit: async ({ emit }) => { w.rows = [GW, OLD, WORKER, other]; await sleep(80); w.rows = [GW, OLD]; complete(emit); } }));
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.programs(), [{ type: "programs", checked: false, why: "ambiguous" }]);
  } finally {
    await r.cleanup();
  }
});

test("own settings: a worker that was never seen -> 'not seen'; ps that never works -> 'no look'", async () => {
  const none = await run((w) => ({ onSubmit: async ({ emit }) => { await sleep(60); complete(emit); } }));
  try {
    assert.equal(await none.exited, 0);
    assert.deepEqual(none.programs(), [{ type: "programs", checked: false, why: "not seen" }]);
  } finally {
    await none.cleanup();
  }
  const blind = await run((w) => ({ onSubmit: async ({ emit }) => { w.fail = true; await sleep(60); complete(emit); } }), { deps: {} });
  blind.world.fail = true;
  try {
    assert.equal(await blind.exited, 0);
    assert.deepEqual(blind.programs(), [{ type: "programs", checked: false, why: "no look" }]);
  } finally {
    await blind.cleanup();
  }
});

test("own settings: a very short turn: the worker is looked for at once, not only once a second", async () => {
  const r = await run((world) => ({
    onSubmit: async ({ emit }) => {
      world.rows = [GW, OLD, WORKER];
      await sleep(650);
      world.rows = [GW, OLD];
      complete(emit);
    }
  }), { deps: { terminalLookMs: 60000 } });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.programs(), []);
  } finally {
    await r.cleanup();
  }
});

test("own settings: Hermes's own screen driver below the worker is not a program of the task", async () => {
  const driver = row(800, 600, "/Users/h/.hermes/tools/cua-driver-0.4/bin/cua-driver serve", "Mon Dec 28 10:05:01 2026");
  const below = row(801, 800, "/usr/sbin/screencapture -x", "Mon Dec 28 10:05:02 2026");
  const r = await run((w) => ({ onSubmit: async ({ emit }) => { w.rows = [GW, OLD, WORKER, driver, below]; await sleep(80); w.rows = [GW, OLD, orphan(driver), orphan(below)]; complete(emit); } }));
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.programs(), []);
  } finally {
    await r.cleanup();
  }
});

test("own settings: a dangerous command is refused (other_step) while a shell of the task lives, and asked about otherwise", async () => {
  const dangerous = (w, shellFirst) => ({
    onSubmit: async ({ emit }) => {
      w.rows = shellFirst ? [GW, OLD, WORKER, SHELL, SLEEP] : [GW, OLD, WORKER];
      await sleep(80);
      emit("tool.start", { tool_name: "terminal", args: { command: "rm -rf build" }, tool_call_id: "c1" });
      emit("approval.request", { prompt_id: "p1", command: "rm -rf build" });
      await sleep(300); // the person's answer (or the refusal) comes meanwhile
      emit("tool.complete", { tool_name: "terminal", tool_call_id: "c1", result: "ok", is_error: false });
      w.rows = [GW, OLD];
      complete(emit);
    }
  });
  const busy = await run((w) => dangerous(w, true));
  try {
    assert.equal(await busy.exited, 0);
    assert.equal(busy.out.some((o) => o.type === "ask"), false, "no question: the helper has gone on");
    assert.deepEqual(busy.gateway.callsOf("approval.respond").map((c) => c.params.choice), ["deny"]);
    assert.equal(busy.gateway.callsOf("process.list").length, 0);
  } finally {
    await busy.cleanup();
  }
  const quiet = await run((w) => dangerous(w, false));
  try {
    await waitFor(() => quiet.out.some((o) => o.type === "ask"));
    quiet.controller.answer({ type: "answer", id: quiet.out.find((o) => o.type === "ask").id, allow: true });
    assert.equal(await quiet.exited, 0);
    assert.deepEqual(quiet.gateway.callsOf("approval.respond").map((c) => c.params.choice), ["once"]);
  } finally {
    await quiet.cleanup();
  }
  const unreadable = await run((w) => dangerous(w, false), { script: {} });
  try {
    unreadable.world.fail = true;
    await waitFor(() => unreadable.out.some((o) => o.type === "ask"), { timeoutMs: 4000 });
    assert.ok(unreadable.out.some((o) => o.type === "ask"), "a failed look: the person is asked, as before");
    unreadable.controller.answer({ type: "answer", id: unreadable.out.find((o) => o.type === "ask").id, allow: false });
    await unreadable.exited;
  } finally {
    await unreadable.cleanup();
  }
});

// ---- Stop while it works ----------------------------------------------------------------------------------------------------

const working = (w) => ({ onSubmit: async () => { w.rows = [GW, OLD, WORKER]; await sleep(60); w.rows = [GW, OLD, WORKER, SHELL, SLEEP]; } });
async function stopped(options = {}, change = () => {}) {
  const r = await run(working, { script: { processStop: "unsupported" }, ...options });
  await waitFor(() => r.world.rows.some((x) => x.pid === 702) && r.out.some((o) => o.type === "session"));
  await sleep(60); // some looks
  change(r.world);
  r.controller.requestStop();
  return r;
}

test("own settings: Stop ends the shell AND its child by exact pid and start, and says the work has ended", async () => {
  const r = await stopped();
  try {
    assert.equal(await r.exited, 130);
    assert.deepEqual(r.out.find((o) => o.type === "stopped"), { type: "stopped", ended: true });
    const sent = r.world.kills.map(([pid]) => pid).sort();
    assert.deepEqual(sent, [701, 702]);
    assert.ok(r.world.kills.every(([, signal]) => signal === "SIGTERM"));
    assert.equal(r.world.kills.some(([pid]) => [1, 500, 600, process.pid].includes(pid)), false, "never the gateway, the worker, init or ourselves");
    assert.deepEqual(r.programs(), []);
  } finally {
    await r.cleanup();
  }
});

test("own settings: Stop never signals a reused pid (same number, another start time)", async () => {
  // the shell ended by itself and another program took its number before the Stop
  const r = await stopped({}, (w) => {
    w.rows = [GW, OLD, WORKER, { ...SHELL, ppid: 1, start: "Mon Dec 28 11:30:00 2026", command: "someone else" }, { ...SLEEP, start: "Mon Dec 28 11:30:00 2026" }];
  });
  try {
    assert.equal(await r.exited, 130);
    assert.deepEqual(r.world.kills, []);
    assert.deepEqual(r.out.find((o) => o.type === "stopped"), { type: "stopped", ended: true });
  } finally {
    await r.cleanup();
  }
});

test("own settings: a program that cannot be ended -> not ended, and a programs line for it (leaf first, then its wrapper)", async () => {
  const r = await run(working, { script: { processStop: "unsupported" } });
  r.world.immune.add(702);
  r.world.immune.add(701);
  await waitFor(() => r.world.rows.some((x) => x.pid === 702));
  await sleep(60);
  r.controller.requestStop();
  try {
    assert.equal(await r.exited, 130);
    assert.deepEqual(r.out.find((o) => o.type === "stopped"), { type: "stopped", ended: false });
    assert.deepEqual(r.programs().map((p) => [p.pid, p.wrapper === true]), [[702, false], [701, true]]);
  } finally {
    await r.cleanup();
  }
});

test("own settings: Stop with two possible workers signals nothing at all and is not 'ended'", async () => {
  const other = row(650, 500, "/opt/py/bin/python3 -m agent.managed_worker --x", "Mon Dec 28 10:05:01 2026");
  const r = await run((w) => ({ onSubmit: async () => { w.rows = [GW, OLD, WORKER, other, SHELL, SLEEP]; } }), { script: { processStop: "unsupported" } });
  await waitFor(() => r.world.rows.some((x) => x.pid === 650));
  await sleep(60);
  r.controller.requestStop();
  try {
    assert.equal(await r.exited, 130);
    assert.deepEqual(r.world.kills, []);
    assert.deepEqual(r.out.find((o) => o.type === "stopped"), { type: "stopped", ended: false });
    assert.deepEqual(r.programs(), [{ type: "programs", checked: false, why: "ambiguous" }]);
  } finally {
    await r.cleanup();
  }
});

test("own settings: Stop when ps cannot be read is not 'ended' and signals nothing", async () => {
  const r = await stopped({}, (w) => (w.fail = true));
  try {
    assert.equal(await r.exited, 130);
    assert.deepEqual(r.world.kills, []);
    assert.equal(r.out.find((o) => o.type === "stopped").ended, false);
  } finally {
    await r.cleanup();
  }
});

// ---- a plain session behaves exactly as before ------------------------------------------------------------------------------

test("a session without its own settings: Hermes's own list is used at the end, the process list is never read for a worker, Stop asks Hermes", async () => {
  const processes = [{ session_id: "sess1", command: "npm run dev", status: "running" }];
  const r = await launch({
    config: {},
    script: { processes, onSubmit: ({ emit }) => complete(emit) },
    rows: [GW, OLD, WORKER, SHELL, SLEEP]
  });
  try {
    assert.equal(await r.exited, 0);
    assert.deepEqual(r.programs(), [{ type: "programs", checked: true, command: "npm run dev" }]);
    assert.equal(r.gateway.callsOf("process.list").length > 0, true);
    assert.deepEqual(r.world.kills, []);
  } finally {
    await r.cleanup();
  }
  const s = await launch({ config: {}, script: { processes, onSubmit: () => {} } });
  await waitFor(() => s.out.some((o) => o.type === "session"));
  await sleep(40);
  s.controller.requestStop();
  try {
    assert.equal(await s.exited, 130);
    assert.deepEqual(s.out.find((o) => o.type === "stopped"), { type: "stopped", ended: true });
    assert.equal(s.gateway.callsOf("process.stop").length, 1);
  } finally {
    await s.cleanup();
  }
});
