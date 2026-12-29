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
const LINE = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)\s+)?(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
const normal = (text) => String(text).replace(/\s+/g, " ").trim();
const keyOf = (row) => `${row.pid}|${row.start}`;

// `ps` -> [{ pid, ppid, pgid, start, command }] (pgid: the process group, null when ps did not say), or null when it could not be run or read.
export function listProcesses(run = execFile) {
  return new Promise((resolve) => {
    try {
      run("ps", ["-axo", "pid=,ppid=,pgid=,lstart=,command="], { env: PS_ENV, maxBuffer: 64 * 1024 * 1024, timeout: 5000, encoding: "utf8" }, (error, stdout) => {
        if (error || typeof stdout !== "string") return resolve(null);
        const rows = [];
        for (const line of stdout.split("\n")) {
          const match = LINE.exec(line);
          if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: match[3] ? Number(match[3]) : null, start: normal(match[4]), command: normal(match[5]) });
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
// The program of a command line is iTerm2's server (iTermServer-3.5.0 and the like), judged by the executable's own name.
export const isITermServer = (command) => /(^|\/)iTermServer(-[\d.]+)?(\s|$)/.test(String(command || ""));
const APP_PROGRAM = /\/([^/]+)\.app\/Contents\/MacOS\//;
export function createTerminalWatch() {
  let baseline = null; // keys of everything under a terminal app at the first look
  const remembered = new Map(); // key -> { app, row }
  function terminalRoots(rows) {
    const roots = [];
    for (const row of rows) {
      const name = APP_PROGRAM.exec(row.command)?.[1];
      if (name && fullAppGroup(name) === "terminal") roots.push({ name, row });
      // iTerm2 runs its shells under its own server program, which may lie outside the app and not below it: what is below it is iTerm2's.
      else if (isITermServer(row.command)) roots.push({ name: "iTerm2", row });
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

// OpenClaw's own programs below it (seen live with 2026.12.22), told by the file of OpenClaw's installation they run, never by a name alone:
//   - its database and file-watch workers (dist/.../*.worker.js): they come and go during a task
//   - the two programs that start something for it (relay, group anchor): a pair that is new since the hello is a command that begins,
//     unless it leads to the gate or to the claude program (OpenClaw starts the gate twice, a short trial first, and claude in between)
//   - the claude program it thinks with, started below an anchor with OpenClaw's own MCP file; `claude auth status --json`
//   - pgrep below an anchor (the anchor looks after its own group)
// What runs BELOW one of them is not explained by it. The paths have no spaces, or they are not recognised (then the answer is No, not Yes).
// `folder` is the real folder of the OpenClaw that was started: only files in it count (null = not known: any folder of that name).
// The limit: a program that writes such a command line for itself (`exec -a`) is taken for OpenClaw's own. That needs intent; this is a brake, not a wall.
const OPENCLAW_FILE = /^(?:\/\S*\/)?node (\/\S*\/node_modules\/openclaw\/dist\/(\S+\.js))(?: |$)/;
function openclawProgram(row, parent, rootPid, folder = null) {
  const command = normal(row.command);
  const [, whole, file] = OPENCLAW_FILE.exec(command) || [];
  if (file && !whole.includes("/../") && (!folder || whole === `${folder}/dist/${file}`)) {
    if (/^[\w-]+(?:\/[\w-]+)*\.worker\.js$/.test(file)) return "worker";
    if (/^process\/supervisor\/service-child-(?:relay|group-anchor)\.js$/.test(file)) return "starter";
  }
  const belowAnchor = Boolean(parent) && /\/service-child-group-anchor\.js$/.test(normal(parent.command)) && openclawProgram(parent, null, rootPid, folder) === "starter";
  if (belowAnchor && /^(?:\(pgrep\)|(?:\/\S*\/)?pgrep(?: .*)?)$/.test(command)) return "worker";
  if (belowAnchor && /^(?:\/\S*\/)?claude --mcp-config \/\S*\/openclaw-cli-mcp-\w+\/mcp\.json /.test(command) && / --strict-mcp-config(?: |$)/.test(command)) return "claude";
  if (row.ppid === rootPid && /^(?:\/\S*\/)?claude auth status --json$/.test(command)) return "worker";
  return "";
}
// ps shows a program that is just starting or ending as "(name)": its command line can't be read yet.
const unreadable = (row) => /^\([^()]*\)$/.test(normal(row.command));

// The commands OpenClaw runs while a question is open. `baseline(rows, gate)` at the gate's FIRST hello only: everything below OpenClaw then is
// OpenClaw's own, if it can be explained (the gate and what is below it, what started the gate, or an exact entry of `ownHelpers`); anything else
// there taints the baseline and every question is No. After that every program below OpenClaw that is not in the baseline (pid AND start) is
// a command, whatever it is called and whoever its parent is (also a new child of a baseline program). The gate and what is below it are left out
// by exact pid and start time.
// A program left in the background (`sleep 9 &`) loses its parent when its shell ends and is then below process 1. It still counts: when a look saw it
// below OpenClaw before (`note`, every second), or when it is in a process group that OpenClaw or a program below it had. What came from the gate
// does not count (its screen program may live on). Missed: a program that leaves the group and its parent between two looks.
export function createChildrenWatch({ rootPid, ownHelpers = [], openclawFolder = null }) {
  const seen = new Map(); // "pid|start" -> { pid, start, command, above: Set of the keys it was below, pgid, kind, kindFor }
  let baseKeys = null; // null: no first hello yet (or its look failed)
  let tainted = false;
  let gates = []; // { pid, start }: the first gate, and the gate that asks now
  let opened = false;
  let unclear = new Set(); // programs the last look could not read
  const startOf = (rows, pid) => rows.find((row) => row.pid === pid)?.start ?? null;
  const counted = (rows) => {
    const excluded = new Set();
    for (const gate of gates) {
      const gateRow = rows.find((row) => row.pid === gate.pid && row.start === gate.start);
      if (!gateRow) continue;
      excluded.add(gateRow.pid);
      for (const row of descendantsOf(rows, gateRow.pid)) excluded.add(row.pid);
    }
    const below = descendantsOf(rows, rootPid);
    return [...below, ...lostOnes(rows, new Set(below.map((row) => row.pid)))].filter((row) => !excluded.has(row.pid) && normal(row.command) !== "<defunct>");
  };
  const note = (rows) => {
    if (!Array.isArray(rows)) return;
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    rememberDescendants(rows, seen, rootPid);
    for (const row of rows) {
      const entry = seen.get(keyOf(row));
      if (!entry) continue;
      entry.above ??= new Set();
      const passed = new Set([row.pid]);
      for (let up = byPid.get(row.ppid); up && up.pid !== rootPid && !passed.has(up.pid); up = byPid.get(up.ppid)) {
        passed.add(up.pid);
        entry.above.add(keyOf(up));
        for (const key of seen.get(keyOf(up))?.above || []) entry.above.add(key);
      }
      if (row.pgid > 1) entry.pgid = row.pgid;
      const kind = openclawProgram(row, byPid.get(row.ppid), rootPid, openclawFolder);
      if (kind) Object.assign(entry, { kind, kindFor: normal(row.command) });
    }
  };
  const fromGate = (entry) => gates.some((gate) => entry.above?.has(`${gate.pid}|${gate.start}`) || (entry.pid === gate.pid && entry.start === gate.start));
  // The living programs that belong to OpenClaw but are not below it any more.
  const lostOnes = (rows, belowPids) => {
    const root = rows.find((row) => row.pid === rootPid);
    const groups = new Set([root?.pgid]);
    for (const entry of seen.values()) if (!fromGate(entry)) groups.add(entry.pgid);
    const since = Date.parse(root?.start);
    return rows.filter((row) => {
      if (row.pid <= 1 || row.pid === rootPid || row.pid === process.pid || belowPids.has(row.pid)) return false;
      const entry = seen.get(keyOf(row));
      if (entry) return !fromGate(entry);
      return row.ppid === 1 && row.pgid > 1 && groups.has(row.pgid) && Date.parse(row.start) >= since;
    });
  };
  // What a program of OpenClaw was when its parent still lived counts on, as long as its command line is the same.
  const kindOf = (rows, row) => {
    const kind = openclawProgram(row, rows.find((one) => one.pid === row.ppid), rootPid, openclawFolder);
    const before = seen.get(keyOf(row));
    return kind || (before?.kindFor === normal(row.command) ? before.kind : "");
  };
  const leadsToOwn = (rows, row) => descendantsOf(rows, row.pid).some((one) => gates.some((gate) => gate.pid === one.pid && gate.start === one.start) || kindOf(rows, one) === "claude");
  const own = (rows, row) => {
    const kind = kindOf(rows, row);
    return kind === "worker" || kind === "claude" || (kind === "starter" && (leadsToOwn(rows, row) || row.ppid === 1)); // a starter that lost its parent is only ending; what is below it is judged itself
  };
  // The commands of the helper in this look. A program that can't be read yet counts from the second look on (`again`: look once more).
  const judge = (rows, why) => {
    const strangers = counted(rows).filter((row) => !baseKeys.has(keyOf(row)) && !own(rows, row));
    const before = unclear;
    unclear = new Set(strangers.filter(unreadable).map(keyOf));
    if (strangers.some((row) => !unreadable(row) || before.has(keyOf(row)))) return { ok: false, why };
    return unclear.size ? { ok: true, again: true } : { ok: true };
  };
  const exactHelper = (row) => ownHelpers.some((known) => normal(known) === normal(row.command));
  return {
    // Every look at the processes, also with no question open: remembers what is below OpenClaw now.
    note,
    // -> { ok: true } or { ok: false, why }. Only the first call counts.
    baseline(rows, gateIdentity) {
      note(rows);
      if (baseKeys !== null || tainted) return { ok: baseKeys !== null && !tainted };
      if (!Array.isArray(rows)) {
        tainted = true;
        return { ok: false, why: "the processes could not be looked at" };
      }
      const gate = gateIdentity && Number.isInteger(gateIdentity.pid) ? { pid: gateIdentity.pid, start: gateIdentity.start ?? startOf(rows, gateIdentity.pid) } : null;
      if (gate) gates = [gate];
      const parents = new Set(gate ? ancestorsBelow(rows, gate.pid, rootPid) : []);
      // One that can't be read yet is neither explained nor held against OpenClaw: it is judged at the question.
      const below = counted(rows).filter((row) => !unreadable(row));
      baseKeys = new Set(below.map(keyOf));
      for (const row of below) if (!parents.has(row.pid) && !exactHelper(row) && !kindOf(rows, row)) tainted = true;
      return tainted ? { ok: false, why: "something other than OpenClaw's own helpers ran before the first question" } : { ok: true };
    },
    // The question opens: -> { ok: true } or { ok: false, why }.
    open(rows, gateIdentity) {
      note(rows);
      if (baseKeys === null) return { ok: false, why: "the first look at what OpenClaw started was never made" };
      if (tainted) return { ok: false, why: "something other than OpenClaw's own helpers ran before the first question" };
      if (!Array.isArray(rows)) return { ok: false, why: "the processes could not be looked at" };
      if (gateIdentity && Number.isInteger(gateIdentity.pid)) gates = [...gates.slice(0, 1), { pid: gateIdentity.pid, start: gateIdentity.start ?? startOf(rows, gateIdentity.pid) }];
      opened = true;
      return judge(rows, "a command of the helper is running");
    },
    // Every 250 ms and once more right before a Yes is passed on.
    check(rows) {
      note(rows);
      if (!opened) return { ok: false, why: "no question is open" };
      if (!Array.isArray(rows)) return { ok: false, why: "the processes could not be looked at" };
      return judge(rows, "the helper started something else");
    }
  };
}

// The programs between OpenClaw (`rootPid`) and the program `pid`: what started it (exclusive of both ends).
function ancestorsBelow(rows, pid, rootPid) {
  const parent = new Map(rows.map((row) => [row.pid, row.ppid]));
  const out = [];
  for (let current = parent.get(pid); current && current !== rootPid && current > 1 && !out.includes(current); current = parent.get(current)) out.push(current);
  return out;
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
