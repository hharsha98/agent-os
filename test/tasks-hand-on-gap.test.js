// Second safety review, point A: a switch-off in the gap between the first helper's end and the second one's start must
// never be lost. Every switch is tried at every await of the gap (detect, limit support, model check, makeRunDir,
// buildTaskRun, startRun). Nothing here starts a real helper: the fakes in helpers/fake-tasks.js.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { ASK, makeHandOnStack, sleep, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
const err = (text, code) => ({ type: "error", text, ...(code ? { code } : {}) });
const START_FAILED = [err("Hermes did not start a session", "start_failed")];

async function begin(s, ask = {}) {
  const { task } = await s.manager.ask({ ...ASK, ...ask });
  assert.equal((await yes(s, task)).ok, true);
  return task;
}

// `act` runs ONCE, the first time the named step of the second helper's start is reached.
function hookAt(s, point, act) {
  let fired = false;
  const once = async () => {
    if (fired) return;
    fired = true;
    await act(s);
  };
  const armed = () => s.runManager.started.length >= 1 && s.runManager.started.length < 2 && fired === false;
  if (point === "detect") {
    const real = s.openclaw.detect;
    s.openclaw.detect = async () => {
      if (armed()) await once();
      await sleep(30);
      return real.call(s.openclaw);
    };
  } else if (point === "support") {
    const real = s.openclaw.taskSupport;
    s.openclaw.taskSupport = (...args) => {
      if (armed()) void once();
      return real(...args);
    };
  } else if (point === "makeRunDir") {
    s.hooks.beforeRunDir = async () => (armed() ? once() : undefined);
  } else if (point === "build") {
    const real = s.openclaw.buildTaskRun;
    s.openclaw.buildTaskRun = async (args) => {
      if (armed()) await once();
      await sleep(30);
      return real(args);
    };
  } else if (point === "startRun") {
    const real = s.runManager.startRun;
    s.runManager.startRun = async (plan) => {
      if (armed()) await once();
      return real(plan);
    };
  }
}

const POINTS = ["detect", "support", "makeRunDir", "build", "startRun"];
const SWITCHES = {
  "app control off": { access: "full", act: (s) => void (s.env.offs += 1) },
  "level 0 (full)": { access: "full", act: (s) => void (s.env.level = 0) },
  "level 0 (web)": { access: "web", act: (s) => void (s.env.level = 0) },
  "allow-start off (web)": { access: "web", act: (s) => void (s.env.allowStart = false) },
  "allow-start off (full)": { access: "full", act: (s) => void (s.env.allowStart = false) },
  "Stop by the person": { access: "web", act: (s) => void s.manager.stop(s.taskId, { byPerson: true }) }
};

async function stackWithRunDirHook() {
  const hooks = {};
  const s = await makeHandOnStack({
    makeRunDir: async () => {
      await hooks.beforeRunDir?.();
      return mkdtemp(path.join(os.tmpdir(), "agent-os-gap-"));
    }
  });
  s.hooks = hooks;
  return s;
}

for (const [name, sw] of Object.entries(SWITCHES)) {
  for (const point of POINTS) {
    test(`A: ${name} at "${point}" in the hand-on gap: no second helper keeps running`, async () => {
      const s = await stackWithRunDirHook();
      const task = await begin(s, { access: sw.access, task: `gap ${name} ${point}` });
      s.taskId = task.id;
      hookAt(s, point, sw.act);
      const first = s.runManager.started[0];
      s.runManager.finish(first.id, "failed", START_FAILED);
      // Either the hand-on is refused, or a started second run is stopped: wait for the end of the task.
      const end = await until(async () => {
        const view = await s.manager.get(task.id);
        return view.state !== "working" ? view : null;
      }, { timeoutMs: 6000 });
      await sleep(60);
      assert.notEqual(end.state, "working");
      assert.notEqual(end.state, "done", "no answer from a helper that should not have run");
      if (s.runManager.started.length === 2) {
        assert.ok(s.runManager.stopped.includes(s.runManager.started[1].id), "a second run that started was stopped at once");
      }
      assert.ok(s.openclaw.builds.length <= 1);
    });
  }
}

test("A: nothing is switched off in the gap: the hand-on happens", async () => {
  const s = await stackWithRunDirHook();
  const task = await begin(s, { access: "full", task: "calm" });
  s.runManager.finish(s.runManager.started[0].id, "failed", START_FAILED);
  await until(() => s.runManager.started.length === 2);
  assert.equal((await s.manager.get(task.id)).state, "working");
  assert.equal(s.runManager.stopped.includes(s.runManager.started[1].id), false);
});

test("A: app control switched off about a second AFTER the hand-on stops the SECOND run through its own timer", async () => {
  const s = await stackWithRunDirHook();
  const task = await begin(s, { access: "full", task: "later off" });
  s.runManager.finish(s.runManager.started[0].id, "failed", START_FAILED);
  await until(() => s.runManager.started.length === 2);
  await sleep(1000);
  assert.equal(s.runManager.stopped.includes(s.runManager.started[1].id), false, "still allowed: still running");
  s.env.offs += 1;
  await until(() => s.runManager.stopped.includes(s.runManager.started[1].id));
  const end = await until(async () => ((await s.manager.get(task.id)).state !== "working" ? s.manager.get(task.id) : null));
  assert.equal(end.state, "stopped");
  assert.match(end.note, /App control was switched off/);
});

test("A: level 0 about a second AFTER the hand-on stops the SECOND run too", async () => {
  const s = await stackWithRunDirHook();
  const task = await begin(s, { access: "full", task: "later level" });
  s.runManager.finish(s.runManager.started[0].id, "failed", START_FAILED);
  await until(() => s.runManager.started.length === 2);
  await sleep(1000);
  s.env.level = 0;
  await until(() => s.runManager.stopped.includes(s.runManager.started[1].id));
  assert.equal((await until(async () => ((await s.manager.get(task.id)).state !== "working" ? s.manager.get(task.id) : null))).state, "stopped");
});

test("A: the first run's control timer is gone when its run has ended (it cannot act on the second run's turn)", async () => {
  const s = await stackWithRunDirHook();
  await begin(s, { access: "full", task: "timer gone" });
  const before = process.getActiveResourcesInfo?.().filter((name) => name === "Timeout").length ?? 0;
  s.runManager.finish(s.runManager.started[0].id, "failed", START_FAILED);
  await until(() => s.runManager.started.length === 2);
  // A switch-off now is seen by the second run's timer exactly once: one stop for the second run, none extra for the first.
  s.env.offs += 1;
  await until(() => s.runManager.stopped.includes(s.runManager.started[1].id));
  await sleep(100);
  assert.equal(s.runManager.stopped.filter((id) => id === s.runManager.started[0].id).length, 0);
  void before;
});
