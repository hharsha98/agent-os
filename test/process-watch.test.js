// The two looks both runners make at the process list: new programs under a terminal app (never ended, only reported), and,
// for OpenClaw, the commands it starts while a question to the person is open.
import assert from "node:assert/strict";
import test from "./helpers/posix-test.js";
import { cleanUpLeftovers, createChildrenWatch, createTerminalWatch, createWorkerWatch, isShell, listProcesses, readStartTime, rememberDescendants } from "../server/runtime/agents/process-watch.js";

const S = "Mon Dec 28 10:00:00 2026";
const row = (pid, ppid, command, start = S) => ({ pid, ppid, start, command });
const TERM = row(10, 1, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal");

test("listProcesses reads pid, ppid, start time and command, and is null when ps fails or says nothing", async () => {
  const run = (cmd, args, opts, cb) => cb(null, "  12   1 Mon Dec 28 10:00:00 2026 /bin/zsh -l\n  13  12 Mon Dec 28 10:00:01 2026 sleep 5\nbroken line\n");
  assert.deepEqual(await listProcesses(run), [{ ...row(12, 1, "/bin/zsh -l"), pgid: null }, { pid: 13, ppid: 12, pgid: null, start: "Mon Dec 28 10:00:01 2026", command: "sleep 5" }]);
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

const HELPERS = ["node /x/openclaw-worker.js"]; // an exact start-up helper of OpenClaw, as a test says it
const started = (extra = {}) => {
  const watch = createChildrenWatch({ rootPid: 100, ownHelpers: HELPERS, ...extra });
  watch.baseline([ROOT, GATE, DRIVER, HELPER], { pid: 200 });
  return watch;
};

test("children watch: what ran at the gate's FIRST hello is OpenClaw's own; a command that is new when a question opens is No", () => {
  const watch = started();
  const quiet = [ROOT, GATE, DRIVER, HELPER];
  assert.deepEqual(watch.open(quiet, { pid: 200, start: S }), { ok: true });
  // `zsh -c "sleep 4"` shows up as `sleep 4`: no shell is needed above it any more
  const running = createChildrenWatch({ rootPid: 100, ownHelpers: HELPERS });
  running.baseline(quiet, { pid: 200 });
  assert.equal(running.open([...quiet, row(400, 100, "sleep 4")], { pid: 200, start: S }).ok, false, "a bare command under OpenClaw");
  const nested = createChildrenWatch({ rootPid: 100, ownHelpers: HELPERS });
  nested.baseline(quiet, { pid: 200 });
  assert.equal(nested.open([...quiet, row(402, 300, "python3 job.py")], { pid: 200, start: S }).ok, false, "14: a child of a baseline process that is not in the baseline is a command");
});

test("children watch: a new child after opening is No; the same ones stay fine; an unreadable look is No; no baseline is No", () => {
  const watch = started();
  const quiet = [ROOT, GATE, DRIVER, HELPER];
  watch.open(quiet, { pid: 200, start: S });
  assert.equal(watch.check(quiet).ok, true);
  assert.equal(watch.check([...quiet, row(500, 100, "sleep 1")]).ok, false);
  assert.equal(watch.check(null).ok, false);
  assert.equal(started().open(null, { pid: 200, start: S }).ok, false);
  assert.equal(createChildrenWatch({ rootPid: 100 }).open(quiet, { pid: 200, start: S }).ok, false, "no first hello yet");
});

test("13: a process below OpenClaw before the first hello that is neither the gate nor an exact known helper makes every question No", () => {
  const strange = createChildrenWatch({ rootPid: 100, ownHelpers: HELPERS });
  strange.baseline([ROOT, GATE, DRIVER, HELPER, row(310, 100, "sleep 99")], { pid: 200 });
  assert.equal(strange.open([ROOT, GATE, DRIVER, HELPER, row(310, 100, "sleep 99")], { pid: 200, start: S }).ok, false);
  // a loose name match is not enough: same program, other arguments
  const loose = createChildrenWatch({ rootPid: 100, ownHelpers: HELPERS });
  loose.baseline([ROOT, GATE, row(300, 100, "node /x/openclaw-worker.js --evil")], { pid: 200 });
  assert.equal(loose.open([ROOT, GATE, row(300, 100, "node /x/openclaw-worker.js --evil")], { pid: 200, start: S }).ok, false);
  // with no known helpers at all the same rows are not explained either
  const none = createChildrenWatch({ rootPid: 100 });
  none.baseline([ROOT, GATE, HELPER], { pid: 200 });
  assert.equal(none.open([ROOT, GATE, HELPER], { pid: 200, start: S }).ok, false);
  // what started the gate (its parents below OpenClaw) is explained by being its parent
  const host = createChildrenWatch({ rootPid: 100 });
  const rows = [ROOT, row(150, 100, "node /x/mcp-host.js"), row(200, 150, "node /app/openclaw-screen-gate.mjs /drv"), DRIVER];
  host.baseline(rows, { pid: 200 });
  assert.equal(host.open(rows, { pid: 200, start: S }).ok, true);
  // an unreadable first look is no baseline
  const bad = createChildrenWatch({ rootPid: 100 });
  bad.baseline(null, { pid: 200 });
  assert.equal(bad.open([ROOT, GATE], { pid: 200, start: S }).ok, false);
});

// The real programs below OpenClaw 2026.12.22 when the gate says hello (seen live on 2026-12-28; long values shortened).
const DIST = "/Users/x/.agent-os/node/lib/node_modules/openclaw/dist";
const NODE = "/Users/x/.agent-os/node/bin/node";
const RELAY = `${NODE} ${DIST}/process/supervisor/service-child-relay.js`;
const ANCHOR = `${NODE} ${DIST}/process/supervisor/service-child-group-anchor.js`;
const REAL = [
  ROOT,
  row(110, 100, `${NODE} ${DIST}/infra/directory-watch-host.worker.js 100`),
  row(111, 100, `${NODE} ${DIST}/infra/sqlite-readonly-location.worker.js abc session def`),
  row(120, 100, RELAY), row(121, 120, ANCHOR),
  row(122, 121, "/Users/x/.local/bin/claude --mcp-config /var/folders/7n/q/T/openclaw-cli-mcp-XA0MPR/mcp.json --effort high --strict-mcp-config"),
  row(130, 100, RELAY), row(131, 130, ANCHOR),
  row(200, 131, "/n/bin/node /p/openclaw-screen-gate.mjs /drv"), DRIVER, row(202, 201, "<defunct>")
];
const real = (rows = REAL) => {
  const watch = createChildrenWatch({ rootPid: 100 });
  watch.baseline(rows, { pid: 200 });
  return watch;
};

test("the real start-up programs of OpenClaw are explained, so a question can be asked", () => {
  const watch = real();
  assert.deepEqual(watch.open(REAL, { pid: 200, start: S }), { ok: true });
  // its short-lived own programs that come and go later are no commands of the helper
  const later = [...REAL, row(140, 100, `${NODE} ${DIST}/infra/sqlite-readonly-location.worker.js x`), row(141, 131, "(pgrep)"), row(142, 131, "/usr/bin/pgrep -g 131"), row(143, 100, "<defunct>")];
  assert.equal(watch.check(later).ok, true);
});

test("OpenClaw starts the gate twice (a short trial first) and its claude program in between: the question can still be asked", () => {
  const trial = [ROOT, row(180, 100, RELAY), row(181, 180, ANCHOR), row(182, 181, "/n/bin/node /p/openclaw-screen-gate.mjs /drv"), row(183, 182, "(cua-driver)")];
  const first = () => {
    const watch = createChildrenWatch({ rootPid: 100 });
    assert.equal(watch.baseline(trial, { pid: 182 }).ok, true);
    return watch;
  };
  assert.deepEqual(first().open(REAL, { pid: 200, start: S }), { ok: true });
  for (const more of [[row(150, 100, RELAY)], [row(150, 100, RELAY), row(151, 150, ANCHOR), row(152, 151, "sleep 99")], [row(153, 121, "sleep 99")]])
    assert.equal(first().open([...REAL, ...more], { pid: 200, start: S }).ok, false, more.at(-1).command);
});

test("a command OpenClaw runs is still a command: before the hello, at the question, and below any of its own programs", () => {
  const command = [row(150, 100, RELAY), row(151, 150, ANCHOR), row(152, 151, "sleep 99")];
  assert.equal(real([...REAL, ...command]).open([...REAL, ...command], { pid: 200, start: S }).ok, false, "before the hello");
  assert.equal(real().open([...REAL, ...command], { pid: 200, start: S }).ok, false, "at the question");
  assert.equal(real().open([...REAL, command[0]], { pid: 200, start: S }).ok, false, "a new starter alone is a command that begins");
  for (const parent of [110, 111, 122, 131]) assert.equal(real().open([...REAL, row(160, parent, "python3 job.py")], { pid: 200, start: S }).ok, false, `below ${parent}`);
});

test("look-alikes of OpenClaw's programs are not explained", () => {
  for (const command of [
    "node /tmp/directory-watch-host.worker.js 100",
    `${NODE} --import /tmp/evil.mjs ${DIST}/infra/directory-watch-host.worker.js 100`,
    `/bin/sh -c ${NODE} ${DIST}/infra/directory-watch-host.worker.js`,
    `${NODE} ${DIST}/../../evil/x.worker.js`,
    `${NODE} ${DIST}/cli/run.js`,
    "/Users/x/.local/bin/claude -p hello",
    "/bin/zsh -c claude --mcp-config /q/openclaw-cli-mcp-X/mcp.json --strict-mcp-config",
    "pgrep -f x"
  ]) assert.equal(real([...REAL, row(170, 100, command)]).open(REAL, { pid: 200, start: S }).ok, false, command);
});

test("a program whose command line can't be read yet is a command as soon as a second look sees it again", () => {
  const starting = [...REAL, row(180, 100, "(node)")];
  const watch = real();
  assert.deepEqual(watch.open(starting, { pid: 200, start: S }), { ok: true, again: true });
  assert.equal(watch.check(starting).ok, false);
  const brief = real();
  brief.open(starting, { pid: 200, start: S });
  assert.deepEqual(brief.check(REAL), { ok: true });
});

test("13: the baseline comes only from the FIRST hello; a second one (a restarted gate) never makes a new one", () => {
  const watch = started();
  const quiet = [ROOT, GATE, DRIVER, HELPER];
  watch.baseline([...quiet, row(777, 100, "sleep 5")], { pid: 200 }); // a second hello with a command running
  assert.equal(watch.open([...quiet, row(777, 100, "sleep 5")], { pid: 200, start: S }).ok, false, "the sleep is still a command");
});

test("children watch: excluded by exact pid AND start time, never by name: another program with the gate's pid but another start is a child", () => {
  const watch = started();
  watch.open([ROOT, GATE, DRIVER, HELPER], { pid: 200, start: S });
  assert.equal(watch.check([ROOT, row(200, 100, "node /app/openclaw-screen-gate.mjs", "Mon Dec 28 12:00:00 2026"), HELPER]).ok, false);
  const named = started();
  named.open([ROOT, GATE, HELPER], { pid: 200, start: S });
  assert.equal(named.check([ROOT, GATE, HELPER, row(600, 100, "node /app/openclaw-screen-gate.mjs fake")]).ok, false);
  // what the gate's driver starts later is below the gate and fine
  assert.equal(named.check([ROOT, GATE, HELPER, row(601, 200, "driver helper")]).ok, true);
});

test("terminal watch: programs below an iTermServer process count as below iTerm2, wherever its program lies", () => {
  const server = row(90, 1, "/Users/h/Library/Application Support/iTerm2/iTermServer-3.5.0 /tmp/sock");
  const iterm = row(91, 1, "/Applications/iTerm.app/Contents/MacOS/iTerm2");
  const watch = createTerminalWatch();
  watch.look([iterm, server]);
  const rows = [iterm, server, row(92, 90, "-zsh"), row(93, 92, "npm run dev")];
  watch.look(rows);
  assert.deepEqual(watch.finish(rows).map((f) => f.app), ["iTerm2"]);
});

// ---- the program of a Hermes task that runs with its own settings (python3 -m agent.managed_worker) ---------------------------
const GW = row(500, 1, "/opt/py/bin/python3 -m hermes_cli gateway run");
const OLD_WORKER = row(550, 500, "/opt/py/bin/python3 -m agent.managed_worker", "Mon Dec 28 09:00:00 2026");
const WORKER = row(600, 500, "/opt/py/bin/python3 -m agent.managed_worker", "Mon Dec 28 10:05:00 2026");
const SHELL = row(701, 600, "/bin/zsh -lic set +m; __hermes_exit_file=/tmp/x sleep 71", "Mon Dec 28 10:05:03 2026");
const SLEEP = row(702, 701, "sleep 71", "Mon Dec 28 10:05:03 2026");
const SHELL_ORPHAN = { ...SHELL, ppid: 1 }; // the worker is gone: launchd has it now
const withBase = () => {
  const watch = createWorkerWatch({ hermesHome: "/Users/h/.hermes" });
  watch.baseline([GW, OLD_WORKER]);
  return watch;
};

test("worker watch: a background command outlives the worker; it stays known through its ppid 1, and words show the leaf", () => {
  const watch = withBase();
  watch.look([GW, OLD_WORKER, WORKER]);
  watch.look([GW, OLD_WORKER, WORKER, SHELL, SLEEP]);
  const after = [GW, OLD_WORKER, SHELL_ORPHAN, SLEEP]; // worker has ended
  watch.look(after);
  assert.equal(watch.problem(), null);
  assert.deepEqual(watch.alive(after).map((e) => e.pid), [701, 702], "both shell and child are known");
  assert.deepEqual(watch.leaves(after).map((e) => e.command), ["sleep 71"], "only the child is worded, never the wrapper line");
  const shellOnly = [GW, SHELL_ORPHAN];
  assert.deepEqual(watch.leaves(shellOnly).map((e) => e.pid), [701], "a shell whose child is gone is itself the leaf");
});

test("worker watch: nothing left after the worker -> nothing alive and no problem", () => {
  const watch = withBase();
  watch.look([GW, WORKER, SHELL, SLEEP]);
  watch.look([GW]);
  assert.deepEqual(watch.alive([GW]), []);
  assert.equal(watch.problem(), null);
});

test("worker watch: the worker that was already there at the baseline is never ours (pid AND start)", () => {
  const watch = withBase();
  watch.look([GW, OLD_WORKER]);
  assert.equal(watch.problem(), "not seen");
  const reused = createWorkerWatch();
  reused.baseline([GW, OLD_WORKER]);
  reused.look([GW, { ...OLD_WORKER, start: "Mon Dec 28 10:06:00 2026" }]); // same pid, another start: a new worker
  assert.equal(reused.problem(), null);
});

test("worker watch: two new workers -> ambiguous; none ever -> not seen; baseline or every look failed -> no look", () => {
  const two = withBase();
  two.look([GW, WORKER, row(650, 500, "/opt/py/bin/python3 -m agent.managed_worker --x", "Mon Dec 28 10:05:01 2026")]);
  assert.equal(two.problem(), "ambiguous");
  const none = withBase();
  none.look([GW]);
  assert.equal(none.problem(), "not seen");
  const noBase = createWorkerWatch();
  noBase.baseline(null);
  noBase.look([GW, WORKER]);
  assert.equal(noBase.problem(), "no look");
  const failing = withBase();
  failing.look(null);
  failing.look(undefined);
  assert.equal(failing.problem(), "no look");
  assert.equal(withBase().problem(), "no look", "no look at all");
  const some = withBase();
  some.look(null);
  some.look([GW, WORKER]);
  assert.equal(some.problem(), null, "one good look is enough");
});

test("worker watch: a failed look changes nothing that is known; a program with a reused pid and another start is not alive", () => {
  const watch = withBase();
  watch.look([GW, WORKER, SHELL, SLEEP]);
  watch.look(null);
  const reused = [GW, { ...SHELL_ORPHAN, start: "Mon Dec 28 11:00:00 2026" }, { ...SLEEP, start: "Mon Dec 28 11:00:00 2026" }];
  assert.deepEqual(watch.alive(reused), []);
  assert.deepEqual(watch.alive(null), []);
});

test("worker watch: Hermes's own screen driver and what is below it are not a program of the task", () => {
  const watch = withBase();
  const driver = row(800, 600, "/Users/h/.hermes/tools/cua-driver-0.4/bin/cua-driver serve", "Mon Dec 28 10:05:01 2026");
  const below = row(801, 800, "/usr/bin/screencapture -x", "Mon Dec 28 10:05:02 2026");
  const other = row(810, 600, "/Library/x/tools/cua-driver-0.4/bin/cua-driver serve", "Mon Dec 28 10:05:01 2026");
  const rows = [GW, WORKER, driver, below, SHELL];
  watch.look(rows);
  assert.deepEqual(watch.alive(rows).map((e) => e.pid), [701]);
  const homed = createWorkerWatch({ hermesHome: "/opt/hh" });
  homed.baseline([GW]);
  const own = row(820, 600, "/opt/hh/tools/cua-driver-9/cua-driver", "Mon Dec 28 10:05:01 2026");
  homed.look([GW, WORKER, own, row(821, 820, "child", "Mon Dec 28 10:05:02 2026"), other]);
  assert.deepEqual(homed.alive([GW, WORKER, own, row(821, 820, "child", "Mon Dec 28 10:05:02 2026"), other]).map((e) => e.pid), [810], "only the path in HERMES_HOME or ~/.hermes/tools counts");
});

test("worker watch: commandRunning is true only when a shell lives below the worker", () => {
  const watch = withBase();
  watch.look([GW, WORKER]);
  assert.equal(watch.commandRunning([GW, WORKER]), false);
  const helper = row(900, 600, "/opt/py/bin/python3 -c helper", "Mon Dec 28 10:05:01 2026");
  assert.equal(watch.commandRunning([GW, WORKER, helper]), false, "the worker's own helper is no command");
  assert.equal(watch.commandRunning([GW, WORKER, helper, SHELL, SLEEP]), true);
  assert.equal(watch.commandRunning([GW, OLD_WORKER, SHELL_ORPHAN]), false, "a shell with no new worker above it is not ours to say");
  assert.equal(watch.commandRunning(null), null, "unreadable is not a No: the caller asks");
});

test("worker watch: protected pids are the worker, its gateway and never pid 1", () => {
  const watch = withBase();
  watch.look([GW, WORKER, SHELL]);
  const protectedPids = watch.protectedPids([GW, WORKER, SHELL]);
  assert.ok(protectedPids.has(600) && protectedPids.has(500));
  assert.ok(!protectedPids.has(701));
});

// ---- ending remembered programs (moved from the OpenClaw runner) -------------------------------------------------------------

test("cleanUpLeftovers (shared): ends shell AND child by exact pid and start; a reused pid is never signalled; pid <= 1, ourselves and protected pids never", async () => {
  const live = new Map([[701, "S1"], [702, "S1"], [703, "NEW"], [704, "S1"], [1, "S1"], [process.pid, "S1"]]);
  const sent = [];
  const kill = (pid, signal) => {
    sent.push([pid, signal]);
    if (signal === "SIGTERM" || signal === "SIGKILL") live.delete(pid);
  };
  const readStart = async (pid) => (live.has(pid) ? { state: "ok", start: live.get(pid) } : { state: "gone" });
  const entries = [
    { pid: 701, start: "S1", command: "zsh" },
    { pid: 702, start: "S1", command: "sleep 71" },
    { pid: 703, start: "OLD", command: "reused" },
    { pid: 704, start: "S1", command: "gateway" },
    { pid: 1, start: "S1", command: "init" },
    { pid: process.pid, start: "S1", command: "me" }
  ];
  const result = await cleanUpLeftovers(entries, { kill, readStart, sleep: async () => {}, protect: new Set([704]) });
  assert.deepEqual(sent, [[701, "SIGTERM"], [702, "SIGTERM"]]);
  assert.deepEqual(result.ended.map((e) => e.pid), [701, 702]);
  assert.deepEqual(result.stuck, []);
  assert.equal(live.get(703), "NEW");
});

test("cleanUpLeftovers (shared): one that ignores SIGTERM gets SIGKILL after the wait; one that cannot be ended is reported as stuck", async () => {
  let clock = 0;
  const live = new Map([[10, "A"], [11, "A"]]);
  const sent = [];
  const kill = (pid, signal) => {
    sent.push([pid, signal]);
    if (signal === "SIGKILL" && pid === 10) live.delete(pid);
  };
  const readStart = async (pid) => (live.has(pid) ? { state: "ok", start: "A" } : { state: "gone" });
  const result = await cleanUpLeftovers([{ pid: 10, start: "A", command: "a" }, { pid: 11, start: "A", command: "b" }], { kill, readStart, sleep: async (ms) => (clock += ms), now: () => clock });
  assert.ok(sent.some(([pid, s]) => pid === 10 && s === "SIGKILL"));
  assert.deepEqual(result.ended.map((e) => e.pid), [10]);
  assert.deepEqual(result.stuck.map((e) => e.pid), [11]);
});

test("rememberDescendants and readStartTime are the shared ones", async () => {
  const remembered = new Map();
  rememberDescendants([GW, WORKER, SHELL, SLEEP], remembered, 600);
  assert.deepEqual([...remembered.values()].map((e) => e.pid), [701, 702]);
  assert.deepEqual(await readStartTime(1, (c, a, o, cb) => cb(null, " Mon Dec 28 10:00:00 2026\n")), { state: "ok", start: "Mon Dec 28 10:00:00 2026" });
});
