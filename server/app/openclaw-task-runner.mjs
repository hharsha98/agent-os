// server/runtime/agents/openclaw-task-runner.mjs
import { spawn as spawn2 } from "node:child_process";
import crypto2 from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// server/runtime/process-tree.js
import { execFile, spawn, spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
var isWindows = process.platform === "win32";
var isLinux = process.platform === "linux";
var inFlightKills = /* @__PURE__ */ new Set();
var PS_ARGS = ["-A", "-o", "pid=,ppid="];
var PS_COMMAND = process.platform === "darwin" ? "/bin/ps" : "ps";
var PS_TIMEOUT_MS = 2e3;
var PROC_DIR = "/proc";
var NUMERIC = /^\d+$/;
function isSignalablePid(pid) {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}
function descendantsFromPsOutput(text, pid) {
  const children = /* @__PURE__ */ new Map();
  for (const line of String(text || "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
    if (!match) continue;
    const child = Number(match[1]);
    const parent = Number(match[2]);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  }
  const found = [];
  const seen = /* @__PURE__ */ new Set([pid]);
  const queue = [pid];
  while (queue.length) {
    const current = queue.shift();
    for (const child of children.get(current) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}
function parseProcStat(text) {
  const source = String(text ?? "");
  const open = source.indexOf("(");
  const close = source.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = source.slice(0, open).trim();
  const [, ppid] = source.slice(close + 1).trim().split(/\s+/);
  if (!NUMERIC.test(pid) || !NUMERIC.test(ppid || "")) return null;
  return { pid: Number(pid), ppid: Number(ppid) };
}
function procLine(statText) {
  const row = parseProcStat(statText);
  return row ? `${row.pid} ${row.ppid}` : null;
}
async function procPsText() {
  if (!isLinux) return "";
  let names;
  try {
    names = await readdir(PROC_DIR);
  } catch {
    return "";
  }
  const lines = [];
  for (const name of names) {
    if (!NUMERIC.test(name)) continue;
    try {
      const line = procLine(await readFile(`${PROC_DIR}/${name}/stat`, "utf8"));
      if (line) lines.push(line);
    } catch {
    }
  }
  return lines.join("\n");
}
async function listDescendants(pid) {
  if (isWindows || !isSignalablePid(pid)) return [];
  const psText = await new Promise((resolve) => {
    execFile(PS_COMMAND, PS_ARGS, { timeout: PS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? null : stdout);
    });
  });
  return descendantsFromPsOutput(psText ?? await procPsText(), pid);
}
function isAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}
function signalTree(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
async function killProcessTree(pid, { graceMs = 1500 } = {}) {
  if (!isSignalablePid(pid)) return;
  if (isWindows) {
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"]);
      killer.once("exit", () => resolve());
      killer.once("error", () => resolve());
    });
    return;
  }
  const descendants = (await listDescendants(pid)).filter(isSignalablePid);
  const leaderSignalled = signalTree(pid, "SIGTERM");
  for (const child of descendants) signalTree(child, "SIGTERM");
  const targets = [pid, ...descendants];
  const stillRunning = () => {
    for (let index = targets.length - 1; index >= 0; index -= 1) {
      if (!isAlive(targets[index])) targets.splice(index, 1);
    }
    return targets.length > 0;
  };
  if (!leaderSignalled && !stillRunning()) return;
  inFlightKills.add(targets);
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      inFlightKills.delete(targets);
      clearInterval(poll);
      clearTimeout(timer);
      resolve();
    };
    const poll = setInterval(() => {
      if (!stillRunning()) finish();
    }, 50);
    const timer = setTimeout(() => {
      for (const target of targets) {
        if (isAlive(target)) signalTree(target, "SIGKILL");
      }
      setTimeout(finish, 1e3);
    }, graceMs);
  });
}

// server/runtime/agents/openclaw-ask-line.js
var ASK_EVENT_NAME = "AGENT_OS_EVENT";
var ASK_EVENT_PREFIX = `${ASK_EVENT_NAME} `;
var QUIET_PREFIX = "Did this without asking (your setting): ";
var QUIET_MORE_LINE = "More steps like this are not listed.";
var isEventWord = (word) => typeof word === "string" && /^[0-9a-f]{32}$/.test(word);
function askEventLine(event, word) {
  if (!isEventWord(word)) throw new Error("An event line needs the run's word.");
  return `${ASK_EVENT_PREFIX}${word} ${JSON.stringify(event)}`;
}

// server/runtime/agents/process-watch.js
import { execFile as execFile2 } from "node:child_process";

// server/runtime/tasks/apps.js
function squeeze(name) {
  return String(name).toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");
}
var REFUSED_EXACT = new Set(
  [
    "Terminal",
    "iTerm",
    "iTerm2",
    "Warp",
    "Ghostty",
    "kitty",
    "Alacritty",
    "WezTerm",
    "Hyper",
    "Script Editor",
    "Automator",
    "Shortcuts",
    "System Settings",
    "System Preferences",
    "Keychain Access",
    "Passwords",
    "Bitwarden",
    "Dashlane",
    "LastPass",
    // Apps that hold a terminal or run commands for an AI: a helper in one of them could run anything.
    "Visual Studio Code",
    "Visual Studio Code - Insiders",
    "VSCodium",
    "Windsurf",
    "Zed",
    "Xcode",
    "ChatGPT",
    "Tabby",
    "Rio",
    "Termius",
    "Activity Monitor",
    "Grok Bot",
    "Grok Build",
    // Editors with a terminal, and more password apps (the same names as the full task's terminal group and "never" list below).
    "Antigravity",
    "Nova",
    "TextMate",
    "Eclipse",
    "Fleet",
    "Rider",
    "Enpass",
    "NordPass",
    "Proton Pass",
    "Strongbox",
    "RoboForm",
    "Keeper Password Manager"
  ].map(squeeze)
);
var FULL_NEVER_EXACT = new Set(["Keychain Access", "Passwords", "Enpass", "NordPass", "Proton Pass", "Strongbox", "RoboForm", "Keeper Password Manager"].map(squeeze));
var FULL_NEVER_PREFIX = ["1password", "keepass", "bitwarden", "dashlane", "lastpass", "agentos", "enpass", "nordpass", "protonpass", "strongbox", "roboform", "keeperpassword"];
var FULL_ASK_EXACT = new Set(["System Settings", "System Preferences", "ChatGPT"].map(squeeze));
var FULL_ASK_PREFIX = ["claude", "codex", "hermes", "openclaw", "grok"];
var FULL_TERMINAL_EXACT = new Set(
  [
    "Terminal",
    "iTerm",
    "iTerm2",
    "Warp",
    "Ghostty",
    "kitty",
    "Alacritty",
    "WezTerm",
    "Hyper",
    "Tabby",
    "Rio",
    "Termius",
    "Visual Studio Code",
    "Visual Studio Code - Insiders",
    "VSCodium",
    "Zed",
    "Xcode",
    "Script Editor",
    "Automator",
    "Shortcuts",
    "Cursor",
    "Windsurf",
    "Antigravity",
    "Nova",
    "TextMate",
    "Eclipse",
    "Fleet",
    "Rider"
  ].map(squeeze)
);
var FULL_TERMINAL_PREFIX = ["xcode", "cursor", "windsurf", "antigravity", "intellijidea", "pycharm", "webstorm", "goland", "clion", "rubymine", "phpstorm", "datagrip", "androidstudio", "sublimetext", "eclipse"];
function fullAppRule(name) {
  const key = squeeze(typeof name === "string" ? name.trim() : "");
  if (!key) return "free";
  if (FULL_NEVER_EXACT.has(key) || FULL_NEVER_PREFIX.some((prefix) => key.startsWith(prefix))) return "never";
  if (FULL_ASK_EXACT.has(key) || FULL_ASK_PREFIX.some((prefix) => key.startsWith(prefix))) return "ask";
  if (FULL_TERMINAL_EXACT.has(key) || FULL_TERMINAL_PREFIX.some((prefix) => key.startsWith(prefix))) return "ask";
  return "free";
}
function fullAppGroup(name) {
  const key = squeeze(typeof name === "string" ? name.trim() : "");
  if (!key || fullAppRule(name) !== "ask") return "";
  if (FULL_TERMINAL_EXACT.has(key) || FULL_TERMINAL_PREFIX.some((prefix) => key.startsWith(prefix))) return "terminal";
  if (key === squeeze("System Settings") || key === squeeze("System Preferences")) return "settings";
  return "other";
}
var BROWSERS = [
  "Safari",
  "Google Chrome",
  "Google Chrome Beta",
  "Google Chrome Canary",
  "Chromium",
  "Firefox",
  "Arc",
  "Brave Browser",
  "Microsoft Edge",
  "Opera",
  "Vivaldi",
  "Orion",
  "Zen",
  "DuckDuckGo",
  "ChatGPT Atlas",
  "Comet"
];
var BROWSER_KEYS = new Set(BROWSERS.map(squeeze));

// server/runtime/agents/process-watch.js
var PS_ENV = { ...process.env, LC_ALL: "C" };
var LINE = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)\s+)?(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
var normal = (text) => String(text).replace(/\s+/g, " ").trim();
var keyOf = (row) => `${row.pid}|${row.start}`;
function listProcesses(run = execFile2) {
  return new Promise((resolve) => {
    try {
      run("ps", ["-axo", "pid=,ppid=,pgid=,lstart=,command="], { env: PS_ENV, maxBuffer: 64 * 1024 * 1024, timeout: 5e3, encoding: "utf8" }, (error, stdout) => {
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
  const known = /* @__PURE__ */ new Set([rootPid]);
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
var isITermServer = (command) => /(^|\/)iTermServer(-[\d.]+)?(\s|$)/.test(String(command || ""));
var APP_PROGRAM = /\/([^/]+)\.app\/Contents\/MacOS\//;
function createTerminalWatch() {
  let baseline = null;
  const remembered = /* @__PURE__ */ new Map();
  function terminalRoots(rows) {
    const roots = [];
    for (const row of rows) {
      const name = APP_PROGRAM.exec(row.command)?.[1];
      if (name && fullAppGroup(name) === "terminal") roots.push({ name, row });
      else if (isITermServer(row.command)) roots.push({ name: "iTerm2", row });
    }
    return roots;
  }
  function underTerminals(rows) {
    const found = [];
    for (const { name, row: root } of terminalRoots(rows)) {
      for (const row of descendantsOf(rows, root.pid)) {
        if (row.command.includes(`/${name}.app/Contents/`)) continue;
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
      const byApp = /* @__PURE__ */ new Map();
      for (const [key, entry] of remembered) {
        if (alive.has(key) && !byApp.has(entry.app)) byApp.set(entry.app, normal(entry.row.command).slice(0, 60));
      }
      return [...byApp].map(([app, program]) => ({ app, program }));
    }
  };
}
var OPENCLAW_FILE = /^(?:\/\S*\/)?node (\/\S*\/node_modules\/openclaw\/dist\/(\S+\.js))(?: |$)/;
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
var unreadable = (row) => /^\([^()]*\)$/.test(normal(row.command));
function createChildrenWatch({ rootPid, ownHelpers = [], openclawFolder = null }) {
  const seen = /* @__PURE__ */ new Map();
  let baseKeys = null;
  let tainted = false;
  let gates = [];
  let opened = false;
  let unclear = /* @__PURE__ */ new Set();
  const startOf = (rows, pid) => rows.find((row) => row.pid === pid)?.start ?? null;
  const counted = (rows) => {
    const excluded = /* @__PURE__ */ new Set();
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
      entry.above ??= /* @__PURE__ */ new Set();
      const passed = /* @__PURE__ */ new Set([row.pid]);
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
  const fromGate = (entry) => gates.some((gate) => entry.above?.has(`${gate.pid}|${gate.start}`) || entry.pid === gate.pid && entry.start === gate.start);
  const lostOnes = (rows, belowPids) => {
    const root = rows.find((row) => row.pid === rootPid);
    const groups = /* @__PURE__ */ new Set([root?.pgid]);
    for (const entry of seen.values()) if (!fromGate(entry)) groups.add(entry.pgid);
    const since = Date.parse(root?.start);
    return rows.filter((row) => {
      if (row.pid <= 1 || row.pid === rootPid || row.pid === process.pid || belowPids.has(row.pid)) return false;
      const entry = seen.get(keyOf(row));
      if (entry) return !fromGate(entry);
      return row.ppid === 1 && row.pgid > 1 && groups.has(row.pgid) && Date.parse(row.start) >= since;
    });
  };
  const kindOf = (rows, row) => {
    const kind = openclawProgram(row, rows.find((one) => one.pid === row.ppid), rootPid, openclawFolder);
    const before = seen.get(keyOf(row));
    return kind || (before?.kindFor === normal(row.command) ? before.kind : "");
  };
  const leadsToOwn = (rows, row) => descendantsOf(rows, row.pid).some((one) => gates.some((gate) => gate.pid === one.pid && gate.start === one.start) || kindOf(rows, one) === "claude");
  const own = (rows, row) => {
    const kind = kindOf(rows, row);
    return kind === "worker" || kind === "claude" || kind === "starter" && (leadsToOwn(rows, row) || row.ppid === 1);
  };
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
function ancestorsBelow(rows, pid, rootPid) {
  const parent = new Map(rows.map((row) => [row.pid, row.ppid]));
  const out = [];
  for (let current = parent.get(pid); current && current !== rootPid && current > 1 && !out.includes(current); current = parent.get(current)) out.push(current);
  return out;
}
var LOOK_EVERY_MS = 1e3;
var END_WAIT_MS = 3e3;
var STUCK_LINES_MAX = 20;
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function readStartTime(pid, run = execFile2) {
  return new Promise((resolve) => {
    try {
      run("ps", ["-o", "lstart=", "-p", String(pid)], { env: PS_ENV, timeout: 3e3, encoding: "utf8" }, (error, stdout) => {
        const start = normal(stdout || "");
        if (!error && start) return resolve({ state: "ok", start });
        resolve(error && error.code !== 1 ? { state: "unknown" } : start ? { state: "unknown" } : { state: "gone" });
      });
    } catch {
      resolve({ state: "unknown" });
    }
  });
}
function rememberDescendants(rows, remembered, rootPid, { ownPid = process.pid } = {}) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const known = /* @__PURE__ */ new Set();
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
async function cleanUpLeftovers(entries, deps = {}) {
  const kill = deps.kill || ((pid, signal2) => process.kill(pid, signal2));
  const wait = deps.sleep || sleep;
  const now = deps.now || Date.now;
  const readStart = deps.readStart || readStartTime;
  const protect = deps.protect instanceof Set ? deps.protect : /* @__PURE__ */ new Set();
  const mine = entries.filter((entry) => Number.isInteger(entry.pid) && entry.pid > 1 && entry.pid !== process.pid && !protect.has(entry.pid));
  if (!mine.length) return { ended: [], stuck: [] };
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
      }
    }
    return who;
  };
  const touched = [];
  const stuck = /* @__PURE__ */ new Set();
  for (const entry of mine) {
    const who = await signal(entry, "SIGTERM");
    if (who === "same") touched.push(entry);
    else if (who === "unknown") stuck.add(entry);
  }
  const deadline = now() + END_WAIT_MS;
  let left = touched;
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
  for (const entry of left) if (await signal(entry, "SIGKILL") === "unknown") stuck.add(entry);
  if (touched.length) await wait(200);
  const ended = [];
  for (const entry of touched) {
    const who = await identity(entry);
    if (who === "same" || who === "unknown") stuck.add(entry);
    else ended.push(entry);
  }
  return { ended, stuck: [...stuck] };
}

// server/runtime/agents/step-questions.js
import crypto from "node:crypto";

// server/runtime/agents/visible-marks.js
var HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Zs}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;
function markHidden(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(HIDDEN, (char) => char === "\n" || char === "	" || char === " " ? char : `\u27E8U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}\u27E9`);
}

// server/runtime/agents/step-questions.js
var ASK_TIMEOUT_MS = 27e4;
var MAX_APP_TEXT_CHARS = 2e3;
var newQuestionId = () => `q_${crypto.randomBytes(6).toString("hex")}`;
var MAX_COMMAND_CHARS = 4e3;
var MAX_QUESTIONS = 10;
var UNANSWERED_LIMIT = 2;
function wholeCommand(text) {
  return markHidden(text);
}
function oneLine(text, max = 300) {
  return markHidden(String(text ?? "").replace(/[\r\n\t]+/g, " ")).replace(/ {2,}/g, " ").trim().slice(0, max);
}
var appText = (text) => oneLine(text, Infinity);
var MAX_QUIET_LINES = 200;
var quietLineText = (text) => `${QUIET_PREFIX}${oneLine(text, 300)}`.slice(0, 300);
function createQuietLog(out) {
  let count = 0;
  return {
    note(text) {
      count += 1;
      if (count <= MAX_QUIET_LINES) out({ type: "system", text: quietLineText(text), data: { withoutAsking: true } });
      else if (count === MAX_QUIET_LINES + 1) out({ type: "system", text: QUIET_MORE_LINE, data: { withoutAskingMore: true } });
      return true;
    },
    count: () => count
  };
}
function createQuestionDesk({ out, timeoutMs = ASK_TIMEOUT_MS, now = Date.now, newId = newQuestionId } = {}) {
  let counter = 0;
  let unanswered = 0;
  let open = null;
  let stopped = false;
  const waiting = [];
  function show({ question, resolve }) {
    const id = question.id;
    const limit = Number.isFinite(question.timeoutMs) && question.timeoutMs > 0 ? question.timeoutMs : timeoutMs;
    const event = { type: "ask", id, kind: question.kind === "app" ? "app" : "command", text: question.kind === "app" ? appText(question.text) : wholeCommand(question.text) };
    if (event.kind === "app" && question.app) event.app = oneLine(question.app, 80);
    if (event.kind === "app" && question.group) event.group = question.group;
    event.expiresAt = new Date(now() + limit).toISOString();
    out(event);
    let timer = null;
    const settle = (allowed, by) => {
      if (!open || open.id !== id) return;
      open = null;
      clearTimeout(timer);
      if (by === "timeout") unanswered += 1;
      else if (by === "person") unanswered = 0;
      out({ type: "asked", id, allowed, by });
      resolve(allowed);
      const next = waiting.shift();
      if (next) show(next);
    };
    open = { id, settle };
    timer = setTimeout(() => settle(false, "timeout"), limit);
  }
  return {
    ask(question) {
      return new Promise((resolve) => {
        if (stopped) return resolve(false);
        counter += 1;
        const id = newId();
        const refuse = (by) => {
          out({ type: "asked", id, allowed: false, by });
          resolve(false);
        };
        if (counter > MAX_QUESTIONS) return refuse("limit");
        if (unanswered >= UNANSWERED_LIMIT) return refuse("nobody_there");
        if (question.kind !== "app" && wholeCommand(question.text).length > MAX_COMMAND_CHARS) return refuse("too_long");
        if (question.kind === "app" && (appText(question.text).length > MAX_APP_TEXT_CHARS || oneLine(question.app ?? "", Infinity).length > 80)) return refuse("too_long");
        const entry = { question: { ...question, id }, resolve };
        if (open) waiting.push(entry);
        else show(entry);
      });
    },
    // The server's line, already parsed. True only when it settled the open question.
    answer(message) {
      if (!message || typeof message !== "object" || message.type !== "answer" || typeof message.id !== "string") return false;
      if (typeof message.allow !== "boolean") return false;
      if (!open || open.id !== message.id) return false;
      open.settle(message.allow, "person");
      return true;
    },
    isOpen: () => open !== null,
    // A question that is not shown at all: No at once, with the reason ("asked" only).
    refuse(by) {
      counter += 1;
      out({ type: "asked", id: newId(), allowed: false, by });
      return false;
    },
    // The open question ends as No for this reason ("other_step": another step started; "too_late": Hermes went on).
    settleOpen(by) {
      if (!open) return false;
      open.settle(false, by);
      return true;
    },
    // The task is ending: the open question is No ("stopped"), the waiting ones are No and never shown.
    stop() {
      stopped = true;
      for (const entry of waiting.splice(0)) entry.resolve(false);
      open?.settle(false, "stopped");
    }
  };
}

// server/runtime/agents/openclaw-task-runner.mjs
var STOP_AFTER_EXTRA_SECONDS = 30;
var GRACE_BEFORE_KILL_MS = 1e4;
function stopAfterMs(budgetSeconds) {
  return (Number(budgetSeconds) + STOP_AFTER_EXTRA_SECONDS) * 1e3;
}
function exitCodeAfter(code, signal) {
  if (typeof code === "number") return code;
  const number = signal ? os.constants.signals[signal] : 0;
  return 128 + (number || 0);
}
function parseJobLine(line) {
  let job;
  try {
    job = JSON.parse(line);
  } catch {
    return { ok: false, message: "The OpenClaw task runner got a job line that is not valid JSON." };
  }
  const good = job && typeof job === "object" && !Array.isArray(job) && typeof job.openclawPath === "string" && job.openclawPath && Array.isArray(job.args) && job.args.every((arg) => typeof arg === "string") && typeof job.prompt === "string" && typeof job.cwd === "string" && typeof job.budgetSeconds === "number" && Number.isFinite(job.budgetSeconds);
  if (!good) return { ok: false, message: "The OpenClaw task runner got a job line with something missing." };
  if (!isEventWord(job.eventWord)) return { ok: false, message: "The OpenClaw task runner got a job line without the run's word." };
  const { openclawPath, args, prompt, cwd, budgetSeconds, eventWord: eventWord2 } = job;
  const out = { openclawPath, args, prompt, cwd, budgetSeconds, eventWord: eventWord2 };
  if (job.terminals === true) out.terminals = true;
  if (job.askSteps === false && job.gate !== void 0) out.askSteps = false;
  if (job.gate !== void 0) {
    const g = job.gate;
    const fine = g && typeof g === "object" && typeof g.dir === "string" && typeof g.socket === "string" && typeof g.token === "string" && path.isAbsolute(g.dir) && g.socket === path.join(g.dir, "g.sock") && g.token.length >= 16 && Buffer.byteLength(g.socket) < 100;
    if (!fine) return { ok: false, message: "The OpenClaw task runner got a job line with a bad question channel." };
    out.gate = { dir: g.dir, socket: g.socket, token: g.token };
  }
  return { ok: true, job: out };
}
var normal2 = (text) => String(text).replace(/\s+/g, " ").trim();
async function cleanUpLeftovers2(entries, deps = {}) {
  const writeEvent = deps.writeEvent || ((event) => writeEventLine(event));
  const { ended, stuck } = await cleanUpLeftovers(entries, deps);
  const oneLine2 = (entry) => normal2(entry.command).slice(0, 60);
  for (const entry of ended.slice(0, 5)) writeEvent({ type: "system", data: { endedProgram: oneLine2(entry) } });
  for (const entry of stuck.slice(0, STUCK_LINES_MAX)) writeEvent({ type: "system", data: { leftover: oneLine2(entry), pid: entry.pid, start: entry.start } });
  if (stuck.length > STUCK_LINES_MAX) writeEvent({ type: "system", data: { moreCouldNotEnd: stuck.length - STUCK_LINES_MAX } });
}
var CLEANUP_ROUNDS = 3;
function watchDescendants(rootPid, deps = {}) {
  const remembered = /* @__PURE__ */ new Map();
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
    terminals?.look(rows);
    worked += 1;
    rememberDescendants(rows, remembered, rootAlive ? rootPid : 0);
    if (rootAlive) deps.onRows?.(rows);
  };
  const loop = () => {
    if (stopped) return;
    inflight = look().catch(() => {
    }).then(() => {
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
      rootAlive = false;
      await look().catch(() => {
      });
      if (!worked) {
        (deps.writeEvent || writeEventLine)({ type: "system", data: { leftoverUnchecked: true } });
        return;
      }
      for (const found of terminals?.finish(lastRows) || []) (deps.writeEvent || writeEventLine)({ type: "system", data: { terminalUsed: found.app, program: found.program } });
      const handled = /* @__PURE__ */ new Set();
      const takeFresh = () => {
        const fresh = [...remembered.entries()].filter(([key]) => !handled.has(key));
        for (const [key] of fresh) handled.add(key);
        return fresh.map(([, entry]) => entry);
      };
      const cleanDeps = { ...deps, observe: () => look().catch(() => {
      }) };
      await cleanUpLeftovers2(takeFresh(), cleanDeps);
      if (!remembered.size) return;
      for (let round = 1; round <= CLEANUP_ROUNDS + 1; round += 1) {
        await look().catch(() => {
        });
        const fresh = takeFresh();
        if (!fresh.length) break;
        if (round > CLEANUP_ROUNDS) {
          const writeEvent = deps.writeEvent || writeEventLine;
          for (const entry of fresh.slice(0, STUCK_LINES_MAX)) writeEvent({ type: "system", data: { leftover: normal2(entry.command).slice(0, 60), pid: entry.pid, start: entry.start } });
          if (fresh.length > STUCK_LINES_MAX) writeEvent({ type: "system", data: { moreCouldNotEnd: fresh.length - STUCK_LINES_MAX } });
          break;
        }
        await cleanUpLeftovers2(fresh, cleanDeps);
      }
    }
  };
}
var lastStderrChar = "\n";
var eventWord = null;
function writeEventLine(event, write = (text) => process.stderr.write(text), word = eventWord) {
  write(`${lastStderrChar === "\n" ? "" : "\n"}${askEventLine(event, word)}
`);
  lastStderrChar = "\n";
}
function writeTextLine(text) {
  process.stderr.write(`${lastStderrChar === "\n" ? "" : "\n"}${text}
`);
  lastStderrChar = "\n";
}
var noteStderr = (chunk) => {
  const last = chunk[chunk.length - 1];
  if (last !== void 0) lastStderrChar = last === 10 || last === "\n" ? "\n" : "x";
};
function tokenFits(given, token) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(token);
  return a.length === b.length && crypto2.timingSafeEqual(a, b);
}
function folderOfOpenclaw(openclawPath) {
  try {
    return /^(\/.*\/node_modules\/openclaw)\/[^/]+$/.exec(realpathSync(openclawPath))?.[1] ?? null;
  } catch {
    return null;
  }
}
function openQuestionChannel(gate, { write = writeEventLine, timeoutMs = ASK_TIMEOUT_MS, rootPid = null, list = listProcesses, everyMs = 250, ownHelpers = void 0, askSteps = true, openclawFolder = null } = {}) {
  const quiet = askSteps === false ? createQuietLog(write) : null;
  const children = rootPid ? createChildrenWatch({ rootPid, openclawFolder, ...ownHelpers ? { ownHelpers } : {} }) : null;
  let baseline = null;
  let helloSeen = false;
  let watching = null;
  let timer = null;
  let firstLook = null;
  const stopWatching = () => {
    clearInterval(timer);
    timer = null;
    watching = null;
  };
  function hello(message) {
    if (!children || helloSeen) return;
    helloSeen = true;
    const pid = Number.isInteger(message.pid) && message.pid > 1 ? message.pid : null;
    baseline = Promise.resolve().then(() => list()).then((rows) => children.baseline(rows, pid ? { pid } : null)).catch(() => children.baseline(null, null));
  }
  async function startWatching(gateIdentity) {
    if (!children) return;
    if (!gateIdentity) return void desk.settleOpen("other_step");
    const mine = {};
    watching = mine;
    await baseline;
    const rows = await list();
    if (watching !== mine) return;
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
  mkdirSync(gate.dir, { mode: 448 });
  chmodSync(gate.dir, 448);
  const server = net.createServer((socket) => {
    let buffer = "";
    let first = true;
    socket.setEncoding("utf8");
    socket.on("error", () => {
    });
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
          if (quiet && typeof message.withoutAsking === "string") quiet.note(message.withoutAsking.slice(0, 4e3));
          socket.end();
          continue;
        }
        if (message.kind !== "app" && message.kind !== "command") return socket.destroy();
        askingGate = Number.isInteger(message.pid) && message.pid > 1 ? { pid: message.pid } : null;
        desk.ask({ kind: message.kind, text: String(message.text ?? ""), app: typeof message.app === "string" ? message.app : void 0, group: ["terminal", "settings", "other"].includes(message.group) ? message.group : void 0 }).then((allow) => {
          try {
            socket.end(`${JSON.stringify({ allow })}
`);
          } catch {
          }
        });
      }
    });
  });
  server.on("error", () => {
  });
  server.listen(gate.socket, () => {
    try {
      chmodSync(gate.socket, 384);
    } catch {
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
          await new Promise((resolve) => setTimeout(resolve, 150));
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
      try {
        server.close();
      } catch {
      }
      try {
        rmSync(gate.dir, { recursive: true, force: true });
      } catch {
      }
    },
    ready: new Promise((resolve) => server.once("listening", resolve))
  };
}
function startOpenclaw(job, { exit }) {
  eventWord = job.eventWord;
  let child;
  let stopping = false;
  let killTimer = null;
  let budgetTimer = null;
  try {
    child = spawn2(job.openclawPath, job.args, { cwd: job.cwd, stdio: ["pipe", "inherit", "pipe"], windowsHide: true });
  } catch (error) {
    writeTextLine(`Could not start openclaw: ${error?.message || error}`);
    exit(127);
    return { requestStop() {
    } };
  }
  child.once("error", (error) => {
    if (child.pid) return;
    writeTextLine(`Could not start openclaw: ${error?.message || error}`);
    exit(127);
  });
  child.stderr.on("data", (chunk) => {
    noteStderr(chunk);
    process.stderr.write(chunk);
  });
  child.stderr.on("error", () => {
  });
  child.stdin.on("error", () => {
  });
  let channel = null;
  if (job.gate) {
    try {
      channel = openQuestionChannel(job.gate, { rootPid: child.pid, askSteps: job.askSteps, openclawFolder: folderOfOpenclaw(job.openclawPath) });
    } catch (error) {
      writeTextLine(`Could not open the question channel: ${error?.message || error}`);
    }
  }
  child.stdin.end(job.prompt);
  const watcher = process.platform !== "win32" && child.pid ? watchDescendants(child.pid, { terminals: job.terminals === true, onRows: (rows) => channel?.note(rows) }) : null;
  child.once("exit", (code, signal) => {
    clearTimeout(killTimer);
    clearTimeout(budgetTimer);
    channel?.close();
    const result = exitCodeAfter(code, signal);
    if (!watcher) return exit(result);
    watcher.finish().then(() => exit(result), () => exit(result));
  });
  const requestStop = () => {
    if (stopping) return;
    stopping = true;
    channel?.desk.stop();
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    if (process.platform === "win32") {
      killProcessTree(child.pid);
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
    }
    killTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      writeTextLine("OpenClaw did not stop after 10 seconds, so it and what it started were ended by force. A program may still be running.");
      killProcessTree(child.pid, { graceMs: 500 });
    }, GRACE_BEFORE_KILL_MS);
  };
  budgetTimer = setTimeout(requestStop, stopAfterMs(job.budgetSeconds));
  return { requestStop, answer: (message) => channel ? channel.answer(message) : false };
}
function isMain() {
  try {
    return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
function main() {
  const exit = (code) => {
    process.stderr.write("", () => process.exit(code));
  };
  let controller = null;
  let jobRead = false;
  let earlyStop = false;
  const onStop = () => {
    if (controller) controller.requestStop();
    else if (!earlyStop) {
      earlyStop = true;
      if (!jobRead) exit(130);
    }
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  process.on("SIGHUP", onStop);
  let buffer = "";
  process.stdin.setEncoding("utf8");
  const readAnswers = () => {
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        controller?.answer?.(JSON.parse(line));
      } catch {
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
      process.stderr.write(`${parsed.message}
`);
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
  process.stdin.on("end", onStop);
  process.stdin.on("close", onStop);
  process.stdin.on("error", onStop);
}
if (isMain()) main();
export {
  CLEANUP_ROUNDS,
  END_WAIT_MS,
  GRACE_BEFORE_KILL_MS,
  LOOK_EVERY_MS,
  STOP_AFTER_EXTRA_SECONDS,
  STUCK_LINES_MAX,
  cleanUpLeftovers2 as cleanUpLeftovers,
  exitCodeAfter,
  folderOfOpenclaw,
  listProcesses,
  openQuestionChannel,
  parseJobLine,
  readStartTime,
  rememberDescendants,
  stopAfterMs,
  writeEventLine
};
