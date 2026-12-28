// Looks at the process list for the two runners (a full task). Pure functions on rows [{pid, ppid, start, command}] (start is
// ps's `lstart`, so a program is known by pid AND start time: a reused pid is never mistaken for the old one).
//   - createTerminalWatch: new programs under a terminal app (a terminal or an editor that holds one). They are only REPORTED,
//     NEVER ended: the person may be typing in their own terminal.
//   - createChildrenWatch (OpenClaw): the commands OpenClaw starts while a question to the person is open. A brake, not a wall: a
//     command that starts and ends between two looks is missed.
//   - createWorkerWatch (Hermes with its own settings): Hermes runs such a turn in a program of its own (`python3 -m agent.managed_worker`)
//     and does not answer process.list / process.stop for it, so the programs of the task are found here, by pid AND start time.
//   - rememberDescendants / cleanUpLeftovers / readStartTime: shared by both runners (this file has no "am I main?" check, so both can import it).
import { execFile } from "node:child_process";
import { fullAppGroup } from "../tasks/apps.js";

const PS_ENV = { ...process.env, LC_ALL: "C" }; // the start time is always written the same way
const LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
const normal = (text) => String(text).replace(/\s+/g, " ").trim();
const keyOf = (row) => `${row.pid}|${row.start}`;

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

function descendantsOf(rows, rootPid) {
  const known = new Set([rootPid]);
  const found = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (known.has(row.pid) || !known.has(row.ppid) || row.pid <= 1) continue;
      known.add(row.pid);
      found.push(row);
      grew = true;
    }
  }
  return found;
}

// ---- terminals ----------------------------------------------------------------------------------------------------------
const APP_PROGRAM = /\/([^/]+)\.app\/Contents\/MacOS\//;
export function createTerminalWatch() {
  let baseline = null; // keys of everything under a terminal app at the first look
  const remembered = new Map(); // key -> { app, row }
  function terminalRoots(rows) {
    const roots = [];
    for (const row of rows) {
      const name = APP_PROGRAM.exec(row.command)?.[1];
      if (name && fullAppGroup(name) === "terminal") roots.push({ name, row });
    }
    return roots;
  }
  function underTerminals(rows) {
    const found = [];
    for (const { name, row: root } of terminalRoots(rows)) {
      for (const row of descendantsOf(rows, root.pid)) {
        if (row.command.includes(`/${name}.app/Contents/`)) continue; // the app's own helpers
        found.push({ app: name, row });
      }
    }
    return found;
  }
  return {
    look(rows) {
      if (!Array.isArray(rows)) return;
      const now = underTerminals(rows);
      if (baseline === null) {
        baseline = new Set(now.map((entry) => keyOf(entry.row)));
        return;
      }
      for (const entry of now) {
        const key = keyOf(entry.row);
        if (!baseline.has(key) && !remembered.has(key)) remembered.set(key, entry);
      }
    },
    // One last look. -> [{ app, program }]: per app, the first remembered program that still runs (same pid and start time).
    finish(rows) {
      if (!Array.isArray(rows)) return [];
      this.look(rows);
      const alive = new Set(rows.map(keyOf));
      const byApp = new Map();
      for (const [key, entry] of remembered) {
        if (alive.has(key) && !byApp.has(entry.app)) byApp.set(entry.app, normal(entry.row.command).slice(0, 60));
      }
      return [...byApp].map(([app, program]) => ({ app, program }));
    }
  };
}

// ---- commands started while a question is open (OpenClaw) ---------------------------------------------------------------
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "tcsh", "csh"]);
export function isShell(command) {
  const first = String(command || "").trim().split(/\s+/)[0] || "";
  return SHELLS.has(first.split("/").pop().replace(/^-/, ""));
}

// `gate` is { pid, start }: the screen gate, which is excluded with everything below it (its driver) by EXACT pid and start time,
// never by name. Everything else under OpenClaw counts.
export function createChildrenWatch({ rootPid }) {
  let gate = null;
  let snapshot = null;
  const counted = (rows) => {
    const below = descendantsOf(rows, rootPid);
    const excluded = new Set();
    const gateRow = gate && rows.find((row) => row.pid === gate.pid && row.start === gate.start);
    if (gateRow) {
      excluded.add(gateRow.pid);
      for (const row of descendantsOf(rows, gateRow.pid)) excluded.add(row.pid);
    }
    return below.filter((row) => !excluded.has(row.pid));
  };
  return {
    // The question opens: -> { ok: true } or { ok: false, why }.
    open(rows, gateIdentity) {
      if (!Array.isArray(rows)) return { ok: false, why: "the processes could not be looked at" };
      gate = gateIdentity;
      const list = counted(rows);
      const byPid = new Map(rows.map((row) => [row.pid, row]));
      const shellAbove = (row) => {
        for (let parent = byPid.get(row.ppid); parent && parent.pid !== rootPid; parent = byPid.get(parent.ppid)) if (isShell(parent.command)) return true;
        return false;
      };
      const command = list.find((row) => isShell(row.command) || shellAbove(row));
      snapshot = new Set(list.map(keyOf));
      return command ? { ok: false, why: "a command of the helper is still running" } : { ok: true };
    },
    // Every 250 ms and once more right before a Yes is passed on.
    check(rows) {
      if (snapshot === null) return { ok: false, why: "no question is open" };
      if (!Array.isArray(rows)) return { ok: false, why: "the processes could not be looked at" };
      const fresh = counted(rows).find((row) => !snapshot.has(keyOf(row)));
      return fresh ? { ok: false, why: "the helper started something else" } : { ok: true };
    }
  };
}

// ---- the program of a Hermes task that runs with its own settings ---------------------------------------------------------------
export const LOOK_EVERY_MS = 1000;
export const END_WAIT_MS = 3000;
export const STUCK_LINES_MAX = 20;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

// Ends the remembered programs that still run (same pid AND start time): SIGTERM, a wait of up to 3 s, then SIGKILL. Never touches pid <= 1,
// ourselves or a pid in `deps.protect`. Writes nothing: -> { ended, stuck } and the caller says it in its own words.
export async function cleanUpLeftovers(entries, deps = {}) {
  const kill = deps.kill || ((pid, signal) => process.kill(pid, signal));
  const wait = deps.sleep || sleep;
  const now = deps.now || Date.now;
  const readStart = deps.readStart || readStartTime;
  const protect = deps.protect instanceof Set ? deps.protect : new Set();
  const mine = entries.filter((entry) => Number.isInteger(entry.pid) && entry.pid > 1 && entry.pid !== process.pid && !protect.has(entry.pid));
  if (!mine.length) return { ended: [], stuck: [] };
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
  return { ended, stuck: [...stuck] };
}

const WORKER_COMMAND = /\s-m agent\.managed_worker(\s|$)/;
const ancestorPids = (rows, pid) => {
  const parent = new Map(rows.map((row) => [row.pid, row.ppid]));
  const chain = new Set([pid]);
  for (let current = parent.get(pid); current > 1 && !chain.has(current); current = parent.get(current)) chain.add(current);
  return chain;
};

// Finds the programs of one Hermes task that runs in its own worker. `baseline(rows)` right before the task text goes in; `look(rows)` at every
// look. The worker is the one `agent.managed_worker` that was not there at the baseline. More than one new = we cannot tell which is ours.
export function createWorkerWatch({ hermesHome = null, ownPid = process.pid } = {}) {
  let baselined = false;
  let baseKeys = null; // null: the baseline look failed
  let goodLooks = 0;
  const seen = new Map(); // key -> worker row
  const remembered = new Map(); // key -> { pid, start, command }
  const home = hermesHome ? String(hermesHome).replace(/\/+$/, "") : "";
  // Hermes's own screen driver is not a program of the task: judged by the program's path, never by a name alone.
  const isDriver = (row) => {
    const exe = String(row.command).split(" ")[0];
    return exe.includes("/.hermes/tools/cua-driver-") || (home !== "" && exe.startsWith(`${home}/tools/cua-driver-`));
  };
  const withoutDrivers = (rows) => {
    const out = new Set();
    for (const row of rows) {
      if (!isDriver(row)) continue;
      out.add(row.pid);
      for (const below of descendantsOf(rows, row.pid)) out.add(below.pid);
    }
    return out.size ? rows.filter((row) => !out.has(row.pid)) : rows;
  };
  const same = (rows, entry) => rows.some((row) => row.pid === entry.pid && row.start === entry.start);
  return {
    baseline(rows) {
      baselined = true;
      baseKeys = Array.isArray(rows) ? new Set(rows.filter((row) => WORKER_COMMAND.test(row.command)).map(keyOf)) : null;
    },
    look(rows) {
      if (!baselined || !Array.isArray(rows)) return;
      goodLooks += 1;
      if (baseKeys) {
        for (const row of rows) if (WORKER_COMMAND.test(row.command) && !baseKeys.has(keyOf(row))) seen.set(keyOf(row), row);
      }
      if (seen.size !== 1) return; // with two workers nothing is remembered: nothing will be signalled either
      const worker = [...seen.values()][0];
      rememberDescendants(withoutDrivers(rows), remembered, same(rows, worker) ? worker.pid : 0, { ownPid });
    },
    // null, or why the programs of the task cannot be told: "no look", "ambiguous" or "not seen".
    problem() {
      if (!baselined || baseKeys === null || goodLooks === 0) return "no look";
      if (seen.size > 1) return "ambiguous";
      return seen.size === 0 ? "not seen" : null;
    },
    // The remembered programs that still run (same pid and start time).
    alive(rows) {
      if (!Array.isArray(rows)) return [];
      return [...remembered.values()].filter((entry) => same(rows, entry));
    },
    // Of those, the ones with no living child among them: what the person is told ("sleep 71", not the shell around it).
    leaves(rows) {
      const alive = this.alive(rows);
      const parentOf = new Map(rows.map((row) => [row.pid, row.ppid]));
      const parents = new Set(alive.map((entry) => parentOf.get(entry.pid)));
      return alive.filter((entry) => !parents.has(entry.pid));
    },
    // Does a shell live below the worker (a command of the task)? null when the look failed.
    commandRunning(rows) {
      if (!Array.isArray(rows)) return null;
      const clean = withoutDrivers(rows);
      return [...seen.values()].filter((worker) => same(clean, worker)).some((worker) => descendantsOf(clean, worker.pid).some((row) => isShell(row.command)));
    },
    // Never signalled: the worker, the Hermes gateway above it, ourselves and our parents.
    protectedPids(rows) {
      const out = new Set(Array.isArray(rows) ? ancestorPids(rows, ownPid) : [ownPid]);
      out.add(ownPid);
      for (const worker of seen.values()) {
        out.add(worker.pid);
        out.add(worker.ppid);
      }
      return out;
    }
  };
}
