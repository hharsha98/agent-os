// Looks at the process list for the two runners (a full task). Pure functions on rows [{pid, ppid, start, command}] (start is
// ps's `lstart`, so a program is known by pid AND start time: a reused pid is never mistaken for the old one).
//   - createTerminalWatch: new programs under a terminal app (a terminal or an editor that holds one). They are only REPORTED,
//     NEVER ended: the person may be typing in their own terminal.
//   - createChildrenWatch (OpenClaw): the commands OpenClaw starts while a question to the person is open. A brake, not a wall: a
//     command that starts and ends between two looks is missed.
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
