// The two looks both runners make at the process list: new programs under a terminal app (never ended, only reported), and,
// for OpenClaw, the commands it starts while a question to the person is open.
import assert from "node:assert/strict";
import test from "node:test";
import { createChildrenWatch, createTerminalWatch, isShell, listProcesses } from "../server/runtime/agents/process-watch.js";

const S = "Mon Dec 28 10:00:00 2026";
const row = (pid, ppid, command, start = S) => ({ pid, ppid, start, command });
const TERM = row(10, 1, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal");

test("listProcesses reads pid, ppid, start time and command, and is null when ps fails or says nothing", async () => {
  const run = (cmd, args, opts, cb) => cb(null, "  12   1 Mon Dec 28 10:00:00 2026 /bin/zsh -l\n  13  12 Mon Dec 28 10:00:01 2026 sleep 5\nbroken line\n");
  assert.deepEqual(await listProcesses(run), [row(12, 1, "/bin/zsh -l"), { pid: 13, ppid: 12, start: "Mon Dec 28 10:00:01 2026", command: "sleep 5" }]);
  assert.equal(await listProcesses((c, a, o, cb) => cb(new Error("x"), "")), null);
  assert.equal(await listProcesses((c, a, o, cb) => cb(null, "")), null);
});

test("terminal watch: only NEW programs under a terminal app count; what was there at the first look does not", () => {
  const watch = createTerminalWatch();
  watch.look([TERM, row(11, 10, "-zsh")]); // baseline: the person's own shell
  watch.look([TERM, row(11, 10, "-zsh"), row(20, 11, "npm run dev --port 3000")]);
  const found = watch.finish([TERM, row(11, 10, "-zsh"), row(20, 11, "npm run dev --port 3000")]);
  assert.deepEqual(found, [{ app: "Terminal", program: "npm run dev --port 3000" }]);
});

test("terminal watch: a program that ended is not reported; a reused pid with another start time is not the same program", () => {
  const watch = createTerminalWatch();
  watch.look([TERM]);
  watch.look([TERM, row(30, 10, "ls")]);
  assert.deepEqual(watch.finish([TERM]), []);
  const reused = createTerminalWatch();
  reused.look([TERM]);
  reused.look([TERM, row(30, 10, "ls")]);
  assert.deepEqual(reused.finish([TERM, row(30, 1, "other", "Mon Dec 28 11:00:00 2026")]), []);
});

test("terminal watch: the app's own helpers, other apps and a long command (cut at 60 characters, one line) are handled", () => {
  const watch = createTerminalWatch();
  const SAFARI = row(50, 1, "/Applications/Safari.app/Contents/MacOS/Safari");
  watch.look([TERM, SAFARI]);
  const long = `python3 ${"x".repeat(100)}\nsecond`;
  const rows = [TERM, SAFARI, row(51, 50, "/Applications/Safari.app/Contents/XPCServices/Web.xpc"), row(60, 10, "/System/Applications/Utilities/Terminal.app/Contents/Helpers/h"), row(61, 10, long)];
  watch.look(rows);
  const found = watch.finish(rows);
  assert.equal(found.length, 1, "Safari's children and the terminal's own helper are not a program run in a terminal");
  assert.equal(found[0].app, "Terminal");
  assert.ok(found[0].program.length <= 60 && !found[0].program.includes("\n"));
});

test("terminal watch: an editor that holds a terminal counts; a failed look changes nothing; nothing is ever ended", () => {
  const watch = createTerminalWatch();
  const CODE = row(70, 1, "/Applications/Visual Studio Code.app/Contents/MacOS/Electron");
  watch.look([CODE]);
  watch.look(null);
  watch.look([CODE, row(71, 70, "node server.js")]);
  assert.deepEqual(watch.finish([CODE, row(71, 70, "node server.js")]), [{ app: "Visual Studio Code", program: "node server.js" }]);
  assert.deepEqual(watch.finish(null), [], "an unreadable last look reports nothing it cannot confirm");
});

// ---- commands OpenClaw starts while a question is open -------------------------------------------------------------------
const ROOT = row(100, 1, "openclaw agent exec");
const GATE = row(200, 100, "node /app/openclaw-screen-gate.mjs /drv");
const DRIVER = row(201, 200, "/drv mcp --foreground");
const HELPER = row(300, 100, "node /x/openclaw-worker.js");

test("isShell: shells are shells, others are not", () => {
  for (const c of ["/bin/zsh -c ls", "bash -lc x", "-zsh", "/bin/sh"]) assert.equal(isShell(c), true, c);
  for (const c of ["node x.js", "/usr/bin/ssh", "sleep 5", "python3 shell.py"]) assert.equal(isShell(c), false, c);
});

test("children watch: a command already running when the question opens is No; the gate, its driver and OpenClaw's own helper are not commands", () => {
  const watch = createChildrenWatch({ rootPid: 100 });
  const quiet = [ROOT, GATE, DRIVER, HELPER];
  assert.deepEqual(watch.open(quiet, { pid: 200, start: S }), { ok: true });
  const running = [...quiet, row(400, 100, "/bin/zsh -c npm start"), row(401, 400, "node server.js")];
  const again = createChildrenWatch({ rootPid: 100 });
  assert.equal(again.open(running, { pid: 200, start: S }).ok, false, "a shell under OpenClaw is a command");
  const below = createChildrenWatch({ rootPid: 100 });
  assert.equal(below.open([...quiet, row(402, 300, "/bin/bash -c x")], { pid: 200, start: S }).ok, false, "a shell under the helper too");
});

test("children watch: a new child after opening is No; the same ones stay fine; an unreadable look is No", () => {
  const watch = createChildrenWatch({ rootPid: 100 });
  const quiet = [ROOT, GATE, DRIVER, HELPER];
  watch.open(quiet, { pid: 200, start: S });
  assert.equal(watch.check(quiet).ok, true);
  assert.equal(watch.check([...quiet, row(500, 100, "sleep 1")]).ok, false);
  assert.equal(watch.check(null).ok, false);
  assert.equal(createChildrenWatch({ rootPid: 100 }).open(null, { pid: 200, start: S }).ok, false);
});

test("children watch: excluded by exact pid AND start time, never by name: another program with the gate's pid but another start is a child", () => {
  const watch = createChildrenWatch({ rootPid: 100 });
  watch.open([ROOT, GATE, DRIVER], { pid: 200, start: S });
  assert.equal(watch.check([ROOT, row(200, 100, "node /app/openclaw-screen-gate.mjs", "Mon Dec 28 12:00:00 2026")]).ok, false);
  // a program that merely carries the gate's name is not excluded
  const named = createChildrenWatch({ rootPid: 100 });
  named.open([ROOT, GATE], { pid: 200, start: S });
  assert.equal(named.check([ROOT, GATE, row(600, 100, "node /app/openclaw-screen-gate.mjs fake")]).ok, false);
});
