// A Hermes task that ran with its own settings: Hermes cannot list or stop its commands (it says "unsupported"), so the record's own list of
// programs (pid and start time, from the runner) decides what Stop ends and what "It has stopped" may confirm. Fakes only.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isFullTaskHolding, setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { programsLeftIn } from "../server/runtime/tasks/manager.js";
import { makeTaskStack, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const FULL = { agent: "hermes", task: "Tidy my Downloads folder", access: "full", askedBy: "Claude Code" };
const START = "Mon Dec 28 10:05:03 2026";
const SLEEP = { leftover: "sleep 71", pid: 702, start: START };
const SHELL = { leftover: "/bin/zsh -lic set +m; __hermes_exit_file=/tmp/x; sleep 71", pid: 701, start: START, wrapper: true };
const UNSUPPORTED = { ended: false, idle: true, programsUnsupported: true };
const note = (data) => ({ type: "system", text: "A program it started is still running.", data });

// A full task that ended normally with these programs (events as the runner's lines become). `alive` is the set of pids that still run.
async function endedWith(datas, { alive = [702, 701], answer = UNSUPPORTED, stubborn = false } = {}) {
  const living = new Set(alive);
  const ended = [];
  const s = await makeTaskStack({
    programAlive: (pid) => living.has(pid),
    commandStillRuns: async () => false,
    endPrograms: async (entries) => {
      ended.push(entries.map((e) => ({ pid: e.pid, start: e.start })));
      if (!stubborn) for (const entry of entries) living.delete(entry.pid);
    }
  });
  s.hermes.interruptTask = async () => answer;
  const { task } = await s.manager.ask(FULL);
  await s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.emit(runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  for (const data of datas) s.runManager.emit(runId, note(data));
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "All tidy.", data: { outcome: "completed" } }]);
  const done = await until(async () => {
    const view = await s.manager.get(task.id);
    return view.state === "done" ? view : null;
  });
  return { s, task, done, living, ended };
}

test("programsLeftIn: a wrapper keeps its pid and start but is never the first shown command, unless it is the only one", () => {
  const events = [note(SHELL), note(SLEEP)];
  const found = programsLeftIn(events, "hermes");
  assert.equal(found.leftover, "sleep 71");
  assert.deepEqual(found.leftovers.map((e) => [e.pid, e.wrapper === true]), [[701, true], [702, false]]);
  assert.match(programsLeftIn([note(SHELL)], "hermes").leftover, /^\/bin\/zsh/);
  assert.equal(programsLeftIn([note({ leftover: "npm run dev" })], "hermes").leftovers[0].pid, undefined, "a line of the old version has no pid");
});

test("the note says the leaf, never the shell around it; the lock is held", async () => {
  const { done } = await endedWith([SHELL, SLEEP]);
  assert.match(done.note, /a program it started is still running: sleep 71\./);
  assert.doesNotMatch(done.note, /__hermes|zsh/);
  assert.equal(done.holdsLock, true);
});

test("Stop: Hermes says 'unsupported' and the record knows its programs -> both are ended by pid and start, then the lock opens", async () => {
  const { s, task, ended } = await endedWith([SHELL, SLEEP]);
  const view = await s.manager.stop(task.id, { byPerson: true });
  assert.deepEqual(ended, [[{ pid: 701, start: START }, { pid: 702, start: START }]]);
  assert.equal(view.holdsLock, false);
  assert.equal(isFullTaskHolding(), false);
  assert.match(view.note, /The programs it started were ended\./);
});

test("Stop again: a program that does not end keeps the lock", async () => {
  const { s, task, ended } = await endedWith([SHELL, SLEEP], { stubborn: true });
  const view = await s.manager.stop(task.id, { byPerson: true });
  assert.equal(ended.length, 1, "it was tried");
  assert.equal(view.holdsLock, true);
  assert.equal(isFullTaskHolding(), true);
});

test("Stop again when the record does not know its programs (unchecked): nothing is confirmed and nothing is ended", async () => {
  const { s, task, ended } = await endedWith([{ leftoverUnchecked: true, why: "not seen" }]);
  const view = await s.manager.stop(task.id, { byPerson: true });
  assert.deepEqual(ended, []);
  assert.equal(view.holdsLock, true);
});

test("Stop again when an old record has no pid: not known, so nothing is ended or confirmed", async () => {
  const { s, task, ended } = await endedWith([{ leftover: "npm run dev" }]);
  assert.equal((await s.manager.stop(task.id, { byPerson: true })).holdsLock, true);
  assert.deepEqual(ended, []);
});

test("'It has stopped' with known programs: confirms when none lives, ends nothing; refuses while one lives", async () => {
  const gone = await endedWith([SHELL, SLEEP], { alive: [] });
  const view = await gone.s.manager.acceptEnd(gone.task.id);
  assert.equal(view.holdsLock, false);
  assert.deepEqual(gone.ended, []);
  assert.doesNotMatch(view.note, /could not check/);

  const live = await endedWith([SHELL, SLEEP], { alive: [702] });
  const refused = await live.s.manager.acceptEnd(live.task.id);
  assert.equal(refused.refused.code, "program_still_running");
  assert.equal(refused.refused.message, "That program still shows as running, so Agent OS can't tell that it has stopped. End it yourself first.");
  assert.deepEqual(live.ended, [], "'It has stopped' never ends a program");
  assert.equal(isFullTaskHolding(), true);
});

test("'It has stopped' when the record does not know its programs: released on the person's word, and the note says nothing was checked", async () => {
  for (const datas of [[{ leftoverUnchecked: true, why: "ambiguous" }], [{ leftover: "npm run dev" }], [SLEEP, { leftoverUnchecked: true, why: "too many" }]]) {
    const r = await endedWith(datas, { alive: [] });
    const view = await r.s.manager.acceptEnd(r.task.id);
    assert.equal(view.holdsLock, false, JSON.stringify(datas));
    assert.match(view.note, /Agent OS could not check whether a program it started is still running\./);
    assert.equal(isFullTaskHolding(), false);
    assert.deepEqual(r.ended, []);
  }
});

test("'It has stopped' when only a part is known: a known program that still lives keeps the lock", async () => {
  const r = await endedWith([SLEEP, { leftoverUnchecked: true, why: "too many" }]);
  assert.equal((await r.s.manager.acceptEnd(r.task.id)).refused.code, "program_still_running");
  assert.equal(isFullTaskHolding(), true);
});

test("a Hermes that does not say 'unsupported' keeps the old rules: still working is refused, ended confirms", async () => {
  const r = await endedWith([SLEEP], { answer: { ended: false } });
  assert.equal((await r.s.manager.acceptEnd(r.task.id)).refused.code, "hermes_still_working");
  r.s.hermes.interruptTask = async () => ({ ended: true });
  assert.equal((await r.s.manager.acceptEnd(r.task.id)).holdsLock, false);
});

test("Stop while it works: the programs the runner told are ended when Hermes says the turn is idle", async () => {
  const living = new Set([701, 702]);
  const ended = [];
  const s = await makeTaskStack({
    programAlive: (pid) => living.has(pid),
    commandStillRuns: async () => false,
    endPrograms: async (entries) => {
      ended.push(entries.map((e) => e.pid));
      for (const entry of entries) living.delete(entry.pid);
    }
  });
  s.hermes.interruptTask = async () => UNSUPPORTED;
  const { task } = await s.manager.ask(FULL);
  await s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.emit(runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  s.runManager.emit(runId, note(SLEEP));
  s.runManager.emit(runId, note(SHELL));
  const view = await s.manager.stop(task.id, { byPerson: true });
  await until(async () => (await s.manager.get(task.id)).holdsLock === false);
  assert.deepEqual(ended, [[702, 701]]);
  assert.equal(view.state === "stopped" || (await s.manager.get(task.id)).state === "stopped", true);
});
