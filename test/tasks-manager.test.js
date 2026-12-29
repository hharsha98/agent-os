// Handed tasks (server/runtime/tasks/manager.js, store.js, apps.js) with FAKE adapters and a FAKE run manager:
// nothing real is ever started and no app is opened.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { appRefused, isBrowserApp, resolveApp, resolvedAppRefused } from "../server/runtime/tasks/apps.js";
import { COMPUTER_TASK_LOCK_MESSAGE, computerTaskLockBody, isComputerTaskWorking, setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { fingerprintOf, NOTES, ONE_TASK_CONTROL, resultNote, warningsFor, workEnded } from "../server/runtime/tasks/manager.js";
import { createTaskStore } from "../server/runtime/tasks/store.js";
import { ASK, fakeAdapter, makeTaskStack, sleep, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const COMPUTER = { agent: "hermes", task: "Open Notes and read the first note", access: "computer", apps: ["Notes"], askedBy: "Claude Code" };

async function yes(s, task) {
  return s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
}

// ---- asking ---------------------------------------------------------------------------------------

test("ask: each refusal has its own code and a plain message, and nothing is kept", async () => {
  const s = await makeTaskStack();
  const code = async (input) => {
    const res = await s.manager.ask({ ...ASK, ...input });
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.ok(res.message.length > 10);
    return res.error;
  };
  s.env.allowStart = false;
  assert.equal(await code({}), "start_not_allowed");
  s.env.allowStart = true;
  s.env.level = 0;
  assert.equal(await code({}), "execution_gate_off");
  s.env.level = 1;
  assert.equal(await code({ agent: "claude" }), "invalid_agent");
  assert.equal(await code({ agent: undefined }), "invalid_agent");
  s.hermes.detected = { installed: false };
  const notInstalled = await s.manager.ask(ASK);
  assert.equal(notInstalled.error, "agent_not_installed");
  assert.match(notInstalled.message, /^Hermes is not installed on this computer, so nothing was started\./);
  s.hermes.detected = { installed: true, path: "/x", features: {} };
  assert.equal(await code({ access: "everything" }), "invalid_access");
  for (const task of ["", "   ", "x".repeat(8001), "bad\0text", 5]) assert.equal(await code({ task }), "invalid_task", String(task).slice(0, 5));
  assert.equal(await code({ reason: "r".repeat(501) }), "invalid_reason");
  assert.equal(await code({ reason: 7 }), "invalid_reason");
  assert.equal(await code({ access: "talk", apps: ["Notes"] }), "invalid_apps");
  assert.equal(await code({ access: "web", apps: ["Notes"] }), "invalid_apps");
  assert.equal(await code({ access: "computer" }), "invalid_apps");
  assert.equal(await code({ access: "computer", apps: [] }), "invalid_apps");
  assert.equal(await code({ access: "computer", apps: ["Notes", "Safari", "Mail", "Maps"] }), "invalid_apps");
  assert.equal(await code({ access: "computer", apps: ["../etc"] }), "invalid_apps");
  assert.equal(await code({ access: "computer", apps: [".hidden"] }), "invalid_apps");
  assert.equal(await code({ access: "computer", apps: ["No Such App"] }), "app_not_found");
  assert.deepEqual(await s.manager.list(), [], "no refusal left a question behind");
  assert.equal(s.env.alerts.length, 0);
});

test("ask: not installed names the other agent when it is installed", async () => {
  const s = await makeTaskStack();
  s.hermes.detected = { installed: false };
  s.openclaw.detected = { installed: true, path: "/x", features: {} };
  const res = await s.manager.ask(ASK);
  assert.match(res.message, /OpenClaw is installed/);
});

test("ask: an agent that cannot limit its tools is refused; OpenClaw is judged by its own taskSupport", async () => {
  const s = await makeTaskStack({ platform: "darwin" });
  // an adapter with no taskSupport at all
  let res = await s.manager.ask({ ...ASK, agent: "openclaw", access: "computer", apps: ["Notes"] });
  assert.equal(res.error, "agent_cannot_limit");
  assert.match(res.message, /^OpenClaw can't limit its tools for one task yet/);
  // OpenClaw is no longer refused for every access: its own taskSupport decides (it can't use the screen)
  const claims = fakeAdapter("openclaw", "OpenClaw", { support: (_d, access) => (access === "computer" ? { ok: false, message: "OpenClaw can't control the screen here. Hermes can." } : { ok: true }) });
  const t = await makeTaskStack({ adapters: { hermes: s.hermes, openclaw: claims } });
  for (const access of ["talk", "web"]) assert.equal((await t.manager.ask({ ...ASK, agent: "openclaw", access })).ok, true, access);
  res = await t.manager.ask({ ...ASK, agent: "openclaw", access: "computer", apps: ["Notes"] });
  assert.equal(res.error, "agent_cannot_limit");
  assert.match(res.message, /can't control the screen/);
  assert.equal(claims.builds.length, 0);
  // Hermes itself saying "not for this access" is refused with its own sentence
  s.hermes.taskSupport = () => ({ ok: false, code: "agent_cannot_limit", message: "Hermes is too old." });
  res = await s.manager.ask(ASK);
  assert.deepEqual([res.error, res.message], ["agent_cannot_limit", "Hermes is too old."]);
});

test("ask: computer is refused on another system, and level 2 is not needed", async () => {
  const other = await makeTaskStack({ platform: "linux" });
  assert.equal((await other.manager.ask(COMPUTER)).error, "mac_only");
  const s = await makeTaskStack();
  s.env.machine = false;
  const res = await s.manager.ask(COMPUTER);
  assert.equal(res.ok, true);
  assert.equal(res.task.state, "waiting_for_yes");
  assert.equal(res.task.blockedBy, null);
  assert.ok(res.task.warnings.includes(ONE_TASK_CONTROL), "the question itself says what the Yes allows");
});

test("ask: a question carries everything the card shows, keeps the text exactly, and prints one alert", async () => {
  const s = await makeTaskStack();
  const task = "Line one\n<b>bold</b> & \u202Eevil\u202C\n\ttabbed  ";
  const res = await s.manager.ask({ ...ASK, task, reason: "Because I said so", askedBy: "Cursor" });
  assert.equal(res.ok, true);
  const view = res.task;
  assert.equal(view.task, task, "returned unchanged");
  assert.match(view.id, /^task_[a-z0-9_]{10,60}$/);
  assert.deepEqual([view.state, view.agent, view.agentLabel, view.access, view.apps, view.reason, view.askedBy], ["waiting_for_yes", "hermes", "Hermes Agent", "talk", [], "Because I said so", "Cursor"]);
  assert.match(view.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(view.blockedBy, null);
  assert.equal(view.note, "");
  assert.equal(Date.parse(view.expiresAt) - Date.parse(view.createdAt), 10 * 60 * 1000);
  assert.equal(s.env.alerts.length, 1);
  assert.deepEqual(s.env.alerts[0], { sessionId: `task:${view.id}`, agent: "Hermes Agent", kind: "approval", text: `Cursor asks: Line one <b>bold</b> & \u202Eevil\u202C tabbed` });
  const none = await s.manager.ask({ ...ASK, task: "another", askedBy: undefined });
  assert.equal(none.task.askedBy, "An app that gave no name");
  const stored = JSON.parse(await readFile(path.join(s.dir, "tasks", `${view.id}.json`), "utf8"));
  assert.equal(stored.task, task, "the stored record keeps the exact text");
  // Windows has no such file permissions
  if (process.platform !== "win32") {
    assert.equal(((await stat(path.join(s.dir, "tasks", `${view.id}.json`))).mode & 0o777).toString(8), "600");
    assert.equal(((await stat(path.join(s.dir, "tasks"))).mode & 0o777).toString(8), "700");
  }
});

test("ask: the same question twice gives the same task and one alert; the sixth waiting question is refused", async () => {
  const s = await makeTaskStack();
  const a = await s.manager.ask(ASK);
  const b = await s.manager.ask(ASK);
  assert.equal(b.task.id, a.task.id);
  assert.equal(s.env.alerts.length, 1);
  assert.equal((await s.manager.list()).length, 1);
  const other = await s.manager.ask({ ...ASK, askedBy: "Codex" });
  assert.notEqual(other.task.id, a.task.id, "another client asking the same thing is its own question");
  for (const n of [3, 4, 5]) assert.equal((await s.manager.ask({ ...ASK, task: `t${n}` })).ok, true);
  const sixth = await s.manager.ask({ ...ASK, task: "t6" });
  assert.equal(sixth.error, "too_many_waiting");
});

test("warnings: written by the server for each access, the browser line for browsers, and part of the fingerprint", async () => {
  assert.deepEqual(warningsFor({ agent: "hermes", access: "talk" }), ["The task goes to the AI model Hermes uses."]);
  assert.deepEqual(warningsFor({ agent: "hermes", access: "web" }), ["The task goes to the AI model Hermes uses and to its web search service."]);
  assert.deepEqual(warningsFor({ agent: "hermes", access: "computer", apps: [{ name: "Notes" }] }), [
    "This allows app control for this one task only, until it ends (10 minutes at most). Stop ends it at once.",
    "Pictures and text of the app's window go to the AI model Hermes uses, and so do the names of the other open windows."
  ]);
  const withBrowser = warningsFor({ agent: "hermes", access: "computer", apps: [{ name: "Notes" }, { name: "Google Chrome" }, { name: "Safari" }] });
  assert.equal(withBrowser.length, 4);
  assert.equal(withBrowser[2], "Google Chrome is a browser: the helper can see and use every website you are signed in to there.");
  assert.equal(withBrowser[3], "Safari is a browser: the helper can see and use every website you are signed in to there.");
  assert.match(warningsFor({ agent: "openclaw", access: "talk" })[0], /OpenClaw uses/);
  for (const name of ["Safari", "Google Chrome", "Chromium", "Firefox", "Arc", "Brave Browser", "Microsoft Edge", "Opera", "Vivaldi", "Orion", "Zen", "DuckDuckGo", "ChatGPT Atlas", "Comet", "Google Chrome Dev"]) {
    assert.equal(isBrowserApp(name), true, name);
  }
  assert.equal(isBrowserApp("Notes"), false);
  const s = await makeTaskStack();
  const res = await s.manager.ask({ ...COMPUTER, apps: ["Safari"] });
  assert.equal(res.task.warnings.length, 3);
  const record = { id: res.task.id, agent: "hermes", task: COMPUTER.task, access: "computer", appsResolved: [s.apps.safari], askedBy: "Claude Code", reason: "", warnings: res.task.warnings };
  assert.equal(fingerprintOf(record), res.task.fingerprint);
  assert.notEqual(fingerprintOf({ ...record, warnings: ["A softer text."] }), res.task.fingerprint);
  assert.notEqual(fingerprintOf({ ...record, task: "other" }), res.task.fingerprint);
});

// ---- the apps ---------------------------------------------------------------------------------------

test("apps: refused names, with other spellings, prefixes and the real name behind a link", async () => {
  for (const name of [
    "Terminal", "terminal", "Terminal.app", "iTerm", "iTerm2", "Warp", "Ghostty", "kitty", "Alacritty", "WezTerm", "Hyper", "Script Editor", "Automator",
    "Shortcuts", "System Settings", "System Preferences", "Keychain Access", "Passwords", "1Password", "1Password 7", "Bitwarden", "Dashlane", "LastPass",
    "KeePassXC", "Agent OS", "Agent-OS", "agentos", "Visual Studio Code", "Visual Studio Code - Insiders", "VSCodium", "Cursor", "Cursor Nightly", "Windsurf", "Zed",
    "Xcode", "Xcode-beta", "Claude", "Codex", "ChatGPT", "Hermes", "Hermes Agent", "OpenClaw", "Tabby", "Rio", "Termius", "Activity Monitor", "Grok Bot", "Grok Build"
  ]) {
    assert.equal(appRefused(name), true, name);
  }
  for (const name of ["Notes", "Safari", "Mail", "ChatGPT Atlas", "Google Chrome", "Calendar"]) assert.equal(appRefused(name), false, name);

  const root = await mkdtemp(path.join(os.tmpdir(), "agent-os-apps-"));
  try {
    const folder = path.join(root, "Applications");
    const real = path.join(root, "System", "Terminal.app");
    await mkdir(path.join(folder, "Notes.app"), { recursive: true });
    await mkdir(real, { recursive: true });
    await symlink(real, path.join(folder, "Sneaky.app"));
    const notes = await resolveApp("notes", { folders: [path.join(root, "Nowhere"), folder] });
    assert.deepEqual([notes.name, notes.path, notes.realName], ["Notes", path.join(folder, "Notes.app"), "Notes"], "the real name on disk, case-insensitive");
    assert.equal((await resolveApp("Notes.app", { folders: [folder] })).name, "Notes");
    assert.equal(resolvedAppRefused(notes), false);
    const sneaky = await resolveApp("Sneaky", { folders: [folder] });
    assert.equal(sneaky.realName, "Terminal");
    assert.equal(resolvedAppRefused(sneaky), true, "a link to Terminal is refused by what it really is");
    for (const bad of ["", "a/b", "..", ".hidden", "-x", "x".repeat(61), "a;b", "a\nb", 5, null]) assert.equal(await resolveApp(bad, { folders: [folder] }), null, String(bad));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ask: a refused app is refused by its given name and by its real name; the Yes checks the real name again", async () => {
  const s = await makeTaskStack();
  let res = await s.manager.ask({ ...COMPUTER, apps: ["Terminal"] });
  assert.deepEqual([res.error, res.message], ["invalid_apps", "Agent OS won't let a helper control Terminal."]);
  res = await s.manager.ask({ ...COMPUTER, apps: ["Terminal.app"] });
  assert.equal(res.error, "invalid_apps");
  res = await s.manager.ask({ ...COMPUTER, apps: ["Sneaky"] });
  assert.equal(res.error, "invalid_apps", "a differently named link to Terminal");
  // the link is changed after the question was asked
  const ok = await s.manager.ask({ ...COMPUTER, apps: ["Notes"] });
  s.apps.notes = { ...s.apps.notes, realName: "Terminal" };
  const answered = await yes(s, ok.task);
  assert.equal(answered.ok, false);
  assert.equal(answered.error, "app_not_found");
  assert.equal(s.runManager.started.length, 0);
});

// ---- the answer: No, text changed, expiry --------------------------------------------------------------

test("No: declined, with the plain note, and nothing started", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(ASK);
  const res = await s.manager.answer(task.id, { answer: "no", fingerprint: task.fingerprint });
  assert.equal(res.ok, true);
  assert.equal(res.task.state, "declined");
  assert.equal(res.task.note, "The person said No. Nothing was started.");
  assert.equal(s.runManager.started.length, 0);
  assert.equal(s.hermes.builds.length, 0);
  const again = await yes(s, task);
  assert.equal(again.error, "not_waiting");
});

test("a fingerprint that does not match starts nothing, for yes and for no", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(ASK);
  for (const answer of ["yes", "no"]) {
    const res = await s.manager.answer(task.id, { answer, fingerprint: "0".repeat(64) });
    assert.equal(res.error, "text_changed");
  }
  assert.equal((await s.manager.answer(task.id, { answer: "yes" })).error, "text_changed");
  assert.equal(s.runManager.started.length, 0);
  assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
  assert.equal((await s.manager.answer("task_doesnotexist1", { answer: "yes", fingerprint: "x" })).error, "not_found");
  assert.equal((await s.manager.answer("../../etc/passwd", { answer: "yes", fingerprint: "x" })).error, "not_found");
});

test("expiry: after 10 minutes the question is expired on the next read, and a Yes then starts nothing", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(ASK);
  s.env.clock += 10 * 60 * 1000 - 1000;
  assert.equal((await s.manager.get(task.id)).state, "waiting_for_yes");
  s.env.clock += 2000;
  const view = await s.manager.get(task.id);
  assert.equal(view.state, "expired");
  assert.equal(view.note, "Nobody answered within 10 minutes. Nothing was started.");
  assert.equal((await yes(s, task)).error, "not_waiting");
  assert.equal(s.runManager.started.length, 0);
});

test("expiry also happens by itself, without anyone reading", async () => {
  const s = await makeTaskStack({ expiryMs: 40 });
  const { task } = await s.manager.ask(ASK);
  s.env.clock += 1000;
  await until(async () => (await s.manager.list())[0].state === "expired");
  await until(async () => JSON.parse(await readFile(path.join(s.dir, "tasks", `${task.id}.json`), "utf8")).state === "expired");
});

// ---- Yes ----------------------------------------------------------------------------------------------

test("Yes starts one run with the adapter's plan, marked mcp-task, and the task goes to done with its answer", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask({ ...COMPUTER, apps: ["notes"] });
  assert.equal(task.apps[0], "Notes");
  const res = await yes(s, task);
  assert.equal(res.ok, true);
  assert.equal(res.task.state, "working");
  assert.equal(s.hermes.builds.length, 1);
  const build = s.hermes.builds[0];
  assert.deepEqual([build.taskId, build.task, build.access, build.apps], [task.id, COMPUTER.task, "computer", [{ name: "Notes", path: "/Applications/Notes.app" }]]);
  assert.equal(build.detected.installed, true);
  assert.equal(typeof build.runDir, "string");
  const { id: runId, plan } = s.runManager.started[0];
  assert.equal(plan.meta.origin, "mcp-task");
  assert.equal(plan.meta.task.line, "Open Notes and read the first note");
  assert.equal(res.task.runId, runId);
  assert.equal(isComputerTaskWorking(), true, "a working computer task sets the lock");
  s.runManager.emit(runId, { type: "tool", name: "computer_use", text: "computer_use: click Notes" });
  s.runManager.emit(runId, { type: "approval", text: "click at 10,20", allowed: true });
  s.runManager.emit(runId, { type: "text", text: "Reading\nthe note" });
  assert.deepEqual((await s.manager.get(task.id)).activity, ["computer_use: click Notes", "Allowed: click at 10,20", "Reading the note"]);
  s.runManager.finish(runId, "succeeded", [
    { type: "tool", name: "computer_use", text: "t" }, { type: "tool", name: "computer_use", text: "t" }, { type: "tool", name: "screenshot", text: "t" },
    { type: "result", text: "The note says milk.", data: { outcome: "completed" } }
  ]);
  const done = await until(async () => {
    const view = await s.manager.get(task.id);
    return view.state === "done" ? view : null;
  });
  assert.equal(done.answer, "The note says milk.");
  assert.deepEqual(done.toolsUsed, [{ name: "computer_use", count: 3 }, { name: "screenshot", count: 1 }]);
  assert.equal(done.note, "Agent OS did not check this answer itself.");
  assert.equal(isComputerTaskWorking(), false, "the lock is released when it ends");
  assert.ok(done.endedAt);
});

test("two quick Yes clicks start exactly one run", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(ASK);
  const [a, b, c] = await Promise.all([yes(s, task), yes(s, task), yes(s, task)]);
  assert.equal([a, b, c].filter((r) => r.ok).length, 1);
  assert.deepEqual([a, b, c].filter((r) => !r.ok).map((r) => r.error), ["not_waiting", "not_waiting"]);
  assert.equal(s.runManager.started.length, 1);
  assert.equal(s.hermes.builds.length, 1);
});

test("a Yes is refused when the gate dropped, the agent is gone or an app vanished; the question stays", async () => {
  const s = await makeTaskStack();
  const talk = (await s.manager.ask(ASK)).task;
  const computer = (await s.manager.ask(COMPUTER)).task;
  s.env.level = 0;
  assert.equal((await yes(s, talk)).error, "execution_gate_off");
  assert.equal((await s.manager.get(talk.id)).blockedBy.code, "execution_gate_off");
  s.env.level = 1;
  assert.equal((await yes(s, talk)).ok, true, "talk needs only level 1");
  s.hermes.detected = { installed: false };
  assert.equal((await yes(s, computer)).error, "agent_not_installed");
  s.hermes.detected = { installed: true, path: "/x", features: {} };
  s.hermes.taskSupport = () => ({ ok: false, message: "Too old." });
  assert.equal((await yes(s, computer)).error, "agent_cannot_limit");
  s.hermes.taskSupport = () => ({ ok: true });
  const savedNotes = s.apps.notes;
  delete s.apps.notes;
  assert.equal((await yes(s, computer)).error, "app_not_found");
  s.apps.notes = savedNotes;
  const mac = await makeTaskStack({ platform: "linux" });
  assert.equal((await mac.manager.ask(COMPUTER)).error, "mac_only");
  assert.equal((await s.manager.get(computer.id)).state, "waiting_for_yes");
});

test("no Yes of any kind while a computer task works; at most two work at once", async () => {
  const s = await makeTaskStack();
  const computer = (await s.manager.ask(COMPUTER)).task;
  const talk = (await s.manager.ask(ASK)).task;
  const web = (await s.manager.ask({ ...ASK, access: "web", task: "look it up" })).task;
  const third = (await s.manager.ask({ ...ASK, task: "third" })).task;
  assert.equal((await yes(s, computer)).ok, true);
  const refused = await yes(s, talk);
  assert.equal(refused.error, "computer_task_working");
  assert.equal(refused.message, "A helper is controlling this Mac right now. Answer when it is done, so it can't press Yes itself.");
  assert.equal((await s.manager.get(talk.id)).blockedBy.code, "computer_task_working");
  assert.equal(s.runManager.started.length, 1);
  await s.manager.stop(computer.id);
  assert.equal(isComputerTaskWorking(), false);
  assert.equal((await yes(s, talk)).ok, true);
  assert.equal((await yes(s, web)).ok, true);
  assert.equal((await yes(s, third)).error, "too_many_working");
  assert.equal((await s.manager.get(third.id)).blockedBy.code, "too_many_working");
});

test("the lock is set while a computer task works and released on every way it can end, including a throw while starting", async () => {
  const s = await makeTaskStack();
  const ends = [
    ["done", "succeeded", [{ type: "result", text: "ok", data: { outcome: "completed" } }]],
    ["failed", "failed", []],
    ["timed_out", "timed_out", []],
    ["interrupted", "interrupted", []],
    ["stopped", "stopped", []]
  ];
  for (const [state, status, events] of ends) {
    const { task } = await s.manager.ask({ ...COMPUTER, task: `go ${state}` });
    await yes(s, task);
    assert.equal(isComputerTaskWorking(), true, state);
    s.runManager.finish(s.runManager.started.at(-1).id, status, events);
    await until(async () => (await s.manager.get(task.id)).state === state);
    assert.equal(isComputerTaskWorking(), false, state);
  }
  // a throw in the adapter
  s.hermes.buildError = new Error("boom");
  const { task: a } = await s.manager.ask({ ...COMPUTER, task: "adapter throws" });
  const failed = await yes(s, a);
  assert.equal(failed.task.state, "failed");
  assert.equal(isComputerTaskWorking(), false);
  assert.equal(s.hermes.builds.length, 6);
  // a throw in the run manager
  s.hermes.buildError = null;
  s.runManager.failNext = Object.assign(new Error("full"), { code: "too_many_runs" });
  const { task: b } = await s.manager.ask({ ...COMPUTER, task: "runs full" });
  const full = await yes(s, b);
  assert.equal(full.task.state, "failed");
  assert.match(full.task.note, /4 runs/);
  assert.equal(isComputerTaskWorking(), false);
  // stopped by hand
  const { task: c } = await s.manager.ask({ ...COMPUTER, task: "by hand" });
  await yes(s, c);
  assert.equal(isComputerTaskWorking(), true);
  await s.manager.stop(c.id);
  assert.equal(isComputerTaskWorking(), false);
  // the message is the one the routes send
  assert.match(COMPUTER_TASK_LOCK_MESSAGE, /^A helper is controlling this Mac right now\./);
});

test("the Yes to a computer task allows app control for that task, with level 2 off the whole time", async () => {
  const s = await makeTaskStack();
  s.env.machine = false;
  const { task } = await s.manager.ask(COMPUTER);
  assert.equal((await yes(s, task)).ok, true);
  await sleep(100);
  assert.equal((await s.manager.get(task.id)).state, "working", "level 2 being off does not stop it");
  assert.equal(s.env.machine, false);
  await s.manager.stop(task.id, { byPerson: true });
  assert.equal((await s.manager.get(task.id)).state, "stopped");
  assert.equal(s.runManager.stopped.length, 1);
  // It was for that one task: the next one is a new question.
  const next = (await s.manager.ask(COMPUTER)).task;
  assert.notEqual(next.id, task.id);
  assert.equal(next.state, "waiting_for_yes");
  assert.equal(s.runManager.started.length, 1);
});

test("a computer question without the sentence about app control still needs level 2", async () => {
  const s = await makeTaskStack();
  s.env.machine = false;
  const { task } = await s.manager.ask(COMPUTER);
  const dir = path.join(s.dir, "tasks");
  const store = createTaskStore({ dir });
  const old = { ...(await store.list()).find((record) => record.id === task.id) };
  old.warnings = old.warnings.filter((line) => line !== ONE_TASK_CONTROL);
  old.fingerprint = fingerprintOf(old);
  await store.save(old);
  const later = await makeTaskStack({ store });
  later.env.machine = false;
  const view = await later.manager.get(task.id);
  assert.equal(view.blockedBy.code, "machine_control_off");
  assert.equal((await yes(later, view)).error, "machine_control_off");
  assert.equal(later.runManager.started.length, 0);
});

for (const [how, change] of [
  ["switching machine control off", (env) => (env.offs += 1)],
  ["level 0", (env) => (env.level = 0)]
]) {
  test(`${how} while a computer task works stops the helper with a plain note`, async () => {
    const s = await makeTaskStack();
    const { task } = await s.manager.ask(COMPUTER);
    await yes(s, task);
    change(s.env);
    const ended = await until(async () => {
      const view = await s.manager.get(task.id);
      return view.state === "stopped" ? view : null;
    });
    assert.equal(ended.note, "App control was switched off in Agent OS, so the helper was stopped.");
    assert.equal(s.runManager.stopped.length, 1);
    assert.equal(isComputerTaskWorking(), false);
  });
}

test("a talk task does not need level 2 while it works", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(ASK);
  await yes(s, task);
  s.env.machine = false;
  await sleep(100);
  assert.equal((await s.manager.get(task.id)).state, "working");
  s.runManager.finish(s.runManager.started[0].id, "succeeded", [{ type: "result", text: "hi", data: { outcome: "completed" } }]);
  await until(async () => (await s.manager.get(task.id)).state === "done");
});

// ---- how it ends ---------------------------------------------------------------------------------------

test("resultNote: honest sentences from the event log", () => {
  assert.equal(resultNote({ state: "done", access: "talk" }), "Agent OS did not check this answer itself.");
  assert.equal(
    resultNote({ state: "done", access: "web", toolsUsed: [] }),
    "Agent OS did not check this answer itself. The helper did not open any web page, so the answer comes from memory."
  );
  assert.equal(resultNote({ state: "done", access: "web", toolsUsed: [{ name: "web_search", count: 1 }] }), "Agent OS did not check this answer itself.");
  assert.equal(
    resultNote({ state: "done", access: "computer", toolsUsed: [{ name: "web_search", count: 1 }] }),
    "Agent OS did not check this answer itself. The helper did not use the screen, so nothing was read from an app."
  );
  assert.match(resultNote({ state: "done", access: "talk", unconfirmed: true }), /Hermes has not confirmed that it stopped\. It may still be working, so look at it yourself\.$/);
  assert.match(resultNote({ state: "failed", access: "talk" }), /did not finish/);
});

// ---- "stopped" is said only when Hermes confirmed it ------------------------------------------------------------------

const SESSION = { type: "system", text: "Hermes started working.", sessionId: "local-abc" };
const CONFIRMED = { type: "system", text: "Hermes confirmed the work has ended." };
const DENIED = { type: "system", text: "Hermes did not confirm that the work ended." };
const NEVER_STOPPED = /was stopped|has stopped\b/;

test("workEnded: only Hermes's own word or its result counts, and a task that never reached Hermes has nothing to confirm", () => {
  assert.equal(workEnded({}, [SESSION, CONFIRMED]), "yes");
  assert.equal(workEnded({}, [SESSION, DENIED]), "unknown");
  assert.equal(workEnded({}, [SESSION, DENIED, CONFIRMED]), "yes", "the last word counts");
  assert.equal(workEnded({}, [SESSION]), "unknown", "the helper program died without a word");
  assert.equal(workEnded({ sessionId: "local-abc" }, []), "unknown", "the events can't be read");
  assert.equal(workEnded({}, [SESSION, { type: "result", text: "x" }]), "yes");
  assert.equal(workEnded({}, [SESSION, { type: "text", text: "Hermes confirmed the work has ended." }]), "unknown", "the helper's own words don't count");
  assert.equal(workEnded({}, []), "yes");
});

// A stack whose Hermes answers a second request to stop with `ended`.
async function endStack(ended, overrides = {}) {
  const s = await makeTaskStack(overrides);
  s.asked = [];
  s.ended = ended;
  s.hermes.interruptTask = async ({ sessionId }) => {
    s.asked.push(sessionId);
    return { ended: s.ended };
  };
  return s;
}
const endedView = (s, id) => until(async () => { const v = await s.manager.get(id); return v.state === "working" ? null : v; });

for (const [status, extra] of [["stopped", [DENIED]], ["stopped", []], ["failed", []], ["timed_out", []], ["interrupted", []]]) {
  test(`${status}${extra.length ? "" : " without a word"}: Hermes is asked once more; without a yes nothing says that it stopped`, async () => {
    const s = await endStack(false);
    const { task } = await s.manager.ask(ASK);
    await yes(s, task);
    s.runManager.finish(s.runManager.started[0].id, status, [SESSION, ...extra]);
    const v = await endedView(s, task.id);
    assert.deepEqual([v.state, v.unconfirmed, s.asked], [status, true, ["local-abc"]]);
    assert.ok(v.note.endsWith(NOTES.unconfirmed), v.note);
    assert.doesNotMatch(v.note, NEVER_STOPPED);
    // the same end, but Hermes says yes this time
    const good = await endStack(true);
    const other = (await good.manager.ask(ASK)).task;
    await yes(good, other);
    good.runManager.finish(good.runManager.started[0].id, status, [SESSION, ...extra]);
    const w = await endedView(good, other.id);
    assert.equal(w.unconfirmed, false);
    assert.doesNotMatch(w.note, /not confirmed/);
  });
}

test("app control switched off: 'so the helper was stopped' only when Hermes confirmed it", async () => {
  for (const [events, note, unconfirmed] of [
    [[SESSION, CONFIRMED], NOTES.controlLost, false],
    [[SESSION, DENIED], `App control was switched off in Agent OS. ${NOTES.unconfirmed}`, true]
  ]) {
    const s = await endStack(false);
    s.runManager.stopRun = async (id) => s.runManager.finish(id, "stopped", events);
    const { task } = await s.manager.ask(COMPUTER);
    await yes(s, task);
    s.env.offs += 1;
    const v = await endedView(s, task.id);
    assert.deepEqual([v.state, v.note, v.unconfirmed], ["stopped", note, unconfirmed]);
  }
});

test("Stop: when the work has not ended in time it says 'not confirmed', and corrects itself when the confirmation comes later", async () => {
  const s = await endStack(false, { stopWaitMs: 60 });
  s.runManager.stopRun = async () => {}; // the run takes longer than the wait
  const { task } = await s.manager.ask(ASK);
  await yes(s, task);
  const v = await s.manager.stop(task.id, { byPerson: true });
  assert.deepEqual([v.state, v.unconfirmed], ["stopped", true]);
  assert.equal(v.note, `${NOTES.personStopped} Agent OS told the helper to stop. ${NOTES.unconfirmed}`);
  s.runManager.finish(s.runManager.started[0].id, "stopped", [SESSION, CONFIRMED]);
  const later = await until(async () => { const x = await s.manager.get(task.id); return x.unconfirmed ? null : x; });
  assert.equal(later.state, "stopped");
  assert.match(later.note, /^The person pressed Stop in the Agent OS window\. The helper was stopped before it finished\./);
});

test("restart after a crash: Hermes is told to stop the old session, and the note says what came out", async () => {
  for (const ended of [true, false]) {
    const s = await makeTaskStack();
    const { task } = await s.manager.ask(ASK);
    await yes(s, task);
    s.runManager.emit(s.runManager.started[0].id, SESSION);
    const next = await endStack(ended, { store: createTaskStore({ dir: path.join(s.dir, "tasks") }), runManager: s.runManager });
    assert.equal(await next.manager.recover(), 1);
    const first = await next.manager.get(task.id);
    assert.deepEqual([first.state, first.unconfirmed], ["interrupted", true], "not claimed before Hermes has answered");
    await until(() => next.asked.length === 1);
    assert.deepEqual(next.asked, ["local-abc"]);
    await sleep(30);
    const v = await next.manager.get(task.id);
    assert.equal(v.unconfirmed, !ended);
    assert.match(v.note, ended ? /Hermes has confirmed that it is no longer working on it/ : /Hermes has not confirmed that it stopped/);
    assert.equal(await next.manager.recover(), 0, "once");
    setComputerTaskWorking(null);
  }
});

// An app task that ended without Hermes's confirmation, in a stack whose Hermes says `ended` when asked again.
async function heldStack(ended = false) {
  const s = await endStack(ended);
  const { task } = await s.manager.ask(COMPUTER);
  await yes(s, task);
  s.runManager.finish(s.runManager.started[0].id, "stopped", [SESSION, DENIED]);
  await endedView(s, task.id);
  return { s, id: task.id };
}

test("the lock stays after an app task whose end is not confirmed: no other Yes, but No and Stop work; Stop again opens it when Hermes confirms", async () => {
  const { s, id } = await heldStack();
  assert.equal(isComputerTaskWorking(), true);
  assert.equal((await s.manager.get(id)).holdsLock, true);
  const other = (await s.manager.ask({ ...ASK, task: "another one" })).task;
  const refused = await yes(s, other);
  assert.equal(refused.error, "computer_task_working");
  assert.match(refused.message, /^Hermes has not confirmed that it stopped/);
  assert.equal(computerTaskLockBody().message, refused.message);
  assert.equal((await s.manager.answer(other.id, { answer: "no", fingerprint: other.fingerprint })).task.state, "declined");
  // Stop again: first still no word, then a confirmation
  assert.equal((await s.manager.stop(id)).holdsLock, true);
  assert.equal(isComputerTaskWorking(), true);
  s.ended = true;
  const v = await s.manager.stop(id);
  assert.deepEqual([v.state, v.unconfirmed, v.holdsLock, v.note], ["stopped", false, false, NOTES.laterConfirmed]);
  assert.equal(isComputerTaskWorking(), false);
});

test("the lock opens when the person says that Hermes has stopped; the note still claims no confirmation", async () => {
  const { s, id } = await heldStack();
  const v = await s.manager.acceptEnd(id);
  assert.deepEqual([v.holdsLock, v.unconfirmed], [false, true]);
  assert.match(v.note, /Hermes has not confirmed that it stopped/);
  assert.equal(isComputerTaskWorking(), false);
  assert.equal(await s.manager.acceptEnd("task_doesnotexist1"), null);
  // a task still at work is not opened by it
  const next = (await s.manager.ask({ ...COMPUTER, task: "next" })).task;
  await yes(s, next);
  assert.equal((await s.manager.acceptEnd(next.id)).state, "working");
  assert.equal(isComputerTaskWorking(), true);
});

test("the lock is there before the first request after a restart, and the clean-up of old tasks never removes the one that keeps it", async () => {
  const { s, id } = await heldStack();
  const dir = path.join(s.dir, "tasks");
  const store = createTaskStore({ dir });
  for (let i = 0; i < 205; i += 1) {
    const at = new Date(Date.now() + 1e9 + i).toISOString();
    await store.save({ id: `task_newer${String(i).padStart(6, "0")}`, state: "done", createdAt: at, endedAt: at });
  }
  assert.equal((await store.get(id)).unconfirmed, true);
  setComputerTaskWorking(null); // a new process starts with an empty flag
  const next = await endStack(false, { store: createTaskStore({ dir }), runManager: s.runManager });
  await next.manager.load();
  assert.equal(isComputerTaskWorking(), true, "before recover()");
});

test("a talk task without a confirmation never sets the lock", async () => {
  const s = await endStack(false);
  const { task } = await s.manager.ask(ASK);
  await yes(s, task);
  s.runManager.finish(s.runManager.started[0].id, "stopped", [SESSION, DENIED]);
  assert.deepEqual([(await endedView(s, task.id)).holdsLock, isComputerTaskWorking()], [false, false]);
});

test("after a restart the lock is still there, Hermes is asked again, and the person's word is kept", async () => {
  const again = async (s, ended) => {
    setComputerTaskWorking(null); // a new process starts with an empty flag
    const next = await endStack(ended, { store: createTaskStore({ dir: path.join(s.dir, "tasks") }), runManager: s.runManager });
    await next.manager.recover();
    return next;
  };
  const { s, id } = await heldStack();
  let next = await again(s, false);
  assert.equal(isComputerTaskWorking(), true);
  await until(() => next.asked.length === 1);
  await sleep(20);
  assert.equal(isComputerTaskWorking(), true, "no word from Hermes: it stays");
  // more than a page of newer finished tasks never hides the one that keeps the lock
  for (let i = 0; i < 35; i += 1) {
    const { task } = await next.manager.ask({ ...ASK, task: `t${i}` });
    await next.manager.answer(task.id, { answer: "no", fingerprint: task.fingerprint });
  }
  assert.equal((await next.manager.list())[0].id, id);
  next = await again(s, true);
  await until(() => !isComputerTaskWorking());
  assert.equal((await next.manager.get(id)).unconfirmed, false);
  // the person's word lasts over a restart too
  const other = await heldStack();
  await other.s.manager.acceptEnd(other.id);
  next = await again(other.s, false);
  await sleep(20);
  assert.deepEqual([isComputerTaskWorking(), next.asked.length], [false, 0]);
});

test("a web task that used no web tool says so; a computer task that never used the screen says so", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask({ ...ASK, access: "web", task: "what is new" });
  await yes(s, task);
  s.runManager.finish(s.runManager.started[0].id, "succeeded", [{ type: "result", text: "From memory.", data: { outcome: "completed" } }, { type: "system", text: "Hermes did not confirm that the work ended" }]);
  const view = await until(async () => {
    const v = await s.manager.get(task.id);
    return v.state === "done" ? v : null;
  });
  assert.equal(view.note, "Agent OS did not check this answer itself. The helper did not open any web page, so the answer comes from memory. Hermes has not confirmed that it stopped. It may still be working, so look at it yourself.");
  const { task: c } = await s.manager.ask(COMPUTER);
  await yes(s, c);
  s.runManager.finish(s.runManager.started[1].id, "succeeded", [{ type: "result", text: "Guess", data: { outcome: "completed" } }]);
  const cv = await until(async () => {
    const v = await s.manager.get(c.id);
    return v.state === "done" ? v : null;
  });
  assert.match(cv.note, /The helper did not use the screen, so nothing was read from an app\./);
});

test("a result that is not completed, or empty, is failed with no answer; a long answer is cut with a clear note", async () => {
  const s = await makeTaskStack();
  const run = async (label, events, status = "succeeded") => {
    const { task } = await s.manager.ask({ ...ASK, task: label });
    await yes(s, task);
    s.runManager.finish(s.runManager.started.at(-1).id, status, events);
    return until(async () => {
      const v = await s.manager.get(task.id);
      return v.state === "working" ? null : v;
    });
  };
  let v = await run("a", [{ type: "result", text: "Half done", data: { outcome: "interrupted" } }]);
  assert.deepEqual([v.state, v.answer], ["failed", null]);
  v = await run("b", [{ type: "result", text: "   ", data: { outcome: "completed" } }]);
  assert.equal(v.state, "failed");
  v = await run("c", []);
  assert.equal(v.state, "failed");
  v = await run("d", [{ type: "error", text: "bad" }], "failed");
  assert.deepEqual([v.state, v.answer], ["failed", null]);
  v = await run("e", [{ type: "result", text: "x".repeat(25000), data: { outcome: "completed" } }]);
  assert.equal(v.state, "done");
  assert.ok(v.answer.startsWith("x".repeat(20000)));
  assert.match(v.answer, /\[Agent OS cut this answer at 20000 characters\.\]$/);
  assert.equal(v.answer.length < 20100, true);
});

test("an answer with newlines, HTML and direction marks comes back unchanged", async () => {
  const s = await makeTaskStack();
  const text = "<script>alert(1)</script>\nline\u202E two\n  indented & more";
  const { task } = await s.manager.ask(ASK);
  await yes(s, task);
  s.runManager.finish(s.runManager.started[0].id, "succeeded", [{ type: "result", text, data: { outcome: "completed" } }]);
  const v = await until(async () => {
    const x = await s.manager.get(task.id);
    return x.state === "done" ? x : null;
  });
  assert.equal(v.answer, text);
});

test("stop: a waiting question is withdrawn, a working task is stopped, a finished one is unchanged", async () => {
  const s = await makeTaskStack();
  const w = (await s.manager.ask(ASK)).task;
  const withdrawn = await s.manager.stop(w.id);
  assert.equal(withdrawn.state, "cancelled");
  assert.equal(withdrawn.note, "Withdrawn before anyone answered.");
  assert.equal((await yes(s, w)).error, "not_waiting");
  const t = (await s.manager.ask({ ...ASK, task: "work" })).task;
  await yes(s, t);
  const stopped = await s.manager.stop(t.id);
  assert.equal(stopped.state, "stopped");
  assert.equal(s.runManager.stopped.length, 1);
  const again = await s.manager.stop(t.id);
  assert.equal(again.state, "stopped");
  assert.equal(s.runManager.stopped.length, 1);
  assert.equal(await s.manager.stop("task_doesnotexist1"), null);
  // The asking app is told who stopped it: the person's own button, or a call from an app.
  assert.doesNotMatch(stopped.note, /The person pressed Stop/);
  const mine = (await s.manager.ask({ ...ASK, task: "work again" })).task;
  await yes(s, mine);
  const byPerson = await s.manager.stop(mine.id, { byPerson: true });
  assert.match(byPerson.note, /^The person pressed Stop in the Agent OS window\. The helper was stopped/);
});

test("waitForChange: returns at once on a change, after the seconds otherwise, and when aborted", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(ASK);
  const slow = Date.now();
  const same = await s.manager.waitForChange(task.id, { sinceState: "waiting_for_yes", seconds: 0.2 });
  assert.equal(same.state, "waiting_for_yes");
  assert.ok(Date.now() - slow >= 150);
  const pending = s.manager.waitForChange(task.id, { sinceState: "waiting_for_yes", seconds: 30 });
  await sleep(30);
  const started = Date.now();
  await s.manager.answer(task.id, { answer: "no", fingerprint: task.fingerprint });
  const changed = await pending;
  assert.equal(changed.state, "declined");
  assert.ok(Date.now() - started < 1000, "did not wait out the 30 seconds");
  const ended = Date.now();
  assert.equal((await s.manager.waitForChange(task.id, { seconds: 2 })).state, "declined");
  assert.ok(Date.now() - ended < 1000, "a finished task has nothing to wait for");
  const t2 = (await s.manager.ask({ ...ASK, task: "second" })).task;
  assert.equal((await s.manager.waitForChange(t2.id, { sinceState: "working", seconds: 30 })).state, "waiting_for_yes", "already different: no wait");
  const ac = new AbortController();
  const aborted = s.manager.waitForChange(t2.id, { seconds: 30, signal: ac.signal });
  await sleep(20);
  const t0 = Date.now();
  ac.abort();
  assert.equal((await aborted).state, "waiting_for_yes");
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(await s.manager.waitForChange("task_doesnotexist1", { seconds: 1 }), null);
});

test("list: waiting and working first, then finished, at most 30", async () => {
  const s = await makeTaskStack();
  for (let i = 0; i < 35; i += 1) {
    const { task } = await s.manager.ask({ ...ASK, task: `t${i}` });
    await s.manager.answer(task.id, { answer: "no", fingerprint: task.fingerprint });
    s.env.clock += 1000;
  }
  const waiting = (await s.manager.ask({ ...ASK, task: "still waiting" })).task;
  const list = await s.manager.list();
  assert.equal(list.length, 30);
  assert.equal(list[0].id, waiting.id);
  assert.equal(list[1].task, "t34", "newest finished first");
});

// ---- restart ---------------------------------------------------------------------------------------------

test("restart: a working task becomes interrupted, a waiting one expired, finished ones are untouched, and it happens once", async () => {
  const s = await makeTaskStack();
  const waiting = (await s.manager.ask(ASK)).task;
  const working = (await s.manager.ask({ ...ASK, task: "w" })).task;
  const declined = (await s.manager.ask({ ...ASK, task: "d" })).task;
  await yes(s, working);
  await s.manager.answer(declined.id, { answer: "no", fingerprint: declined.fingerprint });
  // a new process: a new manager over the same folder
  const second = await makeTaskStack({ store: createTaskStore({ dir: path.join(s.dir, "tasks") }) });
  assert.equal(await second.manager.recover(), 2);
  const by = Object.fromEntries((await second.manager.list()).map((t) => [t.id, t]));
  assert.equal(by[waiting.id].state, "expired");
  assert.equal(by[waiting.id].note, "Agent OS was closed before anyone answered.");
  assert.equal(by[working.id].state, "interrupted");
  assert.match(by[working.id].note, /^Agent OS was closed while the helper worked\./);
  assert.equal(by[declined.id].state, "declined");
  assert.equal(await second.manager.recover(), 0, "nothing is changed twice");
  assert.equal(isComputerTaskWorking(), false);
  setComputerTaskWorking(null);
});

test("the store: bad ids never build a path, files are private, and only the newest 200 finished are kept", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-store-"));
  try {
    const store = createTaskStore({ dir });
    for (const bad of ["../x", "task_", "task_ABCDEFGHIJ", "x", "task_abc/../../../etc", "task_" + "a".repeat(61), 5, null]) {
      assert.equal(await store.get(bad), null, String(bad));
      await assert.rejects(() => store.save({ id: bad, state: "done" }));
    }
    for (let i = 0; i < 205; i += 1) {
      await store.save({ id: `task_oldx${String(i).padStart(6, "0")}`, state: "done", createdAt: new Date(1000 + i).toISOString(), endedAt: new Date(1000 + i).toISOString() });
    }
    await store.save({ id: "task_stillwaiting1", state: "waiting_for_yes", createdAt: new Date(1).toISOString() });
    await store.save({ id: "task_stillworking1", state: "working", createdAt: new Date(2).toISOString() });
    const names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
    assert.equal(names.length, 202, "200 finished + the waiting and the working one");
    assert.equal(await store.get("task_oldx000000"), null);
    assert.ok(await store.get("task_oldx000204"));
    assert.ok(await store.get("task_stillwaiting1"));
    await writeFile(path.join(dir, "notes.txt"), "x");
    assert.equal((await store.list()).length, 202);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a task Agent OS had to stop says why: the reason comes first in the note, and it is not called done", async () => {
  const s = await makeTaskStack();
  const { task } = await s.manager.ask(COMPUTER);
  await yes(s, task);
  const why = "The helper looked at another app (Mail). Agent OS stopped it. The person only approved Notes.";
  s.runManager.finish(s.runManager.started[0].id, "failed", [{ type: "error", text: why }, { type: "system", text: "Hermes confirmed the work has ended." }]);
  const view = await until(async () => {
    const v = await s.manager.get(task.id);
    return v.state === "failed" ? v : null;
  });
  assert.ok(view.note.startsWith(why), view.note);
  assert.match(view.note, /no answer to rely on/);
  assert.equal(view.answer, null);
});

// ---- a missing Hermes is installed after one Yes (server/runtime/tasks/helper-setup.js is a FAKE here) ----------

const OFFER = {
  ok: true,
  changes: ["Creates ~/.hermes (its own Python, its own Node, config, and the Hermes code)"],
  sourceUrl: "https://github.com/NousResearch/hermes-agent",
  approx: { mb: null, minutes: null }
};
const INSTALLED = { installed: true, path: "/fake/hermes", version: "1", features: {} };

async function missingStack(offer = OFFER, options = {}) {
  const s = await makeTaskStack(options);
  s.hermes.detected = { installed: false };
  s.helperSetup.offerResult = offer;
  return s;
}

// The fake installer ends: on success Hermes is "there" from now on.
async function endInstall(s, result = { ok: true }) {
  await until(() => s.helperSetup.isWaiting());
  if (result.ok) s.hermes.detected = INSTALLED;
  s.helperSetup.finish(result);
}

const stateOf = async (s, id) => (await s.manager.get(id)).state;

test("install: the whole good path - one card, one Yes, the install, then the task starts by itself", async () => {
  const s = await missingStack();
  const asked = await s.manager.ask(ASK);
  assert.equal(asked.ok, true);
  const card = asked.task;
  assert.equal(card.state, "waiting_for_yes");
  assert.equal(card.blockedBy, null);
  assert.deepEqual(card.install.changes, OFFER.changes);
  assert.equal(card.install.sourceUrl, OFFER.sourceUrl);
  for (const line of card.install.lines) assert.ok(card.warnings.includes(line), `the card's warnings carry: ${line}`);
  assert.match(card.install.lines.join("\n"), /The size is not known/);
  assert.match(card.install.lines.join("\n"), /you choose an AI model for Hermes/);
  assert.equal(s.helperSetup.startCalls.length, 0, "asking installs nothing");
  assert.deepEqual(s.helperSetup.offers[0], ["hermes", { refresh: true }]);

  const answered = await yes(s, card);
  assert.equal(answered.ok, true);
  assert.equal(answered.task.state, "installing");
  assert.equal(s.runManager.started.length, 0, "no task yet");
  await until(() => s.helperSetup.isWaiting());
  assert.deepEqual(s.helperSetup.startCalls, [["hermes"]], "only the agent name is ever passed");
  assert.deepEqual((await s.manager.get(card.id)).activity, ["The official Hermes installer is running…"]);

  await endInstall(s);
  await until(async () => (await stateOf(s, card.id)) === "working");
  assert.equal(s.runManager.started.length, 1);
  assert.equal(s.hermes.builds.length, 1);
  const working = await s.manager.get(card.id);
  assert.equal(working.install, null);
  s.runManager.finish("run_fake_1", "succeeded", [{ type: "result", text: "hi", data: { outcome: "completed" } }]);
  await until(async () => (await stateOf(s, card.id)) === "done");
});

test("install: the fingerprint follows the install text, and an installed Hermes never gets an install step", async () => {
  const a = await missingStack();
  const b = await missingStack({ ...OFFER, changes: [...OFFER.changes, "Adds ~/.local/bin to PATH"] });
  const one = (await a.manager.ask(ASK)).task;
  const two = (await b.manager.ask(ASK)).task;
  assert.notEqual(
    fingerprintOf({ ...one, id: "x", appsResolved: [] }),
    fingerprintOf({ ...two, id: "x", appsResolved: [] }),
    "other install words, other fingerprint"
  );
  // a Yes sent with the old fingerprint after the words changed is refused and starts nothing
  const stale = await a.manager.answer(one.id, { answer: "yes", fingerprint: two.fingerprint });
  assert.equal(stale.error, "text_changed");
  assert.equal(a.helperSetup.startCalls.length, 0);
  // an installed Hermes: no offer is even asked, no install is started
  const here = await makeTaskStack();
  const card = (await here.manager.ask(ASK)).task;
  assert.equal(card.install, null);
  await yes(here, card);
  await until(async () => (await stateOf(here, card.id)) === "working");
  assert.equal(here.helperSetup.offers.length, 0);
  assert.equal(here.helperSetup.startCalls.length, 0);
});

test("install: two tasks for Hermes share one install job", async () => {
  const s = await missingStack();
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask({ ...ASK, task: "Another" })).task;
  await yes(s, a);
  await until(() => s.helperSetup.isWaiting());
  // a third question while the install runs is still offered (the folder the installer made is not a trace to refuse over)
  s.helperSetup.offerResult = { ok: false, code: "agent_not_installed", message: "There is already a Hermes folder." };
  const second = await yes(s, b);
  assert.equal(second.task.state, "installing");
  const late = await s.manager.ask({ ...ASK, task: "Third" });
  assert.equal(late.ok, true);
  assert.equal(late.task.state, "waiting_for_yes");
  assert.equal(late.task.blockedBy, null);
  assert.equal(s.helperSetup.startCalls.length, 1, "one job for both");
  await endInstall(s);
  await until(async () => (await stateOf(s, a.id)) === "working" && (await stateOf(s, b.id)) === "working");
  await until(() => s.runManager.started.length === 2);
});

test("install: a failed install ends the task as failed, says why, and starts nothing", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  await endInstall(s, { ok: false, reason: "could not download the official installer (check your internet connection)." });
  await until(async () => (await stateOf(s, card.id)) === "failed");
  const view = await s.manager.get(card.id);
  assert.match(view.note, /^Hermes could not be installed\. could not download the official installer/);
  assert.match(view.note, /The task was not started\. Open Setup for the details\.$/);
  assert.equal(s.runManager.started.length, 0);
  // a start that is refused (a trace appeared) is a failure with the reason, unless Hermes is found after all
  const t = await missingStack();
  t.helperSetup.startResult = { ok: false, code: "agent_not_installed", message: "There is already a Hermes folder on this computer." };
  const two = (await t.manager.ask(ASK)).task;
  await yes(t, two);
  await until(async () => (await stateOf(t, two.id)) === "failed");
  assert.match((await t.manager.get(two.id)).note, /already a Hermes folder/);
  const found = await missingStack();
  found.helperSetup.startResult = { ok: false, code: "agent_not_installed", message: "x" };
  found.helperSetup.onStart = async () => (found.hermes.detected = INSTALLED);
  const three = (await found.manager.ask(ASK)).task;
  await yes(found, three);
  await until(async () => (await stateOf(found, three.id)) === "working");
});

test("install: Stop while installing cancels the job; a person's Stop is named; the app's stop_task is not", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  await until(() => s.helperSetup.isWaiting());
  const stopped = await s.manager.stop(card.id, { byPerson: true });
  assert.equal(stopped.state, "stopped");
  assert.match(stopped.note, /^The person pressed Stop in the Agent OS window\. Hermes was being installed/);
  assert.match(stopped.note, /may still be there/);
  assert.equal(s.helperSetup.cancelCalls.length, 1);
  await sleep(30);
  assert.equal(s.runManager.started.length, 0, "the task never starts after a Stop");
  assert.equal(await stateOf(s, card.id), "stopped");
  const t = await missingStack();
  const other = (await t.manager.ask(ASK)).task;
  await yes(t, other);
  await until(() => t.helperSetup.isWaiting());
  assert.doesNotMatch((await t.manager.stop(other.id)).note, /pressed Stop/);
  // with two tasks on one job, stopping one leaves the job running
  const u = await missingStack();
  const a = (await u.manager.ask(ASK)).task;
  const b = (await u.manager.ask({ ...ASK, task: "Another" })).task;
  await yes(u, a);
  await yes(u, b);
  await until(() => u.helperSetup.isWaiting());
  await u.manager.stop(a.id, { byPerson: true });
  assert.equal(u.helperSetup.cancelCalls.length, 0);
  assert.equal(await stateOf(u, b.id), "installing");
});

test("install: Agent OS restarted while installing -> interrupted, with an honest note", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  await until(() => s.helperSetup.isWaiting());
  assert.equal(await s.manager.recover(), 1);
  const view = await s.manager.get(card.id);
  assert.equal(view.state, "interrupted");
  assert.match(view.note, /closed while Hermes was being installed.*not started.*Setup/);
});

test("install: Hermes is installed but has no model -> the question comes back, then one more Yes starts it without installing again", async () => {
  const s = await missingStack();
  s.helperSetup.hasModelResult = false;
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  await endInstall(s);
  await until(async () => (await stateOf(s, card.id)) === "waiting_for_yes");
  const back = await s.manager.get(card.id);
  assert.equal(back.install, null);
  assert.deepEqual(back.blockedBy, { code: "agent_needs_model", message: "Hermes is installed but has no AI model yet. Choose one in Setup, then answer Yes." });
  assert.notEqual(back.fingerprint, card.fingerprint);
  assert.equal(back.warnings.some((line) => line.startsWith("Hermes comes from")), false);
  assert.equal(Date.parse(back.expiresAt) - s.env.clock, 10 * 60 * 1000, "a fresh 10 minutes");
  assert.equal(s.runManager.started.length, 0);
  // a Yes while it has no model is refused with the same sentence
  assert.equal((await yes(s, back)).error, "agent_needs_model");
  // the person chose a model in Setup (the answer is remembered for a few seconds)
  s.helperSetup.hasModelResult = true;
  s.env.clock += 6000;
  assert.equal((await s.manager.get(card.id)).blockedBy, null);
  assert.equal((await yes(s, back)).ok, true);
  await until(async () => (await stateOf(s, card.id)) === "working");
  assert.equal(s.helperSetup.startCalls.length, 1, "Hermes was installed once");
});

test("no usable model found by the runner: back to the question (not failed), Yes stays pressable and asks again, no loop without a click", async () => {
  const s = await makeTaskStack();
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  await until(() => s.runManager.started.length === 1);
  const first = s.runManager.started[0].id;
  // The quick check said "model there" (the sample one); the runner then found out that Hermes can't serve it.
  s.runManager.finish(first, "failed", [
    { type: "text", text: "never shown" },
    { type: "error", text: "Hermes has no AI model it can use yet, so nothing was started.", code: "needs_model" }
  ]);
  await until(async () => (await stateOf(s, card.id)) === "waiting_for_yes");
  const back = await s.manager.get(card.id);
  assert.equal(back.note, "Hermes is installed but has no AI model yet. Choose one in Setup, then answer Yes.");
  assert.equal(back.blockedBy, null, "no hard block: it would vanish at once or stay stuck after a model was chosen");
  assert.deepEqual([back.answer, back.runId, back.startedAt, back.endedAt, back.toolsUsed, back.elapsedSeconds], [null, null, null, null, [], 0]);
  assert.equal(Date.parse(back.expiresAt) - s.env.clock, 10 * 60 * 1000, "a fresh 10 minutes");
  assert.equal(back.fingerprint, card.fingerprint, "the same card: the same Yes");
  await sleep(60);
  assert.equal(s.runManager.started.length, 1, "nothing starts again without a Yes");
  // Yes again: the run is started once more (and so Hermes is asked again).
  assert.equal((await yes(s, back)).ok, true);
  await until(() => s.runManager.started.length === 2);
  assert.equal(await stateOf(s, card.id), "working");
  // This time it works.
  s.runManager.finish(s.runManager.started[1].id, "succeeded", [{ type: "result", text: "Done.", data: { outcome: "completed" } }]);
  await until(async () => (await stateOf(s, card.id)) === "done");
  const done = await s.manager.get(card.id);
  assert.equal(done.answer, "Done.");
  assert.notEqual(done.note, back.note);
});

test("no usable model: the same thing twice just comes back again, and Stop and 'Hermes's own words' stay out of it", async () => {
  const s = await makeTaskStack();
  const card = (await s.manager.ask(ASK)).task;
  for (const round of [1, 2]) {
    await yes(s, card);
    await until(() => s.runManager.started.length === round);
    s.runManager.finish(s.runManager.started[round - 1].id, "failed", [{ type: "error", text: "no model", code: "needs_model" }]);
    await until(async () => (await stateOf(s, card.id)) === "waiting_for_yes" && (await s.manager.get(card.id)).runId === null);
  }
  assert.equal(JSON.stringify(await s.manager.get(card.id)).includes("sk-"), false);
  // a plain failure with another code is still a failure
  await yes(s, card);
  await until(() => s.runManager.started.length === 3);
  s.runManager.finish(s.runManager.started[2].id, "failed", [{ type: "error", text: "boom", code: "other" }]);
  await until(async () => (await stateOf(s, card.id)) === "failed");
});

test("install: an installed Hermes without a model is refused at the Yes, and the answer is asked only once in a few seconds", async () => {
  const s = await makeTaskStack();
  let asked = 0;
  s.helperSetup.hasModel = async () => {
    asked += 1;
    return false;
  };
  const card = (await s.manager.ask(ASK)).task;
  for (let i = 0; i < 5; i += 1) assert.equal((await s.manager.get(card.id)).blockedBy.code, "agent_needs_model");
  assert.equal(asked, 1, "the 2-second poll does not start a process each time");
});

test("install: the safety level dropped to 0 during the install -> the task is not started", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  await yes(s, card);
  await until(() => s.helperSetup.isWaiting());
  s.env.level = 0;
  await endInstall(s);
  await until(async () => (await stateOf(s, card.id)) === "waiting_for_yes");
  assert.equal((await s.manager.get(card.id)).blockedBy.code, "execution_gate_off");
  assert.equal(s.runManager.started.length, 0);
});

test("install: no offer -> agent_not_installed with the reason; the folder appearing between card and Yes refuses the Yes", async () => {
  const offline = await missingStack({ ok: false, code: "agent_not_installed", message: "Could not reach hermes-agent.nousresearch.com; check your internet connection and try again." });
  const refused = await offline.manager.ask(ASK);
  assert.equal(refused.error, "agent_not_installed");
  assert.match(refused.message, /^Hermes is not installed on this computer, so nothing was started\. Could not reach hermes-agent\.nousresearch\.com/);
  assert.deepEqual(await offline.manager.list(), []);
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  s.helperSetup.offerResult = { ok: false, code: "agent_not_installed", message: "There is already a Hermes folder on this computer, but Agent OS can't find a working Hermes in it. Agent OS won't install over it. Open Setup to look at it." };
  const no = await yes(s, card);
  assert.equal(no.error, "agent_not_installed");
  assert.match(no.message, /won't install over it/);
  assert.equal(s.helperSetup.startCalls.length, 0);
  assert.equal(await stateOf(s, card.id), "waiting_for_yes");
  // a Hermes that appeared in the meantime is used as it is: no install
  s.hermes.detected = INSTALLED;
  assert.equal((await yes(s, card)).ok, true);
  await until(async () => (await stateOf(s, card.id)) === "working");
  assert.equal(s.helperSetup.startCalls.length, 0);
});

test("install: OpenClaw keeps its refusal and is never offered an install", async () => {
  const s = await makeTaskStack();
  s.openclaw.detected = { installed: false };
  s.helperSetup.offerResult = OFFER;
  const res = await s.manager.ask({ ...ASK, agent: "openclaw" });
  assert.equal(res.error, "agent_not_installed");
  assert.match(res.message, /Setup page, but it can't be limited to one task yet/);
  assert.equal(s.helperSetup.offers.length, 0);
  assert.equal(s.helperSetup.startCalls.length, 0);
});

test("install: canBeInstalled is true only for a missing Hermes with an offer", async () => {
  const s = await missingStack();
  assert.equal(await s.manager.canBeInstalled("hermes"), true);
  assert.equal(await s.manager.canBeInstalled("openclaw"), false);
  s.hermes.detected = INSTALLED;
  assert.equal(await s.manager.canBeInstalled("hermes"), false);
  const none = await makeTaskStack();
  none.hermes.detected = { installed: false };
  assert.equal(await none.manager.canBeInstalled("hermes"), false);
});

// ---- where the Yes came from (answeredIn: the window or the button in Claude Code) ------------------------------

test("answeredIn: null before a Yes, 'window' by default, 'chat' only when the chat route says so; the fingerprint does not depend on it", async () => {
  const s = await makeTaskStack();
  const a = (await s.manager.ask(ASK)).task;
  const b = (await s.manager.ask({ ...ASK, task: "Another" })).task;
  const c = (await s.manager.ask({ ...ASK, task: "Third" })).task;
  const d = (await s.manager.ask({ ...ASK, task: "Fourth" })).task;
  assert.equal(a.answeredIn, null);
  const fromWindow = await s.manager.answer(a.id, { answer: "yes", fingerprint: a.fingerprint });
  assert.equal(fromWindow.task.answeredIn, "window");
  // anything but "chat" counts as the window
  const odd = await s.manager.answer(b.id, { answer: "yes", fingerprint: b.fingerprint, from: "somewhere" });
  assert.equal(odd.task.answeredIn, "window");
  // the limit of helpers at once: make room for the next Yes
  await s.manager.stop(a.id, { byPerson: true });
  await s.manager.stop(b.id, { byPerson: true });
  const before = c.fingerprint;
  assert.equal(c.answeredIn, null);
  const chat = await s.manager.answer(c.id, { answer: "yes", fingerprint: before, from: "chat" });
  assert.equal(chat.task.answeredIn, "chat");
  assert.equal((await s.manager.get(c.id)).answeredIn, "chat");
  assert.equal(chat.task.fingerprint, before);
  // a No gives no answeredIn
  assert.equal((await s.manager.answer(d.id, { answer: "no", fingerprint: d.fingerprint, from: "chat" })).task.answeredIn, null);
});

test("answeredIn: a chat Yes survives the install (installing -> working), and is cleared when the question comes back", async () => {
  const s = await missingStack();
  const card = (await s.manager.ask(ASK)).task;
  const said = await s.manager.answer(card.id, { answer: "yes", fingerprint: card.fingerprint, from: "chat" });
  assert.equal(said.task.state, "installing");
  assert.equal(said.task.answeredIn, "chat");
  await endInstall(s);
  await until(async () => (await stateOf(s, card.id)) === "working");
  assert.equal((await s.manager.get(card.id)).answeredIn, "chat");

  const t = await missingStack();
  t.helperSetup.hasModelResult = false;
  const second = (await t.manager.ask(ASK)).task;
  await t.manager.answer(second.id, { answer: "yes", fingerprint: second.fingerprint, from: "chat" });
  await endInstall(t);
  await until(async () => (await stateOf(t, second.id)) === "waiting_for_yes");
  assert.equal((await t.manager.get(second.id)).answeredIn, null, "the question is open again, so nobody has said Yes to it");
});
