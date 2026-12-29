// Part 1 of the OpenClaw brief: `openclaw onboard --install-daemon` restarts OpenClaw's background service, and the
// next command is refused for a few seconds with "No local mutation was attempted". runConfigureCommand then tries
// again. Fake run manager only; no process is started.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { resetSetupJobsForTest, runConfigureCommand, setServiceRetryWaitsForTest } from "../server/runtime/setup/jobs.js";

const REFUSED =
  "Cannot admit config set for tools.exec.mode in state root /x: The state owner has no Gateway listener. No local mutation was attempted. Inspect openclaw gateway status.";

// A manager whose n-th run ends as outcomes[n]: "ok", or a failure text printed on stderr.
function fakeManager(outcomes) {
  const runs = [];
  return {
    runs,
    async startRun() {
      const id = `run_${runs.length}`;
      const outcome = outcomes[Math.min(runs.length, outcomes.length - 1)];
      runs.push({ id, status: outcome === "ok" ? "succeeded" : "failed", text: outcome === "ok" ? "ok" : outcome });
      return { id };
    },
    async getRun(id) { return runs.find((r) => r.id === id); },
    subscribe() { return () => {}; },
    async readEvents(id) {
      const run = runs.find((r) => r.id === id);
      return [{ stream: run.status === "succeeded" ? "stdout" : "stderr", text: run.text }];
    }
  };
}
const plan = (agentId = "openclaw") => ({ agentId, kind: "configure", title: "openclaw config set tools.exec.mode ask" });
const newStep = () => ({ id: "s", runIds: [], log: [] });

afterEach(() => resetSetupJobsForTest());

test("the service answers on the third try: the step goes on and keeps every run id", async () => {
  setServiceRetryWaitsForTest({ everyMs: 5, giveUpMs: 2000 });
  const manager = fakeManager([REFUSED, REFUSED, "ok"]);
  const step = newStep();
  const { run } = await runConfigureCommand(manager, plan(), step);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(step.runIds, ["run_0", "run_1", "run_2"]);
  assert.equal(step.log.filter((l) => l.includes("still starting; trying again.")).length, 1);
});

test("the service never answers: it fails after the limit with today's message", async () => {
  setServiceRetryWaitsForTest({ everyMs: 10, giveUpMs: 60 });
  const manager = fakeManager([REFUSED]);
  const step = newStep();
  await assert.rejects(runConfigureCommand(manager, plan(), step), { code: "configure_failed", message: "openclaw config set tools.exec.mode ask failed; see the run log." });
  assert.ok(step.runIds.length >= 2 && step.runIds.length <= 8, `tried ${step.runIds.length} times`);
});

test("any other failure fails at once, with no second try", async () => {
  setServiceRetryWaitsForTest({ everyMs: 5, giveUpMs: 2000 });
  const manager = fakeManager(["some other error"]);
  const step = newStep();
  await assert.rejects(runConfigureCommand(manager, plan(), step), { code: "configure_failed" });
  assert.equal(step.runIds.length, 1);
});

test("another agent's refusal text is never retried", async () => {
  setServiceRetryWaitsForTest({ everyMs: 5, giveUpMs: 2000 });
  const manager = fakeManager([REFUSED]);
  const step = newStep();
  await assert.rejects(runConfigureCommand(manager, plan("hermes"), step), { code: "configure_failed" });
  assert.equal(step.runIds.length, 1);
});

test("an optional failing command still returns without retrying other errors", async () => {
  const manager = fakeManager(["boom"]);
  const step = newStep();
  const { run } = await runConfigureCommand(manager, plan(), step, { optional: true });
  assert.equal(run.status, "failed");
  assert.equal(step.runIds.length, 1);
});

test("Cancel during the wait ends it at once", async () => {
  setServiceRetryWaitsForTest({ everyMs: 5000, giveUpMs: 45000 });
  const manager = fakeManager([REFUSED]);
  const step = newStep();
  let cancelled = false;
  setTimeout(() => { cancelled = true; }, 60);
  const started = Date.now();
  await assert.rejects(runConfigureCommand(manager, plan(), step, { isCancelled: () => cancelled }), { code: "configure_failed" });
  assert.ok(Date.now() - started < 1000, "did not sit out the 5 s wait");
  assert.equal(step.runIds.length, 1);
});
