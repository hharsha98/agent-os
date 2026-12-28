// Pure helpers for the OpenClaw screen gate (and testable without a screen): which window really gets a click, and whether
// an AI works inside a terminal window. No program is started here except through the functions passed in.
import { execFile } from "node:child_process";
import path from "node:path";

// ---- which window is in front --------------------------------------------------------------------------------------
// The windows front to back (CGWindowList order), with owner process and place. Layer 0 only (normal windows).
const WINDOW_LIST = `ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [];
JSON.stringify(list.filter((w) => w.kCGWindowLayer === 0).map((w) => { const b = w.kCGWindowBounds;
  return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, x: b.X, y: b.Y, width: b.Width, height: b.Height }; }))`;

// -> the windows or null when macOS did not say.
export function defaultWindowList() {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", WINDOW_LIST], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      try {
        const list = error ? null : JSON.parse(String(stdout));
        resolve(Array.isArray(list) ? list : null);
      } catch {
        resolve(null);
      }
    });
  });
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// The windows that lie in front of a window of `pid` and overlap it -> [pid, ...] (each other process once). null = unreadable.
export function windowsInFront(list, pid) {
  if (!Array.isArray(list)) return null;
  const front = new Set();
  list.forEach((window, index) => {
    if (window?.pid !== pid) return;
    for (const other of list.slice(0, index)) if (other?.pid !== pid && overlaps(window, other)) front.add(other.pid);
  });
  return [...front];
}

// ---- an AI (or something that can show one) inside a terminal -------------------------------------------------------
const AI_PROGRAMS = new Set(["claude", "codex", "cursor-agent", "hermes", "openclaw"]);
const MUX_PROGRAMS = new Set(["tmux", "screen", "ssh", "mosh", "mosh-client", "mosh-server"]);
const INTERPRETERS = new Set(["node", "python", "python3", "ruby", "bash", "zsh", "sh", "deno", "bun", "npx", "env"]);

const baseName = (word) => path.basename(String(word || "")).replace(/^-/, "").replace(/:$/, "").toLowerCase().replace(/\.(js|mjs|cjs|py|sh)$/, "");

// The program of a command line, and when it is an interpreter its first script argument.
export function programNames(command) {
  const words = String(command || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const names = [baseName(words[0])];
  if (INTERPRETERS.has(names[0])) {
    const script = words.slice(1).find((word) => !word.startsWith("-"));
    if (script) names.push(baseName(script));
  }
  return names;
}

// `ps` -> [{pid, ppid, command}] or null.
export function defaultProcessList() {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 32 * 1024 * 1024, timeout: 4000, encoding: "utf8" }, (error, stdout) => {
      if (error || typeof stdout !== "string") return resolve(null);
      const rows = [];
      for (const line of stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
      }
      resolve(rows.length ? rows : null);
    });
  });
}

// Looks under `appPid` for an AI, or for tmux/screen/ssh/mosh (they can show an AI that is not a child). The branch that holds
// `ownPids` (the helper's own process tree: the gate and its parents) is not looked at.
// -> { problem: "ai" | "multiplexer" | "unreadable", name? } or null when nothing was found.
export function findAiInside(rows, appPid, ownPids = []) {
  if (!Array.isArray(rows) || !Number.isInteger(appPid)) return { problem: "unreadable" };
  const own = new Set(ownPids);
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const seen = new Set([appPid]);
  const queue = [appPid];
  while (queue.length) {
    const parent = queue.shift();
    for (const row of children.get(parent) || []) {
      if (seen.has(row.pid) || own.has(row.pid)) continue; // the helper's own branch is skipped
      seen.add(row.pid);
      queue.push(row.pid);
      const names = programNames(row.command);
      const ai = names.find((name) => AI_PROGRAMS.has(name));
      if (ai) return { problem: "ai", name: ai };
      const mux = names.find((name) => MUX_PROGRAMS.has(name));
      if (mux) return { problem: "multiplexer", name: mux };
    }
  }
  return null;
}

// The pids from `pid` up to the top (the gate itself and everything that started it).
export function ancestorsOf(rows, pid) {
  const parent = new Map((rows || []).map((row) => [row.pid, row.ppid]));
  const chain = [];
  for (let current = pid; current > 1 && !chain.includes(current); current = parent.get(current)) {
    chain.push(current);
    if (!parent.has(current)) break;
  }
  return chain;
}

// The kind of a control in a plain word ("AXCheckBox" -> "checkbox"), for the questions to the person (both helpers).
const PLAIN_ROLES = { StaticText: "text", CheckBox: "checkbox", TextField: "text field", PopUpButton: "menu", MenuBarItem: "menu", RadioButton: "option" };
export function plainRole(role) {
  const bare = String(role ?? "").replace(/^AX/, "").slice(0, 40);
  return PLAIN_ROLES[bare] || bare.toLowerCase() || "control";
}
