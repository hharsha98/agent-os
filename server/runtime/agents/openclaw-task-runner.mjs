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
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../process-tree.js";
import { askEventLine } from "./openclaw-ask-line.js";
import { createChildrenWatch, createTerminalWatch, listProcesses } from "./process-watch.js";
import { ASK_TIMEOUT_MS, createQuestionDesk } from "./step-questions.js";
import { LEFTOVER_ENDED_LINE, LEFTOVER_STUCK_LINE, LEFTOVER_UNCHECKED_LINE } from "./openclaw-leftover-lines.js";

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
  const { openclawPath, args, prompt, cwd, budgetSeconds } = job;
  const out = { openclawPath, args, prompt, cwd, budgetSeconds };
  // A full task: programs started under a terminal are reported (never ended).
  if (job.terminals === true) out.terminals = true;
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

export { listProcesses };
export const LOOK_EVERY_MS = 1000;
export const END_WAIT_MS = 3000;
const PS_ENV = { ...process.env, LC_ALL: "C" }; // the start time is always written the same way
const normal = (text) => String(text).replace(/\s+/g, " ").trim();

// The start time of one process: { state: "ok", start } | { state: "gone" } | { state: "unknown" }.
export function readStartTime(pid, run = execFile) {
  return new Promise((resolve) => {
    try {
      run("ps", ["-o", "lstart=", "-p", String(pid)], { env: PS_ENV, timeout: 3000, encoding: "utf8" }, (error, stdout) => {
        const start = normal(stdout || "");
        if (!error && start) return resolve({ state: "ok", start });
        // ps ends with 1 and prints nothing when there is no such process.
        resolve(error && error.code !== 1 ? { state: "unknown" } : start ? { state: "unknown" } : { state: "gone" });
      });
    } catch {
      resolve({ state: "unknown" });
    }
  });
}

// What to remember from one look: every descendant of `rootPid` (while it runs) or of an already remembered program that is
// still the same one. `remembered` is a Map "pid|start" -> { pid, start, command }.
export function rememberDescendants(rows, remembered, rootPid, { ownPid = process.pid } = {}) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const known = new Set();
  if (rootPid && byPid.has(rootPid)) known.add(rootPid);
  for (const entry of remembered.values()) if (byPid.get(entry.pid)?.start === entry.start) known.add(entry.pid);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (row.pid <= 1 || row.pid === ownPid || row.pid === rootPid || known.has(row.pid) || !known.has(row.ppid)) continue;
      known.add(row.pid);
      remembered.set(`${row.pid}|${row.start}`, { pid: row.pid, start: row.start, command: row.command });
      grew = true;
    }
  }
}

// Ends the remembered programs that still run (same pid AND start time). Writes the lines. Never touches pid <= 1 or itself.
export async function cleanUpLeftovers(entries, deps = {}) {
  const write = deps.write || ((line) => process.stderr.write(line));
  const kill = deps.kill || ((pid, signal) => process.kill(pid, signal));
  const wait = deps.sleep || sleep;
  const now = deps.now || Date.now;
  const readStart = deps.readStart || readStartTime;
  const mine = entries.filter((entry) => Number.isInteger(entry.pid) && entry.pid > 1 && entry.pid !== process.pid);
  if (!mine.length) return;
  // The identity is looked at again every time: "same", "other" (a different program now), "gone" or "unknown".
  const identity = async (entry) => {
    const read = await readStart(entry.pid);
    if (read.state === "gone") return "gone";
    if (read.state !== "ok") return "unknown";
    return read.start === entry.start ? "same" : "other";
  };
  const signal = async (entry, name) => {
    const who = await identity(entry);
    if (who === "same") {
      try {
        kill(entry.pid, name);
      } catch {
        // already gone
      }
    }
    return who;
  };
  const touched = [];
  const stuck = new Set();
  for (const entry of mine) {
    const who = await signal(entry, "SIGTERM");
    if (who === "same") touched.push(entry);
    else if (who === "unknown") stuck.add(entry);
  }
  const deadline = now() + END_WAIT_MS;
  let left = touched;
  // A program that is being ended may start another one on its way out. While it still lives that one is its child, so it is looked
  // at (`observe`) right after the first signal and at every wait: it is remembered then and ended in the next round.
  await deps.observe?.();
  while (left.length && now() < deadline) {
    await wait(150);
    await deps.observe?.();
    const next = [];
    for (const entry of left) {
      const who = await identity(entry);
      if (who !== "gone" && who !== "other") next.push(entry);
    }
    left = next;
  }
  for (const entry of left) if ((await signal(entry, "SIGKILL")) === "unknown") stuck.add(entry);
  if (touched.length) await wait(200);
  const ended = [];
  for (const entry of touched) {
    const who = await identity(entry);
    if (who === "same" || who === "unknown") stuck.add(entry);
    else ended.push(entry);
  }
  const oneLine = (entry) => normal(entry.command).slice(0, 60);
  for (const entry of ended.slice(0, 5)) write(`${LEFTOVER_ENDED_LINE}${oneLine(entry)}\n`);
  // EVERY program that could not be ended gets its own line, up to 20, then one line for the rest. The end of a line carries the
  // process number and start time ("[pid 123, <start>]"): the manager compares those later and does not show them.
  const stuckList = [...stuck];
  for (const entry of stuckList.slice(0, STUCK_LINES_MAX)) write(`${LEFTOVER_STUCK_LINE}${oneLine(entry)} [pid ${entry.pid}, ${entry.start}]\n`);
  if (stuckList.length > STUCK_LINES_MAX) write(`${LEFTOVER_STUCK_LINE}… and ${stuckList.length - STUCK_LINES_MAX} more\n`);
}
export const STUCK_LINES_MAX = 20;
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
        process.stderr.write(`${LEFTOVER_UNCHECKED_LINE}\n`);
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
          const write = deps.write || ((line) => process.stderr.write(line));
          for (const entry of fresh.slice(0, STUCK_LINES_MAX)) write(`${LEFTOVER_STUCK_LINE}${normal(entry.command).slice(0, 60)} [pid ${entry.pid}, ${entry.start}]\n`);
          if (fresh.length > STUCK_LINES_MAX) write(`${LEFTOVER_STUCK_LINE}… and ${fresh.length - STUCK_LINES_MAX} more\n`);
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
// Our own lines always start on a new line, even when OpenClaw's last text had no line break.
export function writeEventLine(event, write = (text) => process.stderr.write(text)) {
  write(`${lastStderrChar === "\n" ? "" : "\n"}${askEventLine(event)}\n`);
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

// -> { desk, close() }. `desk` answers/asks; the server listens on gate.socket.
export function openQuestionChannel(gate, { write = writeEventLine, timeoutMs = ASK_TIMEOUT_MS, rootPid = null, list = listProcesses, everyMs = 250 } = {}) {
  // While a question is open OpenClaw's children are watched (a command that starts, or is already running, makes the question No,
  // by "other_step"): at the opening, every 250 ms, and once more right before a Yes is passed on. A failed look is No too.
  // A command that starts and ends between two looks is missed, and OpenClaw's own command calls are not seen at all while it works
  // (only the gate's screen calls are questions), so this is a brake against mistakes, not a wall. No process is ever paused.
  let watch = null;
  let timer = null;
  let gateIdentity = null;
  let firstLook = null; // the look at the opening of the question: a Yes waits for it
  const stopWatching = () => {
    clearInterval(timer);
    timer = null;
    watch = null;
  };
  async function startWatching() {
    if (!rootPid) return;
    if (!gateIdentity) return void desk.settleOpen("other_step"); // who asks is not known, so nothing can be told apart: No
    const mine = createChildrenWatch({ rootPid });
    watch = mine;
    const rows = await list();
    if (watch !== mine) return; // already settled
    const gateRow = Array.isArray(rows) ? rows.find((row) => row.pid === gateIdentity.pid) : null;
    const opened = mine.open(rows, { pid: gateIdentity.pid, start: gateRow?.start ?? null });
    if (!opened.ok) return void desk.settleOpen("other_step");
    timer = setInterval(async () => {
      if (watch !== mine) return;
      if (!mine.check(await list()).ok && watch === mine) desk.settleOpen("other_step");
    }, everyMs);
  }
  const desk = createQuestionDesk({
    out: (event) => {
      write(event);
      if (event.type === "ask") firstLook = startWatching().catch(() => desk.settleOpen("other_step"));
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
        if (message.kind === "note") {
          if (typeof message.terminalUsed === "string") write({ type: "system", data: { terminalUsed: message.terminalUsed.slice(0, 80) } });
          socket.end();
          continue;
        }
        if (message.kind !== "app" && message.kind !== "command") return socket.destroy();
        gateIdentity = Number.isInteger(message.pid) && message.pid > 1 ? { pid: message.pid } : null;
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
    // The person's answer. A Yes is passed on only after one more look at what OpenClaw started.
    async answer(message) {
      if (message?.allow === true) await firstLook;
      if (message?.allow === true && watch) {
        const mine = watch;
        if (!mine.check(await list()).ok) {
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
  let child;
  let stopping = false;
  let killTimer = null;
  let budgetTimer = null;

  try {
    // No shell. Output goes straight through, unchanged; the prompt is the only thing written to its stdin.
    child = spawn(job.openclawPath, job.args, { cwd: job.cwd, stdio: ["pipe", "inherit", "pipe"], windowsHide: true });
  } catch (error) {
    process.stderr.write(`Could not start openclaw: ${error?.message || error}\n`);
    exit(127);
    return { requestStop() {} };
  }
  child.once("error", (error) => {
    // Only a failure to start ends here; an error after start (a failed signal) must not hide the real exit.
    if (child.pid) return;
    process.stderr.write(`Could not start openclaw: ${error?.message || error}\n`);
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
      channel = openQuestionChannel(job.gate, { rootPid: child.pid });
    } catch (error) {
      process.stderr.write(`Could not open the question channel: ${error?.message || error}\n`);
    }
  }
  child.stdin.end(job.prompt);

  // POSIX: watch what OpenClaw starts, so what it leaves running can be ended when it is gone.
  const watcher = process.platform !== "win32" && child.pid ? watchDescendants(child.pid, { terminals: job.terminals === true }) : null;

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
      process.stderr.write("OpenClaw did not stop after 10 seconds, so it and what it started were ended by force. A program may still be running.\n");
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
