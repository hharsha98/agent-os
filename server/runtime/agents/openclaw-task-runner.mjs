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
import { realpathSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../process-tree.js";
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
  return { ok: true, job: { openclawPath, args, prompt, cwd, budgetSeconds } };
}

// ---- programs OpenClaw left running -----------------------------------------------------------------------------------

export const LOOK_EVERY_MS = 1000;
export const END_WAIT_MS = 3000;
const PS_ENV = { ...process.env, LC_ALL: "C" }; // the start time is always written the same way
const LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
const normal = (text) => String(text).replace(/\s+/g, " ").trim();

// `ps` -> [{ pid, ppid, start, command }], or null when it could not be run or read.
export function listProcesses(run = execFile) {
  return new Promise((resolve) => {
    try {
      run("ps", ["-axo", "pid=,ppid=,lstart=,command="], { env: PS_ENV, maxBuffer: 64 * 1024 * 1024, timeout: 5000, encoding: "utf8" }, (error, stdout) => {
        if (error || typeof stdout !== "string") return resolve(null);
        const rows = [];
        for (const line of stdout.split("\n")) {
          const match = LINE.exec(line);
          if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), start: normal(match[3]), command: normal(match[4]) });
        }
        resolve(rows.length ? rows : null);
      });
    } catch {
      resolve(null);
    }
  });
}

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
  while (left.length && now() < deadline) {
    await wait(150);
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
  for (const entry of [...stuck].slice(0, 5)) write(`${LEFTOVER_STUCK_LINE}${oneLine(entry)}\n`);
}

// Looks while OpenClaw runs; finish() looks once more and cleans up.
function watchDescendants(rootPid, deps = {}) {
  const remembered = new Map();
  let worked = 0;
  let timer = null;
  let inflight = null;
  let stopped = false;
  let rootAlive = true;
  const look = async () => {
    const rows = await listProcesses(deps.run);
    if (!rows) return;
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
      await cleanUpLeftovers([...remembered.values()], deps);
    }
  };
}

// Starts OpenClaw for one job. Returns { requestStop }.
function startOpenclaw(job, { exit }) {
  let child;
  let stopping = false;
  let killTimer = null;
  let budgetTimer = null;

  try {
    // No shell. Output goes straight through, unchanged; the prompt is the only thing written to its stdin.
    child = spawn(job.openclawPath, job.args, { cwd: job.cwd, stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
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
  child.stdin.on("error", () => {}); // openclaw may end without reading everything
  child.stdin.end(job.prompt);

  // POSIX: watch what OpenClaw starts, so what it leaves running can be ended when it is gone.
  const watcher = process.platform !== "win32" && child.pid ? watchDescendants(child.pid) : null;

  child.once("exit", (code, signal) => {
    clearTimeout(killTimer);
    clearTimeout(budgetTimer);
    const result = exitCodeAfter(code, signal);
    // The exit code is OpenClaw's own, whatever the clean-up does.
    if (!watcher) return exit(result);
    watcher.finish().then(() => exit(result), () => exit(result));
  });

  const requestStop = () => {
    if (stopping) return; // a second stop while stopping changes nothing
    stopping = true;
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
  return { requestStop };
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
  process.stdin.on("data", (chunk) => {
    if (jobRead) return; // anything after the job line is ignored
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    jobRead = true;
    const parsed = parseJobLine(buffer.slice(0, newline));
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
  });
  // The pipe closing is the dead-man's switch: Agent OS stopped us, quit or died.
  process.stdin.on("end", onStop);
  process.stdin.on("close", onStop);
  process.stdin.on("error", onStop);
}

if (isMain()) main();
