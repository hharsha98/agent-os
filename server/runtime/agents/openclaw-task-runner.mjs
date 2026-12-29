// The small program a handed-over OpenClaw task runs as. Agent OS starts it as `node openclaw-task-runner.mjs`, writes
// ONE line of JSON on its standard input { openclawPath, args, prompt, cwd, budgetSeconds } and keeps that pipe open.
//
// Why it exists: `openclaw agent exec` has no pipe back to Agent OS that tells it "I am gone". If Agent OS is killed
// (kill -9, a crash), a plain OpenClaw would go on alone for up to 30 minutes with full access. This program sits between
// them and watches the pipe: when the pipe closes (Agent OS stopped it, quit, or died), OpenClaw is stopped.
//
// How it stops OpenClaw (measured on a real OpenClaw): SIGTERM ends OpenClaw AND the command it runs within a second;
// SIGKILL would leave that command running. So SIGTERM goes first and alone. Only if OpenClaw is still there 10 s later
// is its whole tree killed, and then one line on stderr says a program may still be running. This program never exits
// before OpenClaw has.
//
// Programs OpenClaw leaves behind: OpenClaw reports no list of the commands it started, so a task could end "done" while a
// command it put in the background still runs. While OpenClaw runs, this program looks about once a second at the process
// list and remembers every descendant of OpenClaw (pid AND start time, so a reused pid is never mistaken for one of them),
// also those whose parent has ended since. When OpenClaw has exited, the remembered programs that still run are ended
// (SIGTERM, up to 3 s, then SIGKILL), and one line on stderr says so for each. POSIX only.
// Limits: a program started and orphaned between two looks is not seen, and neither is one handed to launchd (`open`,
// launchctl, cron): it was never a descendant. The identity (pid and start time) is read again right before each signal.
//
// It must NEVER be imported by server code: in the packed app the whole server is one file, and the "am I the main
// file?" check below would be true for it. scripts/build-server-bundle.mjs bundles this file as its own entry, and a
// test scans server/**/*.js for imports of it. The task text goes in on OpenClaw's stdin, never in argv.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../process-tree.js";
import { askEventLine, isEventWord } from "./openclaw-ask-line.js";
import {
  END_WAIT_MS,
  LOOK_EVERY_MS,
  STUCK_LINES_MAX,
  cleanUpLeftovers as shared,
  createChildrenWatch,
  createTerminalWatch,
  listProcesses,
  readStartTime,
  rememberDescendants
} from "./process-watch.js";
import { ASK_TIMEOUT_MS, createQuestionDesk, createQuietLog } from "./step-questions.js";

// How long after OpenClaw's own limit (budgetSeconds) this program stops it by itself, if OpenClaw has not ended.
export const STOP_AFTER_EXTRA_SECONDS = 30;
// How long OpenClaw gets to end after SIGTERM before its whole tree is killed.
export const GRACE_BEFORE_KILL_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function stopAfterMs(budgetSeconds) {
  return (Number(budgetSeconds) + STOP_AFTER_EXTRA_SECONDS) * 1000;
}

// A program that ended from a signal has no exit code; the usual shell number is 128 + the signal's number.
export function exitCodeAfter(code, signal) {
  if (typeof code === "number") return code;
  const number = signal ? os.constants.signals[signal] : 0;
  return 128 + (number || 0);
}

// The job line -> { ok: true, job } or { ok: false, message }. Nothing is started from a line that is not complete.
export function parseJobLine(line) {
  let job;
  try {
    job = JSON.parse(line);
  } catch {
    return { ok: false, message: "The OpenClaw task runner got a job line that is not valid JSON." };
  }
  const good =
    job &&
    typeof job === "object" &&
    !Array.isArray(job) &&
    typeof job.openclawPath === "string" &&
    job.openclawPath &&
    Array.isArray(job.args) &&
    job.args.every((arg) => typeof arg === "string") &&
    typeof job.prompt === "string" &&
    typeof job.cwd === "string" &&
    typeof job.budgetSeconds === "number" &&
    Number.isFinite(job.budgetSeconds);
  if (!good) return { ok: false, message: "The OpenClaw task runner got a job line with something missing." };
  // The run's word for every line we write for Agent OS. Without it nothing could be told from OpenClaw's own text, so nothing starts.
  if (!isEventWord(job.eventWord)) return { ok: false, message: "The OpenClaw task runner got a job line without the run's word." };
  const { openclawPath, args, prompt, cwd, budgetSeconds, eventWord } = job;
  const out = { openclawPath, args, prompt, cwd, budgetSeconds, eventWord };
  // A full task: programs started under a terminal are reported (never ended).
  if (job.terminals === true) out.terminals = true;
  // "Don't ask me during a full task": only an exact false counts, and only with the screen (without it there is nothing to ask about).
  if (job.askSteps === false && job.gate !== undefined) out.askSteps = false;
  // A full task with the screen: where the question channel is. The folder is the runner's to create; the socket lies inside it.
  if (job.gate !== undefined) {
    const g = job.gate;
    const fine =
      g && typeof g === "object" && typeof g.dir === "string" && typeof g.socket === "string" && typeof g.token === "string" &&
      path.isAbsolute(g.dir) && g.socket === path.join(g.dir, "g.sock") && g.token.length >= 16 && Buffer.byteLength(g.socket) < 100;
    if (!fine) return { ok: false, message: "The OpenClaw task runner got a job line with a bad question channel." };
    out.gate = { dir: g.dir, socket: g.socket, token: g.token };
  }
  return { ok: true, job: out };
}

// ---- programs OpenClaw left running -----------------------------------------------------------------------------------

export { listProcesses, readStartTime, rememberDescendants };
export { LOOK_EVERY_MS, END_WAIT_MS, STUCK_LINES_MAX };
const normal = (text) => String(text).replace(/\s+/g, " ").trim();

// The shared clean-up (process-watch.js), told as events through the one writer. Never touches pid <= 1 or itself.
export async function cleanUpLeftovers(entries, deps = {}) {
  const writeEvent = deps.writeEvent || ((event) => writeEventLine(event));
  const { ended, stuck } = await shared(entries, deps);
  const oneLine = (entry) => normal(entry.command).slice(0, 60);
  for (const entry of ended.slice(0, 5)) writeEvent({ type: "system", data: { endedProgram: oneLine(entry) } });
  // EVERY program that could not be ended gets its own event, up to 20, then one for the rest. pid and start time are for the later check; they are not shown.
  for (const entry of stuck.slice(0, STUCK_LINES_MAX)) writeEvent({ type: "system", data: { leftover: oneLine(entry), pid: entry.pid, start: entry.start } });
  if (stuck.length > STUCK_LINES_MAX) writeEvent({ type: "system", data: { moreCouldNotEnd: stuck.length - STUCK_LINES_MAX } });
}
// After the clean-up the processes are looked at again: a program that a leftover started while it was being ended is a
// descendant too, and is followed and ended, in up to this many rounds.
export const CLEANUP_ROUNDS = 3;

// Looks while OpenClaw runs; finish() looks once more and cleans up.
function watchDescendants(rootPid, deps = {}) {
  const remembered = new Map();
  const terminals = deps.terminals ? createTerminalWatch() : null;
  let lastRows = null;
  let worked = 0;
  let timer = null;
  let inflight = null;
  let stopped = false;
  let rootAlive = true;
  const look = async () => {
    const rows = await listProcesses(deps.run);
    if (!rows) return;
    lastRows = rows;
    terminals?.look(rows); // new programs under a terminal app: reported at the end, never ended
    worked += 1;
    rememberDescendants(rows, remembered, rootAlive ? rootPid : 0);
    if (rootAlive) deps.onRows?.(rows);
  };
  const loop = () => {
    if (stopped) return;
    inflight = look().catch(() => {}).then(() => {
      inflight = null;
      if (stopped) return;
      timer = setTimeout(loop, LOOK_EVERY_MS);
      timer.unref?.();
    });
  };
  loop();
  return {
    async finish() {
      stopped = true;
      clearTimeout(timer);
      await inflight;
      rootAlive = false; // OpenClaw is gone: its pid may already belong to another program
      await look().catch(() => {});
      if (!worked) {
        (deps.writeEvent || writeEventLine)({ type: "system", data: { leftoverUnchecked: true } });
        return;
      }
      // What was started under a terminal and still runs: reported, never ended (the person may be typing there).
      for (const found of terminals?.finish(lastRows) || []) (deps.writeEvent || writeEventLine)({ type: "system", data: { terminalUsed: found.app, program: found.program } });
      const handled = new Set();
      const takeFresh = () => {
        const fresh = [...remembered.entries()].filter(([key]) => !handled.has(key));
        for (const [key] of fresh) handled.add(key);
        return fresh.map(([, entry]) => entry);
      };
      const cleanDeps = { ...deps, observe: () => look().catch(() => {}) };
      await cleanUpLeftovers(takeFresh(), cleanDeps);
      if (!remembered.size) return; // nothing was ever started: no second look
      // Look again: what a leftover started while it was ended is a descendant too. Up to 3 rounds; something still there after
      // that is reported as a program that could not be ended.
      for (let round = 1; round <= CLEANUP_ROUNDS + 1; round += 1) {
        await look().catch(() => {});
        const fresh = takeFresh();
        if (!fresh.length) break;
        if (round > CLEANUP_ROUNDS) {
          // the last look still found new programs: they could not be ended
          const writeEvent = deps.writeEvent || writeEventLine;
          for (const entry of fresh.slice(0, STUCK_LINES_MAX)) writeEvent({ type: "system", data: { leftover: normal(entry.command).slice(0, 60), pid: entry.pid, start: entry.start } });
          if (fresh.length > STUCK_LINES_MAX) writeEvent({ type: "system", data: { moreCouldNotEnd: fresh.length - STUCK_LINES_MAX } });
          break;
        }
        await cleanUpLeftovers(fresh, cleanDeps);
      }
    }
  };
}

// ---- the question channel (full task with the screen) ------------------------------------------------------------------
// The screen gate (openclaw-screen-gate.mjs) asks the person through this program: it connects to a unix socket in a fresh
// folder that only this user can enter, sends the token and one question as one JSON line, and gets one line back {allow}.
// The question becomes an event line on stderr (`AGENT_OS_EVENT <json>`: OpenClaw's stdout is OpenClaw's own document) and
// the answer comes from Agent OS on this program's input. Everything is removed at the end.
// A command that OpenClaw runs through its OWN command tool is not visible here while it works: only the gate's screen calls
// are questions. This is a brake against mistakes, not a wall.
let lastStderrChar = "\n";
let eventWord = null; // this run's word, from the job line; never written anywhere but in our own event lines
// The ONE writer for everything this runner says to Agent OS. Our own lines always start on a new line, even when OpenClaw's last text had
// no line break, and always carry the run's word.
export function writeEventLine(event, write = (text) => process.stderr.write(text), word = eventWord) {
  write(`${lastStderrChar === "\n" ? "" : "\n"}${askEventLine(event, word)}\n`);
  lastStderrChar = "\n";
}
// Plain text of our own (no event), also on a line of its own.
function writeTextLine(text) {
  process.stderr.write(`${lastStderrChar === "\n" ? "" : "\n"}${text}\n`);
  lastStderrChar = "\n";
}
const noteStderr = (chunk) => {
  const last = chunk[chunk.length - 1];
  if (last !== undefined) lastStderrChar = last === 10 || last === "\n" ? "\n" : "x";
};

function tokenFits(given, token) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The real folder of the OpenClaw that is started (.../node_modules/openclaw), or null when it does not lie in such a folder (a wrapper script).
export function folderOfOpenclaw(openclawPath) {
  try {
    return /^(\/.*\/node_modules\/openclaw)\/[^/]+$/.exec(realpathSync(openclawPath))?.[1] ?? null;
  } catch {
    return null;
  }
}

// -> { desk, close() }. `desk` answers/asks; the server listens on gate.socket.
export function openQuestionChannel(gate, { write = writeEventLine, timeoutMs = ASK_TIMEOUT_MS, rootPid = null, list = listProcesses, everyMs = 250, ownHelpers = undefined, askSteps = true, openclawFolder = null } = {}) {
  // The person's switch (job.askSteps === false): the gate sends a note for each step it allowed, and each becomes one line. Never otherwise.
  const quiet = askSteps === false ? createQuietLog(write) : null;
  // While a question is open what OpenClaw runs is watched: the look at the gate's FIRST hello is the baseline (OpenClaw's own helpers); at the
  // opening, every 250 ms, and once more right before a Yes is passed on, every program below OpenClaw that is not in the baseline is a command, and
  // makes the question No ("other_step"). No hello, a look that fails, or something unexplained before the hello is No too. A command that starts and
  // ends between two looks is missed, and OpenClaw's own command calls are not seen at all while it works (only the gate's screen calls are
  // questions), so this is a brake against mistakes, not a wall. No process is ever paused.
  const children = rootPid ? createChildrenWatch({ rootPid, openclawFolder, ...(ownHelpers ? { ownHelpers } : {}) }) : null;
  let baseline = null; // the look of the first hello; a question waits for it
  let helloSeen = false;
  let watching = null; // a token for the question being watched
  let timer = null;
  let firstLook = null; // the look at the opening of the question: a Yes waits for it
  const stopWatching = () => {
    clearInterval(timer);
    timer = null;
    watching = null;
  };
  function hello(message) {
    if (!children || helloSeen) return; // only the first hello counts
    helloSeen = true;
    const pid = Number.isInteger(message.pid) && message.pid > 1 ? message.pid : null;
    baseline = Promise.resolve()
      .then(() => list())
      .then((rows) => children.baseline(rows, pid ? { pid } : null))
      .catch(() => children.baseline(null, null));
  }
  async function startWatching(gateIdentity) {
    if (!children) return;
    if (!gateIdentity) return void desk.settleOpen("other_step"); // who asks is not known, so nothing can be told apart: No
    const mine = {};
    watching = mine;
    await baseline;
    const rows = await list();
    if (watching !== mine) return; // already settled
    const gateRow = Array.isArray(rows) ? rows.find((row) => row.pid === gateIdentity.pid) : null;
    const opened = children.open(rows, { pid: gateIdentity.pid, start: gateRow?.start ?? null });
    if (!opened.ok) return void desk.settleOpen("other_step");
    timer = setInterval(async () => {
      if (watching !== mine) return;
      if (!children.check(await list()).ok && watching === mine) desk.settleOpen("other_step");
    }, everyMs);
  }
  let askingGate = null;
  const desk = createQuestionDesk({
    out: (event) => {
      write(event);
      if (event.type === "ask") firstLook = startWatching(askingGate).catch(() => desk.settleOpen("other_step"));
      else if (event.type === "asked") stopWatching();
    },
    timeoutMs
  });
  mkdirSync(gate.dir, { mode: 0o700 }); // not recursive: a folder that exists already is an error
  chmodSync(gate.dir, 0o700);
  const server = net.createServer((socket) => {
    let buffer = "";
    let first = true;
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 16384) return socket.destroy();
      for (let n = buffer.indexOf("\n"); n >= 0; n = buffer.indexOf("\n")) {
        const line = buffer.slice(0, n);
        buffer = buffer.slice(n + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return socket.destroy();
        }
        if (!message || typeof message !== "object" || !tokenFits(message.token, gate.token)) return socket.destroy();
        if (!first) {
          // The gate saw another call while this question was open: it ends as No.
          if (message.cancel === "other_step") desk.settleOpen("other_step");
          continue;
        }
        first = false;
        if (message.kind === "hello") {
          hello(message);
          socket.end();
          continue;
        }
        if (message.kind === "note") {
          if (typeof message.terminalUsed === "string") write({ type: "system", data: { terminalUsed: message.terminalUsed.slice(0, 80) } });
          if (quiet && typeof message.withoutAsking === "string") quiet.note(message.withoutAsking.slice(0, 4000));
          // "Show the work": the gate says which app a step goes to and what kind of step it is, and which app it brought to the front.
          // Agent OS reads these field by field (openclaw-ask-line.js), so only fixed words and a short app name get through.
          if (typeof message.workingIn === "string" || typeof message.step === "string") {
            write({ type: "working_in", ...(typeof message.workingIn === "string" ? { app: message.workingIn.slice(0, 80) } : {}), ...(typeof message.step === "string" ? { step: message.step.slice(0, 40) } : {}) });
          }
          if (Number.isInteger(message.showing) && message.showing > 1) write({ type: "showing", pid: message.showing });
          if (typeof message.raised === "string") write({ type: "raised", bundle: message.raised.slice(0, 300) });
          socket.end();
          continue;
        }
        if (message.kind !== "app" && message.kind !== "command") return socket.destroy();
        askingGate = Number.isInteger(message.pid) && message.pid > 1 ? { pid: message.pid } : null;
        desk
          .ask({ kind: message.kind, text: String(message.text ?? ""), app: typeof message.app === "string" ? message.app : undefined, group: ["terminal", "settings", "other"].includes(message.group) ? message.group : undefined })
          .then((allow) => { try { socket.end(`${JSON.stringify({ allow })}\n`); } catch { /* the gate is gone */ } });
      }
    });
  });
  server.on("error", () => {});
  server.listen(gate.socket, () => {
    try {
      chmodSync(gate.socket, 0o600);
    } catch {
      // the folder is already private
    }
  });
  return {
    desk,
    // The runner's own look, once a second: a command that is left in the background is known before its parent ends.
    note: (rows) => children?.note(rows),
    // The person's answer. A Yes is passed on only after one more look at what OpenClaw started.
    async answer(message) {
      if (message?.allow === true) await firstLook;
      if (message?.allow === true && watching && children) {
        const mine = watching;
        let last = children.check(await list());
        if (last.again) {
          await new Promise((resolve) => setTimeout(resolve, 150)); // something is just starting or ending: one more look decides
          last = children.check(await list());
        }
        if (!last.ok && watching === mine) {
          desk.settleOpen("other_step");
          return false;
        }
      }
      return desk.answer(message);
    },
    close() {
      stopWatching();
      desk.stop();
      try { server.close(); } catch { /* not open */ }
      try { rmSync(gate.dir, { recursive: true, force: true }); } catch { /* best effort */ }
    },
    ready: new Promise((resolve) => server.once("listening", resolve))
  };
}

// Starts OpenClaw for one job. Returns { requestStop, answer }.
function startOpenclaw(job, { exit }) {
  eventWord = job.eventWord;
  let child;
  let stopping = false;
  let killTimer = null;
  let budgetTimer = null;

  try {
    // No shell. Output goes straight through, unchanged; the prompt is the only thing written to its stdin.
    child = spawn(job.openclawPath, job.args, { cwd: job.cwd, stdio: ["pipe", "inherit", "pipe"], windowsHide: true });
  } catch (error) {
    writeTextLine(`Could not start openclaw: ${error?.message || error}`);
    exit(127);
    return { requestStop() {} };
  }
  child.once("error", (error) => {
    // Only a failure to start ends here; an error after start (a failed signal) must not hide the real exit.
    if (child.pid) return;
    writeTextLine(`Could not start openclaw: ${error?.message || error}`);
    exit(127);
  });
  // OpenClaw's stderr goes through here unchanged, so the runner knows whether its last text ended a line.
  child.stderr.on("data", (chunk) => {
    noteStderr(chunk);
    process.stderr.write(chunk);
  });
  child.stderr.on("error", () => {});
  child.stdin.on("error", () => {}); // openclaw may end without reading everything
  let channel = null;
  if (job.gate) {
    try {
      channel = openQuestionChannel(job.gate, { rootPid: child.pid, askSteps: job.askSteps, openclawFolder: folderOfOpenclaw(job.openclawPath) });
    } catch (error) {
      writeTextLine(`Could not open the question channel: ${error?.message || error}`);
    }
  }
  child.stdin.end(job.prompt);

  // POSIX: watch what OpenClaw starts, so what it leaves running can be ended when it is gone.
  const watcher = process.platform !== "win32" && child.pid ? watchDescendants(child.pid, { terminals: job.terminals === true, onRows: (rows) => channel?.note(rows) }) : null;

  child.once("exit", (code, signal) => {
    clearTimeout(killTimer);
    clearTimeout(budgetTimer);
    channel?.close(); // an open question is No; the socket and its folder are removed
    const result = exitCodeAfter(code, signal);
    // The exit code is OpenClaw's own, whatever the clean-up does.
    if (!watcher) return exit(result);
    watcher.finish().then(() => exit(result), () => exit(result));
  });

  const requestStop = () => {
    if (stopping) return; // a second stop while stopping changes nothing
    stopping = true;
    channel?.desk.stop(); // an open question is settled as "stopped"
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    if (process.platform === "win32") {
      // No graceful SIGTERM on Windows: end the whole tree.
      killProcessTree(child.pid);
      return;
    }
    // SIGTERM only, first: it ends OpenClaw and the command it runs. SIGKILL would leave that command running.
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
    killTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      writeTextLine("OpenClaw did not stop after 10 seconds, so it and what it started were ended by force. A program may still be running.");
      killProcessTree(child.pid, { graceMs: 500 });
    }, GRACE_BEFORE_KILL_MS);
  };

  // OpenClaw has its own --timeout; this is the net under it.
  budgetTimer = setTimeout(requestStop, stopAfterMs(job.budgetSeconds));
  return { requestStop, answer: (message) => (channel ? channel.answer(message) : false) };
}

// ---- the program itself ----------------------------------------------------------------------------------------

function isMain() {
  try {
    return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function main() {
  // Leave only after what we wrote has been flushed.
  const exit = (code) => {
    process.stderr.write("", () => process.exit(code));
  };
  let controller = null;
  let jobRead = false;
  let earlyStop = false;

  const onStop = () => {
    if (controller) controller.requestStop();
    else if (!earlyStop) {
      // Stopped before any job was read (or while it was being read): start nothing.
      earlyStop = true;
      if (!jobRead) exit(130);
    }
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  process.on("SIGHUP", onStop);

  let buffer = "";
  process.stdin.setEncoding("utf8");
  // After the job line every line is Agent OS's answer to a question ({"type":"answer","id":...,"allow":true|false}); a line that
  // is not JSON, or does not answer the open question, is ignored.
  const readAnswers = () => {
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        controller?.answer?.(JSON.parse(line));
      } catch {
        // not a line we understand
      }
    }
    if (buffer.length > 65536) buffer = "";
  };
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    if (jobRead) return readAnswers();
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    jobRead = true;
    const jobLine = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const parsed = parseJobLine(jobLine);
    if (!parsed.ok) {
      process.stderr.write(`${parsed.message}\n`);
      exit(2);
      return;
    }
    if (earlyStop) {
      exit(130);
      return;
    }
    controller = startOpenclaw(parsed.job, { exit });
    readAnswers();
  });
  // The pipe closing is the dead-man's switch: Agent OS stopped us, quit or died.
  process.stdin.on("end", onStop);
  process.stdin.on("close", onStop);
  process.stdin.on("error", onStop);
}

if (isMain()) main();
