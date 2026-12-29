// server/runtime/agents/openclaw-screen-gate.mjs
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";

// server/runtime/agents/app-judge.js
import { execFile } from "node:child_process";
import path from "node:path";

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
var STRICTNESS = { free: 0, ask: 1, never: 2 };
function stricterRule(a, b) {
  return (STRICTNESS[b] ?? 0) > (STRICTNESS[a] ?? 0) ? b : a;
}
function appRefusedMessage(name) {
  return `Agent OS won't let a helper control ${name}.`;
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

// server/runtime/agents/app-judge.js
function defaultPsComm(pid) {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "comm=", "-p", String(pid)], { windowsHide: true }, (error, stdout) => {
      resolve(error ? "" : String(stdout).trim());
    });
  });
}
function programRule(comm) {
  const text2 = String(comm ?? "");
  const bundles = [...text2.matchAll(/\/([^/]+)\.app(?=\/|$)/gi)].map((m) => m[1]);
  const own = path.basename(text2);
  let best = { rule: "free", name: bundles[0] || own };
  for (const name of [...bundles, own]) {
    const rule = fullAppRule(name);
    if (stricterRule(best.rule, rule) !== best.rule) best = { rule, name };
  }
  return best;
}
var stricterOf = (a, b) => stricterRule(a.rule, b.rule) === a.rule ? a : b;
function createAppJudge({ psComm = defaultPsComm, platform = process.platform, getWindows = () => [], remember = true } = {}) {
  const cache = /* @__PURE__ */ new Map();
  async function pidRule(pid) {
    const number = Number(pid);
    if (!Number.isInteger(number) || number <= 1) return { rule: "unknown", name: "" };
    let comm;
    if (remember) {
      if (!cache.has(number)) cache.set(number, Promise.resolve(psComm(number)).catch(() => ""));
      comm = await cache.get(number);
    } else {
      comm = await Promise.resolve(psComm(number)).catch(() => "");
    }
    return comm ? programRule(comm) : { rule: "unknown", name: "" };
  }
  async function classify({ pid = null, app = null } = {}) {
    const hasName = typeof app === "string" && app.trim() !== "";
    const hasPid = pid !== null && pid !== void 0 && pid !== "";
    const named = hasName ? { rule: fullAppRule(app), name: app.trim() } : null;
    if (named?.rule === "never") return named;
    if (hasPid && platform === "darwin") {
      const found = await pidRule(pid);
      if (found.rule === "unknown") return found;
      return named ? stricterOf(found, named) : found;
    }
    if (!hasName) return { rule: "unknown", name: "" };
    const key = app.trim().toLowerCase();
    const seen = (getWindows() || []).filter((entry) => String(entry.app).trim().toLowerCase() === key);
    if (platform === "darwin" && seen.length) {
      const found = await Promise.all(seen.map((entry) => pidRule(entry.pid)));
      if (found.some((one) => one.rule === "unknown")) return { rule: "unknown", name: named.name };
      return found.reduce(stricterOf, named);
    }
    return named;
  }
  return {
    classify,
    refused: async (target) => (await classify(target)).rule === "never",
    usable: async (target) => (await classify(target)).rule === "free"
  };
}

// server/runtime/agents/screen-guards.js
import { execFile as execFile2 } from "node:child_process";
import path2 from "node:path";
var WINDOW_LIST = `ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [];
JSON.stringify(list.filter((w) => w.kCGWindowLayer >= 0).map((w) => { const b = w.kCGWindowBounds;
  return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, x: b.X, y: b.Y, width: b.Width, height: b.Height, layer: w.kCGWindowLayer }; }))`;
function defaultWindowList() {
  return new Promise((resolve) => {
    execFile2("/usr/bin/osascript", ["-l", "JavaScript", "-e", WINDOW_LIST], { windowsHide: true, timeout: 3e3 }, (error, stdout) => {
      try {
        const list = error ? null : JSON.parse(String(stdout));
        resolve(Array.isArray(list) ? list : null);
      } catch {
        resolve(null);
      }
    });
  });
}
var overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
function windowsInFront(list, pid) {
  if (!Array.isArray(list)) return null;
  const front = /* @__PURE__ */ new Set();
  list.forEach((window, index) => {
    if (window?.pid !== pid || (window.layer ?? 0) !== 0) return;
    for (const other of list.slice(0, index)) if (other?.pid !== pid && overlaps(window, other)) front.add(other.pid);
  });
  return [...front];
}
var AI_PROGRAMS = /* @__PURE__ */ new Set(["claude", "codex", "cursor-agent", "hermes", "hermes_cli", "openclaw", "gemini", "aider", "opencode", "goose", "crush"]);
var MUX_PROGRAMS = /* @__PURE__ */ new Set(["tmux", "screen", "ssh", "mosh", "mosh-client", "mosh-server", "zellij", "container-shell"]);
var INTERPRETERS = /* @__PURE__ */ new Set(["node", "python", "python3", "ruby", "bash", "zsh", "sh", "deno", "bun", "npx", "env"]);
var VALUE_FLAGS = /* @__PURE__ */ new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-e", "--eval", "-p", "--print", "-c", "--max-old-space-size", "--stack-size", "--inspect-port", "-W", "-X"]);
var baseName = (word) => path2.basename(String(word || "")).replace(/^-/, "").replace(/:$/, "").toLowerCase().replace(/\.(js|mjs|cjs|py|sh)$/, "");
function programNames(command) {
  const words = String(command || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const names = [baseName(words[0])];
  if (INTERPRETERS.has(names[0])) {
    const m = words.indexOf("-m");
    if (m > 0 && words[m + 1]) names.push(baseName(words[m + 1].split(".")[0]));
    for (let i = 1; i < words.length; i += 1) {
      if (VALUE_FLAGS.has(words[i])) {
        i += 1;
        continue;
      }
      if (words[i].startsWith("-")) continue;
      names.push(baseName(words[i]));
      break;
    }
  }
  if (names[0] === "docker" && (words[1] === "exec" || words[1] === "run" && words.slice(2).some((w) => /^-\w*[it]/.test(w) && !w.startsWith("--"))) || names[0] === "kubectl" && words[1] === "exec") names.push("container-shell");
  return names;
}
function defaultProcessList() {
  return new Promise((resolve) => {
    execFile2("/bin/ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 32 * 1024 * 1024, timeout: 4e3, encoding: "utf8" }, (error, stdout) => {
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
function findAiInside(rows, appPid, ownPids = []) {
  if (!Array.isArray(rows) || !Number.isInteger(appPid)) return { problem: "unreadable" };
  const own = new Set(ownPids);
  const children = /* @__PURE__ */ new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const seen = /* @__PURE__ */ new Set([appPid]);
  const queue = [appPid];
  if (/iterm/i.test(String(rows.find((row) => row.pid === appPid)?.command ?? "").split(" ")[0].split("/").pop())) {
    for (const row of rows) if (/(^|\/)iTermServer(-[\d.]+)?(\s|$)/.test(String(row.command)) && !own.has(row.pid) && !seen.has(row.pid)) {
      seen.add(row.pid);
      queue.push(row.pid);
    }
  }
  while (queue.length) {
    const parent = queue.shift();
    for (const row of children.get(parent) || []) {
      if (seen.has(row.pid) || own.has(row.pid)) continue;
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
function ancestorsOf(rows, pid) {
  const parent = new Map((rows || []).map((row) => [row.pid, row.ppid]));
  const chain = [];
  for (let current = pid; current > 1 && !chain.includes(current); current = parent.get(current)) {
    chain.push(current);
    if (!parent.has(current)) break;
  }
  return chain;
}
var PLAIN_ROLES = { StaticText: "text", CheckBox: "checkbox", TextField: "text field", PopUpButton: "menu", MenuBarItem: "menu", RadioButton: "option" };
function plainRole(role) {
  const bare = String(role ?? "").replace(/^AX/, "").slice(0, 40);
  return PLAIN_ROLES[bare] || bare.toLowerCase() || "control";
}

// server/runtime/agents/openclaw-screen-gate.mjs
var ALLOWED_TOOLS = Object.freeze(["apps", "computer"]);
var ALLOWED_METHODS = Object.freeze(["initialize", "notifications/initialized", "notifications/cancelled", "ping", "tools/list", "tools/call"]);
var errorResult = (id, text2) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: text2 }], isError: true } });
var idKey = (id) => JSON.stringify(id);
var text = (value, max = 120) => String(value ?? "").replace(/[\r\n\t]+/g, " ").slice(0, max);
var MAX_WORDS = 1500;
function actionsInWords(actions, rows = /* @__PURE__ */ new Map()) {
  if (!Array.isArray(actions)) return "";
  const whole = (value) => text(value, MAX_WORDS + 1);
  const target = (value) => {
    if (typeof value.name === "string") return `"${whole(value.name)}"`;
    if (Number.isInteger(value.row)) return rows.get(value.row) || `control number ${value.row} (name unknown)`;
    if (Array.isArray(value.point)) return `the point ${whole(value.point.join(","))} of the window`;
    return "";
  };
  const words = actions.map((action) => {
    const entries = Object.entries(action && typeof action === "object" ? action : {});
    if (!entries.length) return "something";
    return entries.map(([kind, value]) => {
      if (Array.isArray(value)) return `${text(kind, 20)} ${kind === "menu" ? `"${whole(value.join(" > "))}"` : whole(value.join(","))}`;
      if (!value || typeof value !== "object") return `${text(kind, 20)} "${whole(value)}"`;
      const where = target(value);
      if (value.value !== void 0) return `${text(kind, 20)} ${where} ${kind === "set" ? "to " : ""}"${whole(value.value)}"`;
      return `${text(kind, 20)}${where ? ` ${where}` : ` ${whole(JSON.stringify(value))}`}`;
    }).join(" and ");
  });
  return words.join(", ");
}
function rowsOfView(content) {
  const body = (content || []).map((c) => typeof c?.text === "string" ? c.text : "").find((t) => t.startsWith("Current view "));
  if (!body) return null;
  const found = [];
  for (const line of body.split("\n")) {
    const match = /^\s*- (?:\[(\d+)\] )?(?:AX)?(\w+)(?:(?: =)? "([^"]*)"| \(([^)]*)\))?/.exec(line);
    if (match) found.push({ row: match[1] === void 0 ? null : Number(match[1]), role: match[2], name: text(match[3] ?? match[4] ?? "", 200).trim() });
  }
  const rows = /* @__PURE__ */ new Map();
  found.forEach((entry, index) => {
    if (entry.row === null) return;
    let { name } = entry;
    if (!name && (entry.role === "Row" || entry.role === "Cell")) {
      for (const below of found.slice(index + 1, index + 6)) {
        if (below.role === entry.role) break;
        if (below.name) {
          name = below.name;
          break;
        }
      }
    }
    const role = plainRole(entry.role);
    rows.set(entry.row, name ? `${role} "${name}"` : `${role} without a name (number ${entry.row})`);
  });
  return rows;
}
function createGate({
  toClient,
  toDriver,
  ask,
  notify = () => {
  },
  judge = createAppJudge({ remember: false }),
  listWindows = defaultWindowList,
  listProcesses = defaultProcessList,
  ownPid = process.pid,
  platform = process.platform,
  askSteps = true
}) {
  const pending = /* @__PURE__ */ new Map();
  const approved = /* @__PURE__ */ new Set();
  const terminalsTold = /* @__PURE__ */ new Set();
  let selected = null;
  let viewRows = /* @__PURE__ */ new Map();
  let question = null;
  let driverDead = false;
  let calls = Promise.resolve();
  const waiters = /* @__PURE__ */ new Map();
  const openIds = /* @__PURE__ */ new Set();
  const keyOf = (name) => String(name).toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");
  const asking = askSteps !== false;
  async function askPerson(name, group, why, quietNotes) {
    const key = keyOf(name);
    const changes = group === "settings" && Boolean(why);
    const text2 = changes ? `The helper wants to change something in ${name}: ${why}` : group === "settings" ? `The helper wants to open ${name} and look at it. Every change there needs its own Yes.` : group === "terminal" ? `The helper wants to use ${name}. Anything open in it can be controlled too, also Claude Code or Codex.` : `The helper wants to use the app ${name} on the screen.`;
    if (!asking) {
      quietNotes.push(changes || group !== "settings" ? text2 : `The helper wants to open ${name} and look at it.`);
      approved.add(key);
      return true;
    }
    const open = ask({ kind: "app", app: name, group: group === "settings" && !changes ? "other" : group || "other", text: text2 });
    question = open;
    try {
      const yes = await open.answer === true;
      if (yes) approved.add(key);
      return yes;
    } catch {
      return false;
    } finally {
      if (question === open) question = null;
    }
  }
  async function judgeTarget({ pid = null, name = null }, { acting, actions }) {
    const target = { pid, app: name };
    const quietNotes = [];
    const flush = () => quietNotes.splice(0).forEach((words) => notify({ withoutAsking: words }));
    const found = await judge.classify(target);
    const shown = found.name || name || "that app";
    if (found.rule === "never") return appRefusedMessage(shown);
    if (found.rule === "unknown") return "Agent OS can't tell which app that is. Call apps with select first.";
    if (found.rule === "ask") {
      const group = fullAppGroup(found.name || name || "");
      const key = keyOf(found.name || name || "");
      if (group === "settings" && actions) {
        const words = actionsInWords(actions, viewRows);
        if (asking && words.length > MAX_WORDS) return "That step is too long for the person to read. Send fewer actions.";
        if (!await askPerson(shown, "settings", words, quietNotes)) return `The person did not allow this step in ${shown}.`;
      } else if (!approved.has(key) && !await askPerson(shown, group, "", quietNotes)) {
        return `The person did not allow the helper to use ${shown}.`;
      }
    }
    if (acting && actions && platform === "darwin") {
      if (found.rule === "ask" && fullAppGroup(found.name || name || "") === "terminal") {
        const bad = await terminalProblem(pid, shown);
        if (bad) return bad;
      }
      const front = await frontProblem(pid);
      if (front) return front;
      flush();
      if (found.rule === "ask" && fullAppGroup(found.name || name || "") === "terminal" && !terminalsTold.has(keyOf(shown))) {
        terminalsTold.add(keyOf(shown));
        notify({ terminalUsed: shown });
      }
    }
    flush();
    return null;
  }
  async function frontProblem(pid) {
    if (!Number.isInteger(pid)) return "Agent OS can't tell which window gets the click (no process number). Call apps with select first.";
    const list = await listWindows().catch(() => null);
    const ahead = windowsInFront(list, pid);
    if (ahead === null) return "Another app's window may be in front (the windows could not be read). Move it or work without it.";
    for (const other of ahead) {
      const found = await judge.classify({ pid: other });
      const normal = list.some((window) => window?.pid === other && (window.layer ?? 0) === 0);
      if (found.rule === "unknown" && normal) return "Another app's window is in front, and Agent OS can't tell which app it is. Move it or work without it.";
      const blocking = found.rule === "never" || normal && found.rule === "ask" && !approved.has(keyOf(found.name));
      if (blocking) return `Another app's window is in front (${found.name || "unknown"}). Move it or work without it.`;
    }
    return null;
  }
  async function terminalProblem(pid, name) {
    if (!Number.isInteger(pid)) return `Agent OS can't check what runs in ${name}, so it won't let a helper type there. Use your command tool.`;
    const rows = await listProcesses().catch(() => null);
    const found = findAiInside(rows, pid, ancestorsOf(rows, ownPid));
    if (!found) return null;
    if (found.problem === "ai") return `Claude Code or another AI works in ${name}, so Agent OS won't let a helper type there. Use your command tool.`;
    return `Agent OS can't check what runs in ${name} (${found.problem === "multiplexer" ? found.name : "unreadable"}), so it won't let a helper type there. Use your command tool.`;
  }
  async function handleCall(message) {
    const { id } = message;
    const name = message.params?.name;
    const args = message.params?.arguments && typeof message.params.arguments === "object" ? message.params.arguments : {};
    if (!ALLOWED_TOOLS.includes(name)) return toClient(errorResult(id, `Agent OS only lets a helper use apps and computer here, not ${text(name, 40)}.`));
    if (driverDead) return toClient(errorResult(id, "The screen program has ended."));
    let refusal = null;
    if (name === "apps" && args.launch !== void 0 && args.select !== void 0) refusal = "Use launch or select, not both.";
    else if (name === "apps" && (args.launch !== void 0 || args.select !== void 0)) {
      if (args.launch !== void 0) {
        refusal = typeof args.launch === "string" && args.launch.trim() ? await judgeTarget({ name: args.launch }, { acting: false }) : "The app name is missing.";
      } else {
        refusal = Number.isInteger(args.select) ? await judgeTarget({ pid: args.select }, { acting: false }) : "The process number is missing.";
      }
    } else if (name === "computer") {
      if (args.actions !== void 0 && !Array.isArray(args.actions)) refusal = "actions must be a list.";
      else if (!selected) refusal = "No app is selected. Call apps with select first.";
      else refusal = await judgeTarget(selected, { acting: true, actions: Array.isArray(args.actions) && args.actions.length ? args.actions : null });
    }
    if (refusal) return toClient(errorResult(id, refusal));
    await new Promise((resolve) => {
      waiters.set(idKey(id), resolve);
      pending.set(idKey(id), { kind: name, args });
      toDriver(message);
    });
  }
  return {
    fromClient(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return toClient({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        return toClient({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      }
      const hasId = typeof message.id === "string" || typeof message.id === "number" && Number.isFinite(message.id);
      if (!ALLOWED_METHODS.includes(message.method)) {
        if (hasId) toClient({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      if (message.method === "tools/call") {
        if (!hasId) return toClient({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "A tool call needs an id" } });
        if (openIds.has(idKey(message.id))) return toClient(errorResult(message.id, "That call id is still open."));
        if (question) {
          question.cancel("other_step");
          return toClient(errorResult(message.id, "A question to the person was open, so this step was not done. Try again."));
        }
        openIds.add(idKey(message.id));
        calls = calls.then(() => handleCall(message)).catch(() => toClient(errorResult(message.id, "Agent OS could not check this step, so it was not done."))).finally(() => openIds.delete(idKey(message.id)));
        return;
      }
      if (hasId && (openIds.has(idKey(message.id)) || pending.has(idKey(message.id)))) {
        return toClient({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "That id is still open" } });
      }
      if (message.method === "tools/list" && hasId) pending.set(idKey(message.id), { kind: "list" });
      if (driverDead) {
        if (hasId) toClient(errorResult(message.id, "The screen program has ended."));
        return;
      }
      toDriver(message);
    },
    fromDriver(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message?.id === void 0 || message.id === null) return toClient(message);
      const entry = pending.get(idKey(message.id));
      pending.delete(idKey(message.id));
      const release = waiters.get(idKey(message.id));
      waiters.delete(idKey(message.id));
      if (entry?.kind === "list" && Array.isArray(message.result?.tools)) {
        message = { ...message, result: { ...message.result, tools: message.result.tools.filter((tool) => ALLOWED_TOOLS.includes(tool?.name)) } };
      } else if (entry?.kind === "apps" && message.result && message.result.isError !== true && !message.error) {
        const first = (message.result.content || []).find((c) => typeof c?.text === "string")?.text || "";
        const found = /^Selected (.+?) \(pid (\d+)\)/.exec(first);
        const { launch, select } = entry.args;
        if (found) selected = { pid: Number(found[2]), name: found[1] };
        else if (Number.isInteger(select)) selected = { pid: select, name: null };
        else if (typeof launch === "string") selected = null;
        viewRows = /* @__PURE__ */ new Map();
      } else if (entry?.kind === "computer" && message.result) {
        viewRows = rowsOfView(message.result.content) || viewRows;
      }
      toClient(message);
      release?.();
    },
    // The screen program ended: every call still waiting gets an error result.
    driverGone() {
      driverDead = true;
      for (const release of waiters.values()) release();
      waiters.clear();
      for (const [key, entry] of pending) if (entry.kind) toClient(errorResult(JSON.parse(key), "The screen program has ended."));
      pending.clear();
    },
    // Test helper: the open question, if any.
    get asking() {
      return Boolean(question);
    }
  };
}
function isMain() {
  try {
    return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
function askRunner(socketPath, token, question, { connect = (p) => net.createConnection(p) } = {}) {
  let socket = null;
  const answer = new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try {
        socket?.destroy();
      } catch {
      }
      resolve(value === true);
    };
    if (!socketPath || !token) return finish(false);
    try {
      socket = connect(socketPath);
    } catch {
      return finish(false);
    }
    let buffer = "";
    socket.setEncoding?.("utf8");
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
    socket.on("connect", () => socket.write(`${JSON.stringify({ token, id: `g${Math.random().toString(36).slice(2, 10)}`, ...question })}
`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, newline)).allow === true);
      } catch {
        finish(false);
      }
    });
  });
  return { answer, cancel: (by) => {
    try {
      socket?.write(`${JSON.stringify({ token, cancel: by })}
`);
    } catch {
    }
  } };
}
function main() {
  const driverPath = process.argv[2];
  const socketPath = process.env.AGENT_OS_GATE_SOCKET || "";
  const token = process.env.AGENT_OS_GATE_TOKEN || "";
  const write = (stream) => (object) => {
    try {
      stream.write(`${JSON.stringify(object)}
`);
    } catch {
    }
  };
  const env = {};
  for (const key of ["HOME", "PATH", "TMPDIR", "USER", "LANG"]) if (process.env[key]) env[key] = process.env[key];
  let driver = null;
  let ending = false;
  const end = (code) => {
    if (ending) return;
    ending = true;
    try {
      driver?.kill("SIGTERM");
    } catch {
    }
    const hard = setTimeout(() => {
      try {
        driver?.kill("SIGKILL");
      } catch {
      }
      process.exit(code);
    }, 2e3);
    if (!driver || driver.exitCode !== null) {
      clearTimeout(hard);
      process.stdout.write("", () => process.exit(code));
    } else driver.once("exit", () => {
      clearTimeout(hard);
      process.stdout.write("", () => process.exit(code));
    });
  };
  const gate = createGate({
    toClient: write(process.stdout),
    toDriver: (object) => {
      try {
        driver.stdin.write(`${JSON.stringify(object)}
`);
      } catch {
        gate.driverGone();
      }
    },
    ask: (question) => askRunner(socketPath, token, { ...question, pid: process.pid }),
    notify: (note) => {
      const open = askRunner(socketPath, token, { kind: "note", ...note });
      open.answer.catch(() => {
      });
    },
    // The person's switch, told by the plan through the gate's environment: only the exact "1" turns the questions off.
    askSteps: process.env.AGENT_OS_GATE_QUIET !== "1"
  });
  askRunner(socketPath, token, { kind: "hello", pid: process.pid }).answer.catch(() => {
  });
  try {
    driver = spawn(driverPath, ["mcp", "--foreground"], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  } catch {
    driver = null;
    gate.driverGone();
  }
  if (driver) {
    driver.on("error", () => gate.driverGone());
    driver.on("exit", () => {
      gate.driverGone();
      if (!ending) end(1);
    });
    driver.stdin.on("error", () => {
    });
    let out = "";
    driver.stdout.setEncoding("utf8");
    driver.stdout.on("data", (chunk) => {
      out += chunk;
      for (let n = out.indexOf("\n"); n >= 0; n = out.indexOf("\n")) {
        const line = out.slice(0, n);
        out = out.slice(n + 1);
        if (line.trim()) gate.fromDriver(line);
      }
    });
  } else setTimeout(() => end(1), 500);
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
    for (let n = input.indexOf("\n"); n >= 0; n = input.indexOf("\n")) {
      const line = input.slice(0, n);
      input = input.slice(n + 1);
      if (line.trim()) gate.fromClient(line);
    }
  });
  process.stdin.on("end", () => end(0));
  process.stdin.on("close", () => end(0));
  process.on("SIGTERM", () => end(0));
  process.on("SIGINT", () => end(0));
}
if (isMain()) main();
export {
  ALLOWED_METHODS,
  ALLOWED_TOOLS,
  actionsInWords,
  askRunner,
  createGate,
  rowsOfView
};
