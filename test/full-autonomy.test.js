// "Full autonomy" (server/runtime/tasks/full-autonomy.js): the setting file, the routes, the lock, the card (its line and fingerprint), the record,
// what each helper is started with, the hand-over without a second card, the 4 hours, and the words in the window. Fakes and temp folders only:
// nothing real starts.
import assert from "node:assert/strict";
import express from "express";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { cookieNameFor, cookieSecret, localSessionGate, PAGE_KEY_HEADER, pageKey, requestIsFromWindow, sessionToken } from "../server/runtime/local-session.js";
import { runtimePaths } from "../server/runtime/store.js";
import { entriesFor, fullTaskLockGuard } from "../server/runtime/tasks/full-lock-guard.js";
import { AUTONOMY_MINUTES, handOnWarning, timeLeftMs, TOTAL_MINUTES } from "../server/runtime/tasks/hand-on.js";
import { AUTONOMY_LINE, fingerprintOf, ONE_TASK_FULL_TEXT, warningsFor } from "../server/runtime/tasks/manager.js";
import { getFullAutonomy, FULL_AUTONOMY_FILE, setFullAutonomy } from "../server/runtime/tasks/full-autonomy.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { createPermissionFiles, PERMISSION_FILES } from "../server/runtime/tasks/permission-files.js";
import { createTasksRouter } from "../server/runtime/tasks/routes.js";
import { ASK, makeHandOnStack, makeTaskStack, until } from "./helpers/fake-tasks.js";
import * as ui from "../src/ui/handedTasksShared.ts";
import * as words from "../src/ui/fullAutonomyShared.ts";
import { STEP_INCLUDED_WORDS } from "../src/ui/stepQuestionsShared.ts";

afterEach(() => setComputerTaskWorking(null));

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-autonomy-"));
  const previous = process.env.AGENT_OS_HOME;
  const previousStore = process.env.AGENT_OS_KEYSTORE;
  process.env.AGENT_OS_HOME = home;
  process.env.AGENT_OS_KEYSTORE = "file";
  try {
    return await fn(home);
  } finally {
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    if (previousStore === undefined) delete process.env.AGENT_OS_KEYSTORE;
    else process.env.AGENT_OS_KEYSTORE = previousStore;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const file = () => path.join(runtimePaths().config, FULL_AUTONOMY_FILE);
async function put(text) {
  await mkdir(runtimePaths().config, { recursive: true });
  await writeFile(file(), text);
}

// ---- the setting file -------------------------------------------------------------------------------------------

test("no file: off. A broken or odd file is off. Only an exact true is on", async () => {
  await withHome(async () => {
    assert.equal(await getFullAutonomy(), false);
    for (const text of ["", "{", "null", "[]", "42", '"x"', "{}", '{"on":false}', '{"on":"true"}', '{"on":1}', '{"on":null}', '{"on":[true]}', '{"On":true}']) {
      await put(text);
      assert.equal(await getFullAutonomy(), false, `off for: ${text}`);
    }
    await put('{"on":true}');
    assert.equal(await getFullAutonomy(), true);
  });
});

test("setFullAutonomy writes exactly true or false and refuses anything else", async () => {
  await withHome(async () => {
    assert.deepEqual(await setFullAutonomy(true), { on: true });
    assert.equal(await getFullAutonomy(), true);
    assert.deepEqual(await setFullAutonomy(false), { on: false });
    assert.equal(await getFullAutonomy(), false);
    for (const bad of ["true", 1, null, undefined, {}, []]) await assert.rejects(() => setFullAutonomy(bad), (error) => error.status === 400, String(bad));
  });
});

test("it is one of the permission files a full task holds steady, and a changed copy is put back", async () => {
  await withHome(async (home) => {
    assert.ok(PERMISSION_FILES.includes(FULL_AUTONOMY_FILE));
    assert.ok(!PERMISSION_FILES.includes("own-connections.json"), "the old, never released switch is gone");
    const held = createPermissionFiles({ configDir: path.join(home, "config") });
    await setFullAutonomy(false);
    held.remember();
    await writeFile(file(), '{"on":true}');
    assert.equal(await getFullAutonomy(), false, "a reader gets what was remembered while the task works");
    const released = held.release();
    assert.deepEqual(released.changed, [FULL_AUTONOMY_FILE]);
    assert.equal(await getFullAutonomy(), false);
  });
});

// ---- the routes -------------------------------------------------------------------------------------------------

async function withRoutes(fn, { guard = false, stack = {} } = {}) {
  await withHome(async () => {
    const s = await makeTaskStack(stack);
    const app = express();
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = () => server.address().port;
    app.use(localSessionGate(port));
    if (guard) app.use(fullTaskLockGuard());
    app.use(express.json());
    app.use("/api/tasks", createTasksRouter({ manager: s.manager, isWindow: (req) => requestIsFromWindow(req, port), platform: "darwin" }));
    const call = async (method, urlPath, { body, headers } = {}) => {
      const res = await fetch(`http://127.0.0.1:${port()}${urlPath}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const win = () => ({ cookie: `${cookieNameFor(port())}=${cookieSecret}`, [PAGE_KEY_HEADER]: pageKey });
    const token = () => ({ "x-agent-os-token": sessionToken });
    try {
      await fn({ s, call, win, token });
    } finally {
      setComputerTaskWorking(null);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await rm(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}

test("GET and PUT /api/tasks/full-autonomy: the answer, both directions, and 400 for anything else", async () => {
  await withRoutes(async ({ call, win }) => {
    assert.deepEqual((await call("GET", "/api/tasks/full-autonomy", { headers: win() })).body, { on: false });
    const on = await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body: { on: true } });
    assert.deepEqual([on.status, on.body], [200, { on: true }]);
    assert.deepEqual((await call("GET", "/api/tasks/full-autonomy", { headers: win() })).body, { on: true });
    assert.deepEqual((await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body: { on: false } })).body, { on: false });
    for (const body of [undefined, {}, { on: "true" }, { on: 1 }, { on: null }, { ask: true }, [], { on: [true] }]) {
      assert.equal((await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await call("GET", "/api/tasks/full-autonomy", { headers: win() })).body, { on: false });
  });
});

test("the old route of the switch that was replaced does not exist", async () => {
  await withRoutes(async ({ s }) => {
    const router = createTasksRouter({ manager: s.manager, isWindow: () => true, platform: "darwin" });
    const paths = router.stack.map((layer) => layer.route?.path).filter(Boolean);
    assert.ok(paths.includes("/full-autonomy"));
    assert.ok(!paths.includes("/own-connections"));
  });
});

test("it goes ON only from the Agent OS window, not with the launch token alone; off works from both", async () => {
  await withRoutes(async ({ call, win, token }) => {
    const refused = await call("PUT", "/api/tasks/full-autonomy", { headers: token(), body: { on: true } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, "window_only");
    assert.equal(await getFullAutonomy(), false);
    assert.equal((await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body: { on: true } })).status, 200);
    assert.equal((await call("PUT", "/api/tasks/full-autonomy", { headers: token(), body: { on: false } })).status, 200);
    assert.equal(await getFullAutonomy(), false);
  });
});

test("while a full task holds the lock the switch cannot be changed (deny by default), and looking stays open", async () => {
  await withRoutes(
    async ({ call, win }) => {
      setComputerTaskWorking("task_aaaaaaaaaaaa", { access: "full" });
      assert.equal((await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body: { on: true } })).status, 409);
      assert.equal((await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body: { on: false } })).status, 409);
      assert.equal(entriesFor("PUT", "/api/tasks/full-autonomy").length, 0);
      assert.equal((await call("GET", "/api/tasks/full-autonomy", { headers: win() })).status, 200);
      setComputerTaskWorking(null);
      assert.equal((await call("PUT", "/api/tasks/full-autonomy", { headers: win(), body: { on: true } })).status, 200);
    },
    { guard: true }
  );
});

// ---- the card, the record, the fingerprint -----------------------------------------------------------------------

const FULL = { ...ASK, access: "full" };
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
function setting(on = false) {
  const state = { on };
  return { state, read: async () => state.on };
}
const ended = (s, id) => until(async () => ((await s.manager.get(id)).state !== "working" ? s.manager.get(id) : null));
const ok = (text) => [{ type: "result", text, data: { outcome: "completed" } }];

test("the line is written once, in plain words, and the window's copy says the same", () => {
  assert.equal(words.AUTONOMY_LINE, AUTONOMY_LINE);
  assert.match(AUTONOMY_LINE, /as if it were you/);
  assert.match(AUTONOMY_LINE, /send, buy, change and delete/);
  assert.match(AUTONOMY_LINE, /does not check or ask in between/);
  assert.match(AUTONOMY_LINE, /could trick it/);
  assert.match(AUTONOMY_LINE, /press Stop at any time/);
  assert.match(AUTONOMY_LINE, /To restrict it, turn Full autonomy off under Safety\.$/);
  assert.ok(!AUTONOMY_LINE.includes("—"));
  assert.ok(AUTONOMY_LINE.length < 400, "one short line, not the long list");
  // the confirmation says the same things, for both helpers
  assert.match(words.FULL_AUTONOMY_CONFIRM_WORDS, /Hermes and OpenClaw then work as if they were you/);
  assert.match(words.FULL_AUTONOMY_CONFIRM_WORDS, /open places with passwords and keys/);
  assert.match(words.FULL_AUTONOMY_CONFIRM_WORDS, /Agent OS does not check or ask in between/);
  assert.match(words.FULL_AUTONOMY_CONFIRM_WORDS, /trick them/);
  assert.match(words.FULL_AUTONOMY_CONFIRM_WORDS, /press Stop at any time/);
  assert.match(words.FULL_AUTONOMY_SWITCH_HELP, /4 hours/);
  assert.match(words.FULL_AUTONOMY_SWITCH_HELP, /starts with it on/);
  assert.match(words.FULL_AUTONOMY_SWITCH_HELP, /stays off until you turn it on/);
  assert.match(words.FULL_AUTONOMY_SWITCH_HELP, /password apps/);
  assert.match(words.FULL_AUTONOMY_SWITCH_HELP, /asks you before/);
  for (const text of Object.values(words).filter((value) => typeof value === "string")) assert.ok(!text.includes("—"));
});

test("warningsFor: autonomy gives ONE line instead of the long list, only for a full task, only for an exact true", () => {
  for (const agent of ["hermes", "openclaw"]) {
    const lines = warningsFor({ agent, access: "full", screen: true, autonomy: true });
    assert.ok(lines.includes(AUTONOMY_LINE), agent);
    assert.ok(lines.includes(ONE_TASK_FULL_TEXT(agent === "hermes" ? "Hermes" : "OpenClaw", true)), agent);
    assert.match(lines[0], /\(4 hours at most\)/);
    assert.equal(lines.length, 3, "the permission, the one line, and where the data goes");
    for (const longer of [/does not check commands for danger/, /decides itself which commands are dangerous/, /can't use password apps/, /protect against its mistakes/]) assert.ok(!lines.some((line) => longer.test(line)), `${agent} ${longer}`);
    const plain = warningsFor({ agent, access: "full", screen: true });
    assert.ok(!plain.includes(AUTONOMY_LINE));
    assert.match(plain[0], /\(30 minutes at most\)/);
    assert.ok(plain.length > 3);
  }
  assert.ok(!warningsFor({ agent: "hermes", access: "full", screen: true, autonomy: "yes" }).includes(AUTONOMY_LINE));
  for (const access of ["talk", "web", "computer"]) assert.ok(!warningsFor({ agent: "hermes", access, autonomy: true }).includes(AUTONOMY_LINE), access);
  assert.match(warningsFor({ agent: "openclaw", access: "full", screen: false, autonomy: true })[0], /\(4 hours at most\): the web, your files and commands\. It can't use the screen/);
  assert.ok(warningsFor({ agent: "hermes", access: "full", apps: ["Safari"], autonomy: true }).some((line) => /Safari is a browser/.test(line)));
});

test("the card of a full task says it when the switch is on; the fingerprint changes; the record and the view keep it", async () => {
  const sw = setting(false);
  const s = await makeTaskStack({ fullAutonomy: sw.read });
  const plain = (await s.manager.ask(FULL)).task;
  assert.ok(!plain.warnings.includes(AUTONOMY_LINE));
  assert.equal("autonomy" in plain, false);
  sw.state.on = true;
  const auto = (await s.manager.ask(FULL)).task;
  assert.notEqual(auto.id, plain.id, "the same question asked again after the switch changed is a NEW card");
  assert.ok(auto.warnings.includes(AUTONOMY_LINE));
  assert.equal(auto.autonomy, true);
  assert.notEqual(auto.fingerprint, plain.fingerprint);
  const record = { id: auto.id, agent: "hermes", task: ASK.task, access: "full", appsResolved: [], askedBy: ASK.askedBy, reason: "" };
  assert.notEqual(fingerprintOf({ ...record, warnings: auto.warnings }), fingerprintOf({ ...record, warnings: auto.warnings.filter((line) => line !== AUTONOMY_LINE) }), "the line is part of what the Yes covers");
  // a Yes for the old card, given after the card changed, is refused: the fingerprint is the card's
  assert.equal((await s.manager.answer(auto.id, { answer: "yes", fingerprint: plain.fingerprint })).ok, false);
});

test("the same question asked twice with the switch unchanged is the same card", async () => {
  const sw = setting(true);
  const s = await makeTaskStack({ fullAutonomy: sw.read });
  const one = (await s.manager.ask(FULL)).task;
  const two = (await s.manager.ask(FULL)).task;
  assert.equal(one.id, two.id);
});

test("a talk, web or computer task never carries the line or the flag", async () => {
  const sw = setting(true);
  const s = await makeTaskStack({ fullAutonomy: sw.read });
  for (const [access, apps] of [["talk", undefined], ["web", undefined], ["computer", ["Notes"]]]) {
    const { task } = await s.manager.ask({ ...ASK, access, ...(apps ? { apps } : {}), task: `t ${access}` });
    assert.equal("autonomy" in task, false, access);
    assert.ok(!task.warnings.includes(AUTONOMY_LINE), access);
    assert.equal((await yes(s, task)).ok, true);
    await s.manager.stop(task.id, { byPerson: true });
  }
  for (const build of s.hermes.builds) assert.equal("autonomy" in build, false);
});

test("card says on + switch still on: Hermes starts with autonomy:true", async () => {
  const sw = setting(true);
  const s = await makeTaskStack({ fullAutonomy: sw.read });
  const { task } = await s.manager.ask(FULL);
  assert.equal((await yes(s, task)).ok, true);
  assert.equal(s.hermes.builds[0].autonomy, true);
});

test("the card said on, the person turns the switch off before the Yes: the helper starts as strictly as ever", async () => {
  const sw = setting(true);
  const s = await makeTaskStack({ fullAutonomy: sw.read });
  const { task } = await s.manager.ask(FULL);
  sw.state.on = false;
  assert.equal((await yes(s, task)).ok, true);
  assert.equal("autonomy" in s.hermes.builds[0], false);
});

test("the card said off, the person turns the switch on before the Yes: the helper still starts as strictly as ever", async () => {
  const sw = setting(false);
  const s = await makeTaskStack({ fullAutonomy: sw.read });
  const { task } = await s.manager.ask(FULL);
  sw.state.on = true;
  assert.equal((await yes(s, task)).ok, true);
  assert.equal("autonomy" in s.hermes.builds[0], false);
});

test("an unreadable switch counts as off, at the card and at the start", async () => {
  const s = await makeTaskStack({ fullAutonomy: async () => { throw new Error("broken"); } });
  const { task } = await s.manager.ask(FULL);
  assert.ok(!task.warnings.includes(AUTONOMY_LINE));
  assert.equal((await yes(s, task)).ok, true);
  assert.equal("autonomy" in s.hermes.builds[0], false);
});

test("OpenClaw gets it too: a full OpenClaw task with the switch on starts with autonomy:true", async () => {
  const sw = setting(true);
  const s = await makeHandOnStack({ fullAutonomy: sw.read });
  const { task } = await s.manager.ask({ ...FULL, agent: "openclaw" });
  assert.ok(task.warnings.includes(AUTONOMY_LINE));
  assert.equal((await yes(s, task)).ok, true);
  assert.equal(s.openclaw.builds[0].autonomy, true);
});

test("the person's own switch 'Don't ask me' keeps its saved value: the record still has it, and the autonomy card leaves the question lines out", async () => {
  const s = await makeTaskStack({ fullAutonomy: setting(true).read, askSteps: async () => false });
  const { task } = await s.manager.ask(FULL);
  assert.ok(!task.warnings.some((line) => /You turned the questions off in Safety/.test(line)), "no second, longer sentence about the questions");
  assert.ok(task.warnings.includes(AUTONOMY_LINE));
  assert.equal((await yes(s, task)).ok, true);
  assert.equal(s.hermes.builds[0].autonomy, true);
});

// ---- the hand-over: no second card ---------------------------------------------------------------------------------

test("the first card says that the other helper takes over at once, in the same way", async () => {
  const s = await makeHandOnStack({ fullAutonomy: setting(true).read, fullHasScreen: () => true });
  const { task } = await s.manager.ask(FULL);
  const line = handOnWarning({ from: "hermes", to: "openclaw", access: "full", autonomy: true });
  assert.ok(task.warnings.includes(line));
  assert.match(line, /takes over at once with the same freedom\. Agent OS does not ask you again/);
  assert.equal(handOnWarning({ from: "openclaw", to: "hermes", access: "full", autonomy: true }), "If OpenClaw gets stuck or can't go on, Hermes takes over at once with the same freedom. Agent OS does not ask you again.");
  // without it the old sentence stays
  assert.equal(handOnWarning({ from: "hermes", to: "openclaw", access: "full" }), "If Hermes can't start, OpenClaw does the task instead. It can't use the screen, and it does not check commands for danger first.");
  assert.equal(handOnWarning({ from: "hermes", to: "openclaw", access: "web", autonomy: true }), "If Hermes gets stuck, OpenClaw goes on with the same task and the same limits.");
});

test("autonomy: Hermes says STUCK after a tool ran: OpenClaw takes over at once, with autonomy, and nobody is asked again", async () => {
  const s = await makeHandOnStack({ fullAutonomy: setting(true).read });
  const { task } = await s.manager.ask(FULL);
  assert.equal((await yes(s, task)).ok, true);
  s.runManager.emit(s.runManager.started[0].id, { type: "tool", name: "terminal", text: "ls" });
  s.runManager.finish(s.runManager.started[0].id, "succeeded", ok("Half.\nSTUCK: my file tool refuses this"));
  await until(() => s.runManager.started.length === 2);
  const view = await s.manager.get(task.id);
  assert.equal(view.state, "working");
  assert.equal(view.agentNow, "openclaw");
  assert.equal(view.askAgain, null);
  assert.equal(s.hermes.builds[0].autonomy, true);
  assert.equal(s.openclaw.builds[0].autonomy, true, "the second helper is as free as the first");
});

test("no autonomy: the same STUCK is still a new question (the second card)", async () => {
  const s = await makeHandOnStack({ fullAutonomy: setting(false).read });
  const { task } = await s.manager.ask(FULL);
  assert.equal((await yes(s, task)).ok, true);
  s.runManager.finish(s.runManager.started[0].id, "succeeded", ok("Half.\nSTUCK: my file tool refuses this"));
  const view = await ended(s, task.id);
  assert.equal(s.runManager.started.length, 1);
  assert.equal(view.askAgain?.to, "openclaw");
});

test("autonomy: OpenClaw stuck, Hermes takes over at once, with autonomy", async () => {
  const s = await makeHandOnStack({ fullAutonomy: setting(true).read, fullHasScreen: () => true });
  const { task } = await s.manager.ask({ ...FULL, agent: "openclaw" });
  assert.equal((await yes(s, task)).ok, true);
  s.runManager.finish(s.runManager.started[0].id, "succeeded", ok("Partial.\nSTUCK: no way."));
  await until(() => s.runManager.started.length === 2);
  assert.equal((await s.manager.get(task.id)).agentNow, "hermes");
  assert.equal(s.hermes.builds[0].autonomy, true);
});

test("the switch is turned off while the first helper works: the second helper then starts strictly, and the time is the short one", async () => {
  const sw = setting(true);
  const s = await makeHandOnStack({ fullAutonomy: sw.read, fullHasScreen: () => true });
  const { task } = await s.manager.ask({ ...FULL, agent: "openclaw" });
  assert.equal((await yes(s, task)).ok, true);
  sw.state.on = false;
  s.runManager.finish(s.runManager.started[0].id, "succeeded", ok("Partial.\nSTUCK: no way."));
  await until(() => s.runManager.started.length === 2);
  assert.equal("autonomy" in s.hermes.builds[0], false);
});

// ---- 4 hours ---------------------------------------------------------------------------------------------------------------------

test("the time: 4 hours with autonomy for a full task, 30 minutes without, 10 for the others", () => {
  assert.equal(AUTONOMY_MINUTES, 240);
  const left = (access, autonomy, minutes) => timeLeftMs({ access, autonomy, startedMs: 0, nowMs: minutes * 60 * 1000 }) / 60000;
  assert.equal(left("full", true, 0), 240);
  assert.equal(left("full", true, 100), 140);
  assert.equal(left("full", false, 0), TOTAL_MINUTES.full);
  assert.equal(left("full", undefined, 10), 20);
  assert.equal(left("web", true, 0), 10, "autonomy never lengthens a task that is not a full one");
  assert.equal(left("full", "yes", 0), 30);
});

test("autonomy: after 40 minutes the first helper is stuck and the second one still takes over (without autonomy there is no time left for it)", async () => {
  for (const [on, expected] of [[true, 2], [false, 1]]) {
    const s = await makeHandOnStack({ fullAutonomy: setting(on).read });
    const { task } = await s.manager.ask({ ...FULL, agent: "openclaw" });
    assert.equal((await yes(s, task)).ok, true);
    s.env.clock += 40 * 60 * 1000;
    s.runManager.finish(s.runManager.started[0].id, "succeeded", ok("Partial.\nSTUCK: no way."));
    await until(async () => s.runManager.started.length === expected && ((await s.manager.get(task.id)).state !== "working" || expected === 2));
    assert.equal(s.runManager.started.length, expected, on ? "with autonomy" : "without");
  }
});

test("the card text says 4 hours only for an autonomous task, and a Yes on either wording is the one-task permission", async () => {
  const s = await makeTaskStack({ fullAutonomy: setting(true).read });
  const { task } = await s.manager.ask(FULL);
  assert.match(task.warnings[0], /4 hours at most/);
  assert.equal((await yes(s, task)).ok, true, "the Yes works and starts the helper");
  assert.equal(s.hermes.builds.length, 1);
});

// ---- the window's side ----------------------------------------------------------------------------------------------------------

test("the card's 'It may use' part shows the line once, and it is not repeated among the other warnings", () => {
  const task = { agent: "hermes", access: "full", apps: [], warnings: ["Other sentence.", AUTONOMY_LINE] };
  const shown = ui.accessText(task);
  assert.deepEqual(shown.extra.filter((line) => line === AUTONOMY_LINE), [AUTONOMY_LINE]);
  assert.deepEqual(ui.dataWarnings({ warnings: task.warnings, install: null }), ["Other sentence."]);
  const plain = ui.accessText({ ...task, warnings: ["Other sentence."] });
  assert.ok(!plain.extra.includes(AUTONOMY_LINE));
  for (const access of ["talk", "web", "computer"]) assert.ok(!ui.accessText({ ...task, access }).extra.includes(AUTONOMY_LINE), access);
});

test("the switch in the window: turning ON asks first, turning OFF saves at once, nothing else is saved", () => {
  assert.deepEqual(words.onFullAutonomySwitch(true, { on: false }), { kind: "confirm" });
  assert.equal(words.onFullAutonomySwitch(true, { on: true }), null);
  assert.deepEqual(words.onFullAutonomySwitch(false, { on: true }), { kind: "save", on: false });
  assert.equal(words.onFullAutonomySwitch(false, { on: false }), null);
  assert.deepEqual(words.fullAutonomyConfirmedBody(), { on: true });
  assert.equal(words.fullAutonomyChecked({ on: true }), true);
  for (const odd of [null, undefined, {}, { on: "true" }, [], 1]) {
    assert.equal(words.fullAutonomyChecked(odd), false);
    assert.equal(words.usableFullAutonomyAnswer(odd), null);
  }
  assert.equal(words.fullAutonomyErrorWords({ status: 409, message: "computer_task_working" }, () => "x"), words.FULL_AUTONOMY_LOCK_WORDS);
  assert.equal(words.fullAutonomyErrorWords(new Error("boom"), () => ""), words.FULL_AUTONOMY_FALLBACK_ERROR);
});

test("'Don't ask me during a full task' says it is included while the switch is on", () => {
  assert.match(STEP_INCLUDED_WORDS, /Included in full autonomy/);
  assert.match(STEP_INCLUDED_WORDS, /keeps its own setting/);
  assert.ok(!STEP_INCLUDED_WORDS.includes("—"));
});
