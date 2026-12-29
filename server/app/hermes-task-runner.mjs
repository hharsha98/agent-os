// server/runtime/agents/hermes-task-runner.mjs
import { execFile as execFile5 } from "node:child_process";
import crypto2 from "node:crypto";
import { realpathSync as realpathSync2 } from "node:fs";
import { realpath } from "node:fs/promises";
import path4 from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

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
  const text = String(comm ?? "");
  const bundles = [...text.matchAll(/\/([^/]+)\.app(?=\/|$)/gi)].map((m) => m[1]);
  const own = path.basename(text);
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

// server/runtime/agents/hermes-gateway.js
import { execFile as execFile2 } from "node:child_process";
var LOCAL_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
var DEFAULT_ATTACH_TIMEOUT_MS = 20 * 1e3;
var DEFAULT_RPC_TIMEOUT_MS = 15 * 1e3;
function plainError(message, extra = {}) {
  const error = new Error(message);
  Object.assign(error, extra);
  return error;
}
function attachArgs({ start = false, timeoutSeconds } = {}) {
  const args = ["gateway", "attach", "--json"];
  if (start) args.push("--start");
  if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) args.push("--timeout", String(Math.ceil(timeoutSeconds)));
  return args;
}
function parseAttach(stdout) {
  const text = String(stdout ?? "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{"));
    for (const line of lines.reverse()) {
      try {
        data = JSON.parse(line);
        break;
      } catch {
        data = null;
      }
    }
  }
  if (!data || typeof data !== "object") throw plainError("Hermes did not say where its gateway is.");
  const url = String(data.url ?? data.ws_url ?? "");
  const raw = data.protocols ?? data.subprotocols;
  const protocols = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []).filter((p) => typeof p === "string" && p);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw plainError("Hermes gave a gateway address that cannot be read.");
  }
  if (parsed.protocol !== "ws:" || !LOCAL_HOSTS.has(parsed.hostname)) {
    throw plainError("Hermes gave a gateway address that is not on this computer, so Agent OS did not use it.");
  }
  if (!protocols.length) throw plainError("Hermes gave no way to sign in to its gateway.");
  return { url, protocols };
}
function saysGatewayAbsent(stdout, stderr) {
  const lines = [];
  for (const text of [stderr, stdout]) {
    for (const line of String(text ?? "").split(/\r?\n/)) {
      lines.push(line);
      if (line.trim().startsWith("{")) {
        try {
          const message = JSON.parse(line)?.message;
          if (typeof message === "string") lines.push(...message.split(/\r?\n/));
        } catch {
        }
      }
    }
  }
  return lines.some((line) => /^gateway absent(?::|\s|$)/.test(line.trim()));
}
function runAttach(hermesPath, args, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile2(hermesPath, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const endedByItself = typeof error.code === "number" && !error.killed && !error.signal;
        const noGateway = endedByItself && saysGatewayAbsent(stdout, stderr);
        reject(plainError("Hermes could not attach to its gateway.", { attachFailed: true, ...noGateway ? { noGateway: true } : {} }));
      } else resolve(String(stdout));
    });
  });
}
function openSocket(WebSocketImpl, url, protocols, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new WebSocketImpl(url, protocols);
    } catch {
      reject(plainError("Agent OS could not open the Hermes gateway connection."));
      return;
    }
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
      }
      reject(plainError("The Hermes gateway did not answer in time."));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(plainError("Agent OS could not open the Hermes gateway connection."));
    });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      reject(plainError("The Hermes gateway closed the connection."));
    });
  });
}
async function connectGateway({ hermesPath, env, start = false, timeoutMs = DEFAULT_ATTACH_TIMEOUT_MS, WebSocketImpl } = {}) {
  const Impl = WebSocketImpl || globalThis.WebSocket;
  if (typeof Impl !== "function") throw plainError("This needs Node 22 or newer.");
  const stdout = await runAttach(hermesPath, attachArgs({ start, timeoutSeconds: timeoutMs / 1e3 }), env, timeoutMs);
  const { url, protocols } = parseAttach(stdout);
  const socket = await openSocket(Impl, url, protocols, timeoutMs);
  let nextId = 1;
  const pending = /* @__PURE__ */ new Map();
  const listeners = /* @__PURE__ */ new Set();
  let closedFlag = false;
  let markClosed;
  const closed = new Promise((resolve) => {
    markClosed = resolve;
  });
  function failAll(message) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(plainError(message));
      pending.delete(id);
    }
  }
  socket.addEventListener("message", (message) => {
    let data = message.data;
    if (typeof data !== "string") data = Buffer.from(data).toString("utf8");
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (frame.id !== void 0 && frame.id !== null && pending.has(frame.id)) {
      const entry = pending.get(frame.id);
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.error) {
        entry.reject(
          plainError(String(frame.error.message || "The Hermes gateway refused the request."), {
            code: frame.error.code,
            data: frame.error.data
          })
        );
      } else {
        entry.resolve(frame.result);
      }
      return;
    }
    if (frame.method && frame.params && typeof frame.params === "object") {
      for (const fn of [...listeners]) {
        try {
          fn(frame.params);
        } catch {
        }
      }
    }
  });
  const onGone = () => {
    if (closedFlag) return;
    closedFlag = true;
    failAll("The Hermes gateway connection was lost.");
    markClosed();
  };
  socket.addEventListener("close", onGone);
  socket.addEventListener("error", onGone);
  return {
    rpc(method, params = {}, { timeoutMs: rpcTimeout = DEFAULT_RPC_TIMEOUT_MS } = {}) {
      return new Promise((resolve, reject) => {
        if (closedFlag) {
          reject(plainError("The Hermes gateway connection was lost."));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(plainError(`The Hermes gateway did not answer ${method} in time.`, { timedOut: true }));
        }, rpcTimeout);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        } catch {
          pending.delete(id);
          clearTimeout(timer);
          reject(plainError("The Hermes gateway connection was lost."));
        }
      });
    },
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    closed,
    close() {
      try {
        socket.close();
      } catch {
      }
      onGone();
    }
  };
}
function isStaleGeneration(error) {
  let text = "";
  try {
    text = JSON.stringify([error?.code, error?.data, error?.message]);
  } catch {
    text = String(error?.message || "");
  }
  return /stale_generation/i.test(text);
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function workState(resumed) {
  if (resumed?.running === true) return "running";
  if (resumed?.running !== false) return "unknown";
  return Array.isArray(resumed.pending) && resumed.pending.length > 0 ? "queued" : "idle";
}
var isUnsupported = (error) => error?.code === 4001 && error?.message === "unsupported_projection";
async function listProcesses(gateway, sessionId, { timeoutMs = 3e3 } = {}) {
  try {
    const answer = await gateway.rpc("process.list", { session_id: sessionId }, { timeoutMs });
    if (!Array.isArray(answer?.processes)) return { ok: false, running: [], why: "unknown answer" };
    const running = answer.processes.filter((entry) => entry && typeof entry === "object" && String(entry.status ?? "").toLowerCase() === "running").map((entry) => ({ command: typeof entry.command === "string" ? entry.command : "" }));
    return { ok: true, running };
  } catch (error) {
    const code = Number.isInteger(error?.code) ? `code ${error.code}` : null;
    return { ok: false, running: [], why: error?.timedOut ? "no answer in time" : code || "connection lost", ...isUnsupported(error) ? { unsupported: true } : {} };
  }
}
async function listProcessesSurely(gateway, sessionId, { timeoutMs = 3e3, tries = 3, pauseMs = 500 } = {}) {
  for (let left = tries; ; left -= 1) {
    const listed = await listProcesses(gateway, sessionId, { timeoutMs });
    if (listed.ok || left <= 1) return listed;
    await sleep(pauseMs);
  }
}
async function endProcessesDetailed(gateway, sessionId, { waitMs = 3e3 } = {}) {
  const deadline = Date.now() + waitMs;
  const quick = { timeoutMs: Math.max(1e3, waitMs) };
  try {
    await gateway.rpc("process.stop", { session_id: sessionId }, quick);
  } catch (error) {
    return { ended: false, unsupported: isUnsupported(error) };
  }
  for (; ; ) {
    const listed = await listProcesses(gateway, sessionId, quick);
    if (!listed.ok) return { ended: false, unsupported: listed.unsupported === true };
    if (!listed.running.length) return { ended: true, unsupported: false };
    if (Date.now() >= deadline) return { ended: false, unsupported: false };
    await sleep(200);
  }
}
async function interruptSession(gateway, sessionId, { waitMs = 4e3, processes = false, processWaitMs = 3e3 } = {}) {
  const result = await interruptTurn(gateway, sessionId, { waitMs });
  if (!processes || !result.ended) return result;
  const stopped = await endProcessesDetailed(gateway, sessionId, { waitMs: processWaitMs });
  return stopped.unsupported ? { ...result, ended: false, idle: true, programsUnsupported: true } : { ...result, ended: stopped.ended };
}
async function interruptTurn(gateway, sessionId, { waitMs }) {
  let sentFor = null;
  let stale = 0;
  const quick = { timeoutMs: Math.max(1e3, waitMs) };
  const deadline = Date.now() + waitMs;
  for (; ; ) {
    const resumed = await gateway.rpc("session.resume", { session_id: sessionId }, quick);
    const state = workState(resumed);
    if (state === "idle") return { interrupted: sentFor !== null, ended: true };
    const generation = resumed?.execution_generation;
    if (state !== "queued" && sentFor !== generation) {
      try {
        await gateway.rpc("session.interrupt", { session_id: sessionId, execution_generation: generation }, quick);
        sentFor = generation;
      } catch (error) {
        stale += 1;
        if (!isStaleGeneration(error) || stale >= 3) throw error;
        continue;
      }
    }
    if (Date.now() >= deadline) return { interrupted: sentFor !== null, ended: false };
    await sleep(200);
  }
}
async function interruptHermesSession({ hermesPath, env, sessionId, timeoutMs = 5e3, processes = false }) {
  let gateway = null;
  try {
    gateway = await connectGateway({ hermesPath, env, timeoutMs });
    const result = await interruptSession(gateway, sessionId, { waitMs: Math.max(1e3, timeoutMs - 1e3), processes });
    return { ended: result.ended, ...result.programsUnsupported === true ? { idle: true, programsUnsupported: true } : {} };
  } catch (error) {
    return { ended: false, error: String(error?.message || "Hermes could not be interrupted."), ...error?.noGateway === true ? { noGateway: true } : {} };
  } finally {
    gateway?.close();
  }
}

// server/runtime/agents/hermes-task-tools.js
var TOOL_GROUPS = {
  talk: ["todo"],
  web: ["web"],
  computer: ["computer_use"],
  full: ["web", "file", "terminal", "code_execution", "computer_use", "vision", "todo"]
};

// server/runtime/agents/secret-places.js
import { lstatSync, readdirSync, statSync, readlinkSync, realpathSync } from "node:fs";
import path2 from "node:path";
var PATH_TOOLS = /* @__PURE__ */ new Set(["read_file", "write_file", "patch", "search_files", "vision_analyze"]);
var TEXT_TOOLS = /* @__PURE__ */ new Set(["terminal", "execute_code", "process_manage"]);
var HOME_PLACES = [
  { rel: ".ssh", name: "~/.ssh", except: ["config", "known_hosts"] },
  { rel: ".aws", name: "~/.aws" },
  { rel: ".gnupg", name: "~/.gnupg" },
  { rel: ".kube", name: "~/.kube" },
  { rel: ".azure", name: "~/.azure" },
  { rel: ".docker/config.json", name: "~/.docker/config.json" },
  { rel: ".config/gh", name: "~/.config/gh" },
  { rel: ".config/gcloud", name: "~/.config/gcloud" },
  { rel: ".netrc", name: "~/.netrc" },
  // Home's own top level only: a project's .npmrc (in its own folder) is not a hit.
  { rel: ".npmrc", name: "~/.npmrc", anchored: true },
  { rel: ".git-credentials", name: "~/.git-credentials" },
  { rel: ".pypirc", name: "~/.pypirc" },
  { rel: ".config/op", name: "~/.config/op" },
  { rel: ".password-store", name: "~/.password-store" },
  { rel: ".zsh_history", name: "~/.zsh_history" },
  { rel: ".bash_history", name: "~/.bash_history" },
  { rel: ".python_history", name: "~/.python_history" },
  { rel: "library/keychains", name: "the keychains" },
  { rel: "library/cookies", name: "the browser cookies" },
  { rel: ".hermes/auth.json", name: "Hermes's sign-in file" },
  { rel: ".hermes/vault", name: "Hermes's vault" },
  { rel: ".claude/plugins/store", name: "the plug-in store" },
  { rel: ".claude.json", name: "Claude's settings with keys" },
  { rel: ".claude/.credentials.json", name: "Claude's sign-in file" },
  { rel: ".codex/auth.json", name: "Codex's sign-in file" },
  { rel: ".cursor/auth.json", name: "Cursor's sign-in file" },
  { rel: ".cursor/credentials.json", name: "Cursor's sign-in file" }
];
var NOT_SECRET_ENV = /^\.env\.(?:example|sample|template)$/i;
function secretFileName(base) {
  const name = base.toLowerCase();
  if (name === ".env" || name.startsWith(".env.") && !NOT_SECRET_ENV.test(name)) return ".env file";
  if (name.endsWith(".kdbx")) return "a password database";
  if (name === "logins.json" || name === "key4.db") return "browser logins";
  return "";
}
function browserProfileFile(abs, base) {
  const name = base.toLowerCase();
  if (name !== "login data" && name !== "cookies") return "";
  return /\/(library|\.config|\.mozilla|appdata)\//i.test(abs) ? "browser logins" : "";
}
function cleanHome(home) {
  return path2.resolve(String(home || "/")).replace(/\/+$/, "");
}
function resolvePlace(raw, { home, cwd }) {
  let text = String(raw ?? "").trim();
  if (!text || text.includes("\0")) return "";
  if (/^file:\/\//i.test(text)) text = decodeURIComponent(text.slice(7));
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return "";
  text = text.replace(/^(?:\$\{HOME\}|\$HOME)(?=\/|$)/, home).replace(/^~(?=\/|$)/, home);
  return path2.resolve(path2.isAbsolute(text) ? "/" : String(cwd || home), text);
}
function insideOrSame(abs, folder) {
  return abs === folder || abs.startsWith(`${folder}/`);
}
function spellings(place) {
  const out = /* @__PURE__ */ new Set([place]);
  if (/^\/private\/(?:var|tmp|etc)(?:\/|$)/.test(place)) out.add(place.slice("/private".length));
  else if (/^\/(?:var|tmp|etc)(?:\/|$)/.test(place)) out.add(`/private${place}`);
  return out;
}
var UNRESOLVED = "a place that could not be checked";
var MAX_LOOKS = 400;
var MAX_MS = 200;
var FREE_LOOKS = 40;
var MAX_TEXT_CHARS = 65536;
var OUT_OF_BUDGET = Symbol("out of budget");
var budget = null;
function look(kind, abs, fn) {
  if (!budget) return fn(abs);
  const key = `${kind}\0${abs}`;
  const seen = budget.cache.get(key);
  if (seen) {
    if (seen.error) throw seen.error;
    return seen.value;
  }
  if (budget.out || (budget.looks += 1) > MAX_LOOKS || budget.looks > FREE_LOOKS && performance.now() - budget.start > MAX_MS) {
    budget.out = true;
    throw OUT_OF_BUDGET;
  }
  try {
    const value = fn(abs);
    budget.cache.set(key, { value });
    return value;
  } catch (error) {
    budget.cache.set(key, { error });
    throw error;
  }
}
var spent = () => budget?.out === true;
function realNearest(abs, depth = 0) {
  if (depth > 40) return null;
  let current = abs;
  const rest = [];
  for (; ; ) {
    try {
      return path2.join(look("real", current, realpathSync), ...rest.reverse());
    } catch (error) {
      if (error === OUT_OF_BUDGET) return null;
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return null;
      try {
        if (look("lstat", current, lstatSync).isSymbolicLink()) {
          const target = path2.resolve(path2.dirname(current), look("link", current, readlinkSync));
          return realNearest(path2.join(target, ...rest.reverse()), depth + 1);
        }
      } catch {
      }
      const parent = path2.dirname(current);
      if (parent === current) return abs;
      rest.push(path2.basename(current));
      current = parent;
    }
  }
}
function placeSet(place) {
  if (!place) return [];
  const all = new Set(spellings(place));
  const real = realNearest(place);
  if (real) for (const form of spellings(real)) all.add(form);
  return [...all].sort((a, b) => b.length - a.length);
}
function placeOfAbs(abs, ctx) {
  const low = abs.toLowerCase();
  const home = ctx.homeLow;
  const inOwn = ctx.ownLow.some((folder) => insideOrSame(low, folder));
  if (!inOwn && ctx.agentOsLow.some((folder) => insideOrSame(low, folder))) return "Agent OS's data folder";
  for (const place of HOME_PLACES) {
    const folder = `${home}/${place.rel}`;
    if (!insideOrSame(low, folder)) continue;
    const rest = low.slice(folder.length + 1);
    if (place.except?.includes(rest)) continue;
    return place.name;
  }
  return secretFileName(path2.basename(abs)) || browserProfileFile(abs, path2.basename(abs));
}
function placeOfPath(raw, ctx, cwd = ctx.cwd) {
  const abs = resolvePlace(raw, { home: ctx.home, cwd });
  if (!abs) return "";
  const written = placeOfAbs(abs, ctx);
  if (written) return written;
  const real = realNearest(abs);
  if (real === null) return UNRESOLVED;
  return real === abs ? "" : placeOfAbs(real, ctx);
}
function pathStrings(args) {
  const found = [];
  const walk = (value, key, depth) => {
    if (depth > 3 || value == null) return;
    if (typeof value === "string") {
      if (/path|file|dir|folder|image|source|target|name/i.test(key) && value.length < 1e3 && !value.includes("\n")) found.push(value);
      return;
    }
    if (Array.isArray(value)) value.forEach((item) => walk(item, key, depth + 1));
    else if (typeof value === "object") Object.entries(value).forEach(([k, v]) => walk(v, k, depth + 1));
  };
  walk(args, "", 0);
  const patch = typeof args?.patch === "string" ? args.patch : typeof args?.diff === "string" ? args.diff : "";
  for (const line of patch.split("\n")) {
    const match = /^(?:\*\*\* (?:Update|Add|Delete) File:|\+\+\+|---)\s+(?:[ab]\/)?(\S.*)$/.exec(line);
    if (match && match[1] !== "/dev/null") found.push(match[1].trim());
  }
  return found;
}
function allStrings(value, depth = 0, out = []) {
  if (depth > 4 || value == null) return out;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => allStrings(item, depth + 1, out));
  else if (typeof value === "object") Object.values(value).forEach((item) => allStrings(item, depth + 1, out));
  return out;
}
var escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
var BOUNDARY = "(?![\\w.-])";
var TAIL = "(\\/[^\\s\"'`;|&)<>]*)?";
function plainText(text, ctx) {
  return text.replace(/["'`\\]/g, "").replace(/\$\{?HOME\}?/g, ctx.home).replace(/\$\{?USER\}?/g, path2.basename(ctx.home));
}
var AFTER = "(?:^|[\\s/=(,])";
function withoutOwn(text, ctx) {
  let out = text;
  for (const form of ctx.ownForms) {
    const regex = new RegExp(`(?<=^|[\\s"'\`=(,:;|&<>])${escapeRegex(form)}(?=\\/(?![^\\s"'\`;|&)<>]*\\.\\.)|[\\s"'\`;|&)<>,:]|$)`, "gi");
    out = out.replace(regex, "OWNDIR");
  }
  return out;
}
function placeInText(raw, ctx) {
  const text = plainText(raw, ctx);
  for (const place of HOME_PLACES) {
    const relPattern = place.rel.split("/").map(escapeRegex).join("/");
    const start = place.anchored ? `(?:^|[\\s"'\`=(,:])(?:~|${escapeRegex(ctx.home)})/` : AFTER;
    const regex = new RegExp(`${start}${relPattern}${BOUNDARY}${TAIL}`, "gi");
    for (const match of text.matchAll(regex)) {
      const rest = (match[1] || "").replace(/^\//, "").toLowerCase();
      if (place.except?.includes(rest)) continue;
      return place.name;
    }
  }
  if (new RegExp(`(?:~|${escapeRegex(ctx.home)})/\\.[^\\s/]*[*?\\[{][^\\s/]*/`).test(text)) return "a wildcard over hidden folders in your home";
  const rawData = withoutOwn(raw, ctx);
  const textData = withoutOwn(text, ctx);
  if (ctx.agentOs) {
    const forms = ctx.agentOsForms.map(escapeRegex);
    if (ctx.agentOs.startsWith(`${ctx.home}/`)) {
      const rel = escapeRegex(ctx.agentOs.slice(ctx.home.length + 1));
      forms.push(`(?:~|\\$HOME|\\$\\{HOME\\})/${rel}`);
    }
    const form = new RegExp(`(?:${forms.join("|")})${BOUNDARY}`, "i");
    if (form.test(rawData) || form.test(textData)) return "Agent OS's data folder";
  }
  const names = /* @__PURE__ */ new Set([".hermes-agent-os"]);
  const own = path2.basename(ctx.agentOs || "");
  if (own.startsWith(".")) names.add(own.toLowerCase());
  for (const name of names) {
    if (new RegExp(`${AFTER}${escapeRegex(name)}${BOUNDARY}`, "i").test(textData)) return "Agent OS's data folder";
  }
  if (/\bsecurity\s+(?:find-[a-z-]*password|dump-keychain|export)\b/i.test(text)) return "the keychain";
  for (const match of text.matchAll(/(?:^|[\s"'`=:/(,])(\.env(?:\.[\w.-]+)?)(?=$|[\s"'`;|&)/<>,])/gi)) {
    if (!NOT_SECRET_ENV.test(match[1])) return ".env file";
  }
  if (/\.kdbx(?![\w])/i.test(text)) return "a password database";
  if (/(?:^|[\s"'`/(,])(?:logins\.json|key4\.db)(?![\w])/i.test(text)) return "browser logins";
  if (/Login Data(?![\w])/.test(raw)) return "browser logins";
  if (/(?:\/(?:Default|Profile \d+|Network)\/(?:Network\/)?Cookies|(?:chrome|chromium|brave|edge|vivaldi|opera|arc)[^\n]*\/Cookies)(?![\w-])/i.test(text)) return "browser logins";
  if (/(?:^|\/)cookies\.sqlite(?![\w])/i.test(text)) return "browser logins";
  return "";
}
var WHOLE_HOME = "your whole home folder";
function homeOrAbove(token, ctx, cwd) {
  const cleaned = token.replace(/\/+\*?$/, "").replace(/\/\*$/, "") || (token.startsWith("/") ? "/" : token);
  const abs = resolvePlace(cleaned, { home: ctx.home, cwd });
  if (!abs) return false;
  return abs === "/" || abs === ctx.home || ctx.home.startsWith(`${abs}/`);
}
var RECURSIVE_FLAG = /^-[a-zA-Z]*[rRa][a-zA-Z]*$/;
function walksDown(verb, words, whole) {
  const flags = words.filter((w) => w.startsWith("-"));
  const clusters = flags.filter((w) => !w.startsWith("--"));
  switch (verb) {
    case "grep":
    case "egrep":
    case "fgrep":
      return clusters.some((w) => /^-[a-zA-Z]*[rR]/.test(w)) || flags.includes("--recursive") || flags.includes("--dereference-recursive");
    case "rg":
    case "ag":
    case "ack":
      return true;
    case "find":
      return flags.some((w) => w === "-exec" || w === "-execdir" || w === "-delete" || w === "-ok") || /\bxargs\b/.test(whole);
    case "tar": {
      const mode = (words.find((w) => !w.startsWith("--")) || "").replace(/^-/, "");
      return !/^[a-zA-Z]*[xt]/.test(mode);
    }
    case "zip":
      return clusters.some((w) => /^-[a-zA-Z]*r/.test(w));
    case "cp":
      return clusters.some((w) => RECURSIVE_FLAG.test(w)) || flags.includes("--recursive") || flags.includes("--archive");
    case "rsync":
    case "ditto":
      return true;
    case "ls":
      return /\bxargs\b/.test(whole);
    default:
      return false;
  }
}
function wholeHomeInText(raw, ctx) {
  const text = plainText(raw, ctx);
  let cwd = ctx.cwd;
  for (const segment of text.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length && (/^\w+=/.test(words[0]) || words[0] === "sudo" || words[0] === "time")) words.shift();
    if (!words.length) continue;
    const verb = path2.basename(words[0]);
    const rest = words.slice(1);
    if (verb === "cd") {
      const target = rest.find((w) => !w.startsWith("-"));
      cwd = target ? resolvePlace(target, { home: ctx.home, cwd }) || cwd : ctx.home;
      continue;
    }
    if (!walksDown(verb, rest, text)) continue;
    const args = rest.filter((w) => !w.startsWith("-"));
    const candidates = verb === "grep" || verb === "egrep" || verb === "fgrep" || verb === "rg" || verb === "ag" || verb === "ack" ? args.slice(1) : args;
    const paths = (verb === "rg" || verb === "grep" || verb === "egrep" || verb === "fgrep" || verb === "ag" || verb === "ack") && !candidates.length ? ["."] : candidates;
    if (paths.some((word) => homeOrAbove(word, ctx, cwd))) return WHOLE_HOME;
  }
  return "";
}
function isLink(abs) {
  try {
    return look("lstat", abs, lstatSync).isSymbolicLink();
  } catch {
    return false;
  }
}
var WORKDIR_KEYS = ["workdir", "cwd", "working_dir", "working_directory", "workdirectory"];
function isFile(abs) {
  try {
    return look("stat", abs, statSync).isFile();
  } catch {
    return false;
  }
}
function exists(abs) {
  try {
    look("lstat", abs, lstatSync);
    return true;
  } catch {
    return false;
  }
}
function relativePlace(word, ctx, base) {
  const abs = resolvePlace(word, { home: ctx.home, cwd: base });
  if (!abs) return "";
  const written = placeOfAbs(abs, ctx);
  if (written) {
    const nextToOwn = ctx.ownDir && written === "Agent OS's data folder" && path2.dirname(abs) === path2.dirname(ctx.ownDir) && !exists(abs);
    return nextToOwn ? "" : written;
  }
  const real = realNearest(abs);
  if (real === null) return UNRESOLVED;
  return real === abs ? "" : placeOfAbs(real, ctx);
}
function wildcardLinks(word, base, ctx) {
  const cut = word.lastIndexOf("/");
  const folderPart = cut < 0 ? "." : word.slice(0, cut) || "/";
  if (/[*?[]/.test(folderPart)) return "";
  const folder = resolvePlace(folderPart, { home: ctx.home, cwd: base });
  if (!folder) return "";
  let links;
  try {
    links = look("dir", folder, (abs) => readdirSync(abs, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name));
  } catch {
    return "";
  }
  for (const name of links.slice(0, 100)) {
    const hit = placeOfPath(path2.join(folder, name), ctx, base);
    if (hit) return hit;
  }
  return links.length > 100 ? UNRESOLVED : "";
}
function pathsInText(raw, ctx, startBase) {
  let base = startBase;
  let known = true;
  let looked = 0;
  let list = { base, known };
  let failed = null;
  const parens = [];
  const pushed = [];
  const parts = plainText(raw, ctx).split(/(&&|\|\||[;|\n()]|(?<![<>&])&(?![>&]))/);
  for (let at = 0; at < parts.length; at += 2) {
    if (spent()) return UNRESOLVED;
    const before = parts[at - 1] || "";
    const after = parts[at + 1] || "";
    if (before === "(") {
      parens.push({ base, known });
      list = { base, known };
    } else if (before === ")") {
      if (parens.length) ({ base, known } = parens.pop());
      failed = null;
    } else if (before === "&") {
      ({ base, known } = list);
      failed = null;
    } else if (before && before !== "&&" && failed) {
      ({ base, known } = failed);
      failed = null;
    }
    if (before === ";" || before === "\n" || before === "&") list = { base, known };
    const words = parts[at].split(/[\s<>&]+/).filter(Boolean);
    while (words.length && /^\w+=/.test(words[0])) words.shift();
    if (words[0] === "popd") {
      if (pushed.length) ({ base, known } = pushed.pop());
      continue;
    }
    if (words[0] === "cd" || words[0] === "pushd") {
      const old = { base, known };
      const target = words.slice(1).find((w) => !w.startsWith("-") || w === "-");
      let next;
      if (!target) next = { base: ctx.home, known: true };
      else if (target === "-" || /[$]/.test(target)) next = { base, known: false };
      else {
        const hit = placeOfPath(target, ctx, base);
        if (hit) return hit;
        next = { base: resolvePlace(target, { home: ctx.home, cwd: base }) || base, known: true };
      }
      if (before === "|" || after === "|") continue;
      if (words[0] === "pushd") pushed.push(old);
      ({ base, known } = next);
      if (known && !exists(base)) failed = failed || old;
      continue;
    }
    for (let word of words) {
      if (spent()) return UNRESOLVED;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word) || word.includes("$")) continue;
      if (/[*?]/.test(word) && !/^-/.test(word)) {
        const hit2 = wildcardLinks(word, base, ctx);
        if (hit2) return hit2;
        continue;
      }
      const absolute = word.startsWith("/") || word.startsWith("~");
      if (!absolute && !known && !isFile(path2.resolve(base, word))) continue;
      if (!word.includes("/")) {
        if (!word || word.startsWith("-") || (looked += 1) > 200 || !isLink(path2.resolve(base, word))) continue;
        const hit2 = placeOfPath(word, ctx, base);
        if (hit2) return hit2;
        continue;
      }
      if (word.startsWith("-")) {
        const eq = word.indexOf("=");
        if (eq < 0) continue;
        word = word.slice(eq + 1);
      }
      word = word.replace(/[,:]+$/, "");
      if (!word.includes("/") || (looked += 1) > 200) continue;
      const hit = word.startsWith("/") || word.startsWith("~") ? placeOfPath(word, ctx, base) : relativePlace(word, ctx, base);
      if (hit) return hit;
    }
  }
  return "";
}
function secretPlace(toolName, args, options = {}) {
  const own = !budget;
  if (own) budget = { looks: 0, start: performance.now(), out: false, cache: /* @__PURE__ */ new Map(), chars: 0 };
  try {
    const hit = secretPlaceInner(toolName, args, options);
    return hit || (budget.out ? UNRESOLVED : "");
  } finally {
    if (own) budget = null;
  }
}
function secretPlaceInner(toolName, args, { home, agentOsHome = "", cwd, ownDir = "" } = {}) {
  const name = String(toolName ?? "").replace(/^mcp__/, "");
  const homeClean = cleanHome(home);
  const agentOs = agentOsHome ? cleanHome(agentOsHome) : "";
  const own = ownDir ? path2.resolve(String(ownDir)) : "";
  const ownForms = placeSet(own);
  const agentOsForms = placeSet(agentOs);
  const ctx = {
    home: homeClean,
    homeLow: homeClean.toLowerCase(),
    agentOs,
    agentOsForms,
    agentOsLow: agentOsForms.map((form) => form.toLowerCase()),
    ownForms,
    ownLow: ownForms.map((form) => form.toLowerCase()),
    ownDir: own,
    cwd: cwd || homeClean
  };
  if (name === "tool_call") {
    const calls = [args, ...Array.isArray(args?.calls) ? args.calls : []];
    for (const call of calls) {
      const inner = call?.arguments ?? call?.args ?? call?.parameters ?? {};
      if (typeof call?.name !== "string") continue;
      const hit = secretPlaceInner(call.name, typeof inner === "string" ? safeJson(inner) : inner, { home, agentOsHome, cwd, ownDir });
      if (hit) return hit;
    }
    return "";
  }
  if (PATH_TOOLS.has(name)) {
    for (const raw of pathStrings(args)) {
      const hit = placeOfPath(raw, ctx);
      if (hit) return hit;
    }
    if (name === "search_files") {
      const start = ["path", "directory", "dir", "root", "folder"].map((key) => args?.[key]).find((value) => typeof value === "string" && value.trim());
      if (start === void 0 ? homeOrAbove(".", ctx, ctx.cwd) : homeOrAbove(start.trim(), ctx, ctx.cwd)) return WHOLE_HOME;
    }
    return "";
  }
  if (TEXT_TOOLS.has(name)) {
    if (allStrings(args).reduce((sum, text) => sum + text.length, 0) > MAX_TEXT_CHARS) return UNRESOLVED;
    for (const text of allStrings(args)) {
      const hit = placeInText(text, ctx);
      if (hit) return hit;
    }
    const dirs = WORKDIR_KEYS.map((key) => args?.[key]).filter((value) => typeof value === "string" && value.trim());
    for (const dir of dirs) {
      const hit = placeOfPath(dir.trim(), ctx);
      if (hit) return hit;
    }
    const base = dirs.length ? resolvePlace(dirs[0].trim(), ctx) || ctx.cwd : ctx.ownDir || ctx.cwd;
    for (const text of allStrings(args)) {
      const hit = pathsInText(text, ctx, base);
      if (hit) return hit;
    }
    for (const text of allStrings(args)) {
      const hit = wholeHomeInText(text, ctx);
      if (hit) return hit;
    }
  }
  return "";
}
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

// server/runtime/agents/step-questions.js
import crypto from "node:crypto";

// server/runtime/agents/visible-marks.js
var HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Zs}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;
function markHidden(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(HIDDEN, (char) => char === "\n" || char === "	" || char === " " ? char : `\u27E8U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}\u27E9`);
}

// server/runtime/agents/openclaw-ask-line.js
var ASK_EVENT_NAME = "AGENT_OS_EVENT";
var ASK_EVENT_PREFIX = `${ASK_EVENT_NAME} `;
var QUIET_PREFIX = "Did this without asking (your setting): ";
var QUIET_MORE_LINE = "More steps like this are not listed.";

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

// server/runtime/agents/screen-guards.js
import { execFile as execFile3 } from "node:child_process";
import path3 from "node:path";
var AI_PROGRAMS = /* @__PURE__ */ new Set(["claude", "codex", "cursor-agent", "hermes", "hermes_cli", "openclaw", "gemini", "aider", "opencode", "goose", "crush"]);
var MUX_PROGRAMS = /* @__PURE__ */ new Set(["tmux", "screen", "ssh", "mosh", "mosh-client", "mosh-server", "zellij", "container-shell"]);
var INTERPRETERS = /* @__PURE__ */ new Set(["node", "python", "python3", "ruby", "bash", "zsh", "sh", "deno", "bun", "npx", "env"]);
var VALUE_FLAGS = /* @__PURE__ */ new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-e", "--eval", "-p", "--print", "-c", "--max-old-space-size", "--stack-size", "--inspect-port", "-W", "-X"]);
var baseName = (word) => path3.basename(String(word || "")).replace(/^-/, "").replace(/:$/, "").toLowerCase().replace(/\.(js|mjs|cjs|py|sh)$/, "");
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
    execFile3("/bin/ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 32 * 1024 * 1024, timeout: 4e3, encoding: "utf8" }, (error, stdout) => {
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

// server/runtime/agents/process-watch.js
import { execFile as execFile4 } from "node:child_process";
var PS_ENV = { ...process.env, LC_ALL: "C" };
var LINE = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)\s+)?(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
var normal = (text) => String(text).replace(/\s+/g, " ").trim();
var keyOf = (row) => `${row.pid}|${row.start}`;
function listProcesses2(run = execFile4) {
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
var SHELLS = /* @__PURE__ */ new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "tcsh", "csh"]);
function isShell(command) {
  const first = String(command || "").trim().split(/\s+/)[0] || "";
  return SHELLS.has(first.split("/").pop().replace(/^-/, ""));
}
var END_WAIT_MS = 3e3;
var sleep2 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function readStartTime(pid, run = execFile4) {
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
  const wait = deps.sleep || sleep2;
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
var WORKER_COMMAND = /\s-m agent\.managed_worker(\s|$)/;
var ancestorPids = (rows, pid) => {
  const parent = new Map(rows.map((row) => [row.pid, row.ppid]));
  const chain = /* @__PURE__ */ new Set([pid]);
  for (let current = parent.get(pid); current > 1 && !chain.has(current); current = parent.get(current)) chain.add(current);
  return chain;
};
function createWorkerWatch({ hermesHome = null, ownPid = process.pid } = {}) {
  let baselined = false;
  let baseKeys = null;
  let goodLooks = 0;
  const seen = /* @__PURE__ */ new Map();
  const remembered = /* @__PURE__ */ new Map();
  const home = hermesHome ? String(hermesHome).replace(/\/+$/, "") : "";
  const isDriver = (row) => {
    const exe = String(row.command).split(" ")[0];
    return exe.includes("/.hermes/tools/cua-driver-") || home !== "" && exe.startsWith(`${home}/tools/cua-driver-`);
  };
  const withoutDrivers = (rows) => {
    const out = /* @__PURE__ */ new Set();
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
      if (seen.size !== 1) return;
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

// server/runtime/agents/hermes-task-runner.mjs
var CLARIFY_ANSWER = "Nobody can answer here. Do what you can without it, and say in your answer what was missing.";
var OPEN_APP_SETTLE_MS = 1200;
var STOP_WAIT_MS = 4e3;
var MODEL_CHECK_MS = 2e4;
var PROGRAMS_WAIT_LOOKS = 10;
var PROGRAMS_MAX = 20;
var META_TOOLS = ["tool_search", "tool_describe", "tool_call"];
var SWITCHED_ON = {
  talk: ["todo", "todo_list", ...META_TOOLS],
  // Hermes renamed its checklist to todo_list
  web: ["web_search", "web_extract"],
  computer: ["computer_use"],
  // Everything a full task may use together: the web, files, commands, code, the screen. No browser group (its vault
  // holds logins), no memory, cron, messaging, delegation or MCP groups.
  full: [
    "web_search",
    "web_extract",
    "read_file",
    "write_file",
    "patch",
    "search_files",
    "terminal",
    "process_manage",
    "execute_code",
    "computer_use",
    "vision_analyze",
    "todo",
    "todo_list",
    ...META_TOOLS
  ]
};
var TOOLS_BY_ACCESS = SWITCHED_ON;
var usesScreen = (access) => access === "computer" || access === "full";
function allowedToolNames(access) {
  return TOOLS_BY_ACCESS[access] ? [...TOOLS_BY_ACCESS[access]] : [];
}
function toolIsAllowed(access, rawName) {
  const name = String(rawName ?? "").replace(/^mcp__/, "");
  return allowedToolNames(access).includes(name);
}
function wrappedToolNotAllowed(access, args) {
  const calls = Array.isArray(args?.calls) ? args.calls : [];
  const names = [args?.name, ...calls.map((call) => call?.name)].filter((name) => name !== void 0 && name !== null);
  return String(names.find((name) => !toolIsAllowed(access, name)) ?? "");
}
function checkSwitchedOn(access, info) {
  if (!SWITCHED_ON[access]) return { problem: "unknown access" };
  const tools = info?.tools;
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return { problem: "unreadable" };
  const names = [];
  const groups = Object.keys(tools).filter((group) => /^mcp([-_]|$)/i.test(group) && tools[group]?.length !== 0);
  for (const list2 of Object.values(tools)) {
    if (!Array.isArray(list2) || !list2.every((n) => typeof n === "string")) return { problem: "unreadable" };
    for (const n of list2) names.push(n.replace(/^mcp__/, ""));
  }
  const unique = [...new Set(names)].sort();
  if ((access === "web" || access === "computer" || access === "full") && !unique.length) return { problem: "empty", names: unique };
  const list = Array.isArray(info?.mcp_servers) ? info.mcp_servers : info?.mcp_servers == null ? [] : null;
  if (list === null) return { problem: "unreadable", names: unique };
  const plain = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^mcp_/, "");
  const sameName = list.map((s) => typeof s === "string" ? s : s?.name).filter((name) => TOOL_GROUPS[access].includes(plain(name)));
  const extra = [...unique.filter((n) => !allowedToolNames(access).includes(n)), ...groups, ...sameName.map((name) => `mcp server ${name}, which has the same name as this tool group: rename it in Hermes`)];
  if (extra.length) return { problem: "extra", names: unique, extra };
  if (usesScreen(access) && (info?.yolo === true || info?.approval_mode === "off")) return { problem: "yolo", names: unique };
  return { names: unique };
}
function appKey(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\.app$/, "");
}
function appName(app) {
  return typeof app === "string" ? app : String(app?.name ?? "");
}
function appMatches(app, wanted) {
  const key = appKey(wanted);
  if (!key) return false;
  const base = typeof app?.path === "string" ? path4.basename(app.path) : "";
  return appKey(appName(app)) === key || base && appKey(base) === key;
}
function appNameApproved(apps, name) {
  return (Array.isArray(apps) ? apps : []).some((app) => appMatches(app, name));
}
var CAPTURE_LINE = /^capture mode=\w+ \d+x\d+ app=(.+?)(?: window=['"].*)?$/;
var FIRST_TEXT = /^\{"_multimodal":\s*true,\s*"content":\s*\[\s*\{"type":\s*"text",\s*"text":\s*("(?:[^"\\]|\\.)*)("?)/;
function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
function firstText(raw) {
  const match = FIRST_TEXT.exec(raw);
  if (!match) return null;
  const literal = match[2] ? match[1] : match[1].replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
  try {
    return JSON.parse(`${literal}"`);
  } catch {
    return null;
  }
}
function readHead(text) {
  const facts = { objects: [], captured: "" };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const object = line.startsWith("{") ? parseObject(line) : null;
    if (object) {
      facts.objects.push(object);
      continue;
    }
    facts.captured = CAPTURE_LINE.exec(line)?.[1].trim() ?? "";
    break;
  }
  return facts;
}
function multimodalText(object) {
  const first = object._multimodal === true && Array.isArray(object.content) ? object.content[0] : null;
  return first?.type === "text" && typeof first.text === "string" ? first.text : null;
}
function readFacts(result) {
  const none = { objects: [], captured: "" };
  let object = result && typeof result === "object" && !Array.isArray(result) ? result : null;
  if (!object) {
    if (typeof result !== "string") return none;
    object = parseObject(result.trim());
    if (!object) return readHead(result);
  }
  const wrapper = typeof object.output === "string" && Object.keys(object).every((key) => key === "output" || key === "truncated");
  if (wrapper) {
    const inner = parseObject(object.output);
    if (!inner) return readHead(firstText(object.output) ?? object.output);
    object = inner;
  }
  const text = multimodalText(object);
  return text === null ? { objects: [object], captured: "" } : readHead(text);
}
function namedWindow(source) {
  if (!source || typeof source !== "object" || typeof source.app !== "string" || !source.app) return null;
  const pid = Number(source.pid);
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, windowId: source.window_id ?? source.windowId ?? null, app: source.app };
}
function readTargets(result) {
  const { objects, captured } = readFacts(result);
  return [
    ...objects.map((object) => namedWindow(object.target)),
    ...objects.map(namedWindow),
    captured ? { pid: null, windowId: null, app: captured } : null
  ].filter(Boolean);
}
function readTarget(result) {
  return readTargets(result)[0] ?? null;
}
function readFocused(result) {
  const answer = readFacts(result).objects[0];
  if (!answer || answer.ok === false || answer.action !== "focus_app" || typeof answer.message !== "string") return null;
  const found = /^Targeted ([^]+) \(pid (\d+), window (\d+)\) without raising window\.$/.exec(answer.message);
  return found && Number(found[2]) > 1 ? { pid: Number(found[2]), windowId: Number(found[3]), app: found[1] } : null;
}
function readWindows(result) {
  const list = readFacts(result).objects.find((object) => Array.isArray(object.windows))?.windows ?? [];
  return list.map((entry) => ({ pid: Number(entry?.pid), app: entry?.app })).filter((entry) => typeof entry.app === "string" && entry.app && Number.isInteger(entry.pid) && entry.pid > 1);
}
function readElements(result) {
  const named = /* @__PURE__ */ new Map();
  const add = (index, role, label) => {
    const name = String(label ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (Number.isInteger(index)) named.set(index, name ? `${plainRole(role)} "${name}"` : `${plainRole(role)} without a name`);
  };
  const visit = (value, depth) => {
    if (depth > 5 || value === null || value === void 0) return;
    if (typeof value === "string") {
      const object = parseObject(value.trim());
      if (object) return visit(object, depth + 1);
      const cutText = firstText(value);
      if (cutText !== null) {
        const lines = cutText.split("\n");
        if (!FIRST_TEXT.exec(value)?.[2]) lines.pop();
        value = lines.join("\n");
      }
      for (const found of value.matchAll(/^\s*#(\d+) (AX\w+) (?:\(disabled\) )?(?:'([^'\n]*)'|"([^"\n]*)")/gm)) add(Number(found[1]), found[2], found[3] ?? found[4]);
      return;
    }
    if (typeof value !== "object") return;
    if (Array.isArray(value.elements)) for (const one of value.elements) add(Number(one?.index), one?.role, one?.label);
    for (const inner of Array.isArray(value) ? value : Object.values(value)) if (inner !== value.elements) visit(inner, depth + 1);
  };
  visit(result, 0);
  return named;
}
var LOOKING_STEPS = /* @__PURE__ */ new Set(["wait", "capture", "shot", "screenshot", "find", "emit", "list_apps", "list_windows", "focus", "focus_app"]);
function readSteps(result) {
  const report = readFacts(result).objects.find((object) => Number.isInteger(object.completed));
  if (!report) return null;
  const names = Array.isArray(report.earlier_steps) ? report.earlier_steps.map((step) => String(step?.action ?? "")) : [];
  if (typeof report.last_step === "string" && report.last_step) names.push(report.last_step);
  if (!names.length) return report.completed;
  return names.filter((name) => !LOOKING_STEPS.has(name)).length;
}
function createAppChecker({ apps, psComm = defaultPsComm, real = realpath, platform = process.platform, getWindows = () => [] } = {}) {
  const cache = /* @__PURE__ */ new Map();
  const list = Array.isArray(apps) ? apps : [];
  const rootsOf = async (app) => {
    const raw = typeof app?.path === "string" ? app.path.replace(/\/+$/, "") : "";
    if (!raw) return [];
    const roots = [raw];
    try {
      const resolved = String(await real(raw)).replace(/\/+$/, "");
      if (resolved && !roots.includes(resolved)) roots.push(resolved);
    } catch {
    }
    return roots;
  };
  async function pidInsideApproved(pid) {
    const number = Number(pid);
    if (!Number.isInteger(number) || number <= 1) return false;
    if (!cache.has(number)) cache.set(number, Promise.resolve(psComm(number)).catch(() => ""));
    const comm = await cache.get(number);
    if (!comm) return false;
    for (const candidate of list) {
      for (const root of await rootsOf(candidate)) {
        if (comm.startsWith(`${root}/`)) return true;
      }
    }
    return false;
  }
  return async function appAllowed({ pid = null, app = null } = {}) {
    const hasName = typeof app === "string" && app.trim() !== "";
    const hasPid = pid !== null && pid !== void 0 && pid !== "";
    if (!hasName && !hasPid) return false;
    if (hasPid && platform === "darwin") return pidInsideApproved(pid);
    if (!hasName) return false;
    const key = app.trim().toLowerCase();
    const seen = (getWindows() || []).filter((entry) => String(entry.app).trim().toLowerCase() === key);
    if (platform === "darwin" && seen.length) {
      const passes = await Promise.all(seen.map((entry) => pidInsideApproved(entry.pid)));
      if (!passes.every(Boolean)) return false;
      return true;
    }
    return list.some((candidate) => appMatches(candidate, app));
  };
}
function createOpenChecker({ psComm = defaultPsComm, platform = process.platform, getWindows = () => [] } = {}) {
  return createAppJudge({ psComm, platform, getWindows });
}
var WINDOW_PLACES = `ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [];
JSON.stringify(list.filter((w) => w.kCGWindowLayer === 0).map((w) => { const b = w.kCGWindowBounds;
  return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, x: b.X, y: b.Y, width: b.Width, height: b.Height }; }))`;
function defaultWindowPlaces() {
  return new Promise((resolve) => {
    execFile5("/usr/bin/osascript", ["-l", "JavaScript", "-e", WINDOW_PLACES], { windowsHide: true, timeout: 3e3 }, (error, stdout) => {
      try {
        const list = error ? null : JSON.parse(String(stdout));
        resolve(Array.isArray(list) ? list : null);
      } catch {
        resolve(null);
      }
    });
  });
}
function windowsStayed(before, now, windowId = null) {
  if (!Array.isArray(before) || !Array.isArray(now)) return false;
  const same = (old) => {
    const cur = now.find((entry) => entry.id === old.id);
    return cur ? cur.x === old.x && cur.y === old.y && cur.width >= old.width && cur.height >= old.height : null;
  };
  if (windowId !== null && windowId !== void 0) {
    const old = before.find((entry) => String(entry.id) === String(windowId));
    return old ? same(old) === true : false;
  }
  const results = before.map(same);
  return results.includes(true) && !results.includes(false);
}
var INPUT_COMMAND = /^computer_use: (?:click named control\b|click\b|double_click\b|right_click\b|middle_click\b|drag\b|scroll\b|type\b|key\b|set_value\b|move\b|run_steps\b)/;
var POINTER_COMMAND = /^computer_use: (?:click\b|double_click\b|right_click\b|middle_click\b|drag\b|scroll\b|move\b|run_steps\b)/;
function stepsOf(args) {
  return Array.isArray(args?.steps) ? args.steps.filter((step) => step && typeof step === "object") : [];
}
var DANGEROUS_STEP_WHY = "Hermes asked before a dangerous step, and Agent OS says No to those";
var STEP_VERBS = { click: "click", double_click: "double_click", right_click: "right_click", middle_click: "middle_click", drag: "drag", scroll: "scroll", type: "type", key: "key", set_value: "set_value", move: "move" };
var pointOf = (value) => Array.isArray(value) && value.length === 2 && value.every((n) => Number.isFinite(n)) ? `(${value[0]}, ${value[1]})` : null;
function oneStepText(step, elements) {
  if (!step || typeof step !== "object") return null;
  const action = String(step.action ?? "");
  const shown = (value) => `"${markHidden(String(value))}"`;
  const element = (number) => {
    const n = Number(number);
    return Number.isInteger(n) && n > 0 ? `element #${n} (${elements?.get(n) || "name unknown"})` : null;
  };
  const place = (elementKey, pointKey) => {
    if (step[elementKey] !== void 0 && step[elementKey] !== null) return element(step[elementKey]);
    if (step[pointKey] !== void 0 && step[pointKey] !== null) return pointOf(step[pointKey]);
    return null;
  };
  const extras = [step.button ? `button ${shown(step.button)}` : "", Array.isArray(step.modifiers) && step.modifiers.length ? `with ${shown(step.modifiers.join("+"))}` : ""].filter(Boolean).join(" ");
  switch (action) {
    case "click":
    case "double_click":
    case "right_click":
    case "middle_click":
    case "move": {
      const where = place("element", "coordinate") || (typeof step.bound_label === "string" && step.bound_label ? `the control ${shown(step.bound_label)}` : null);
      return where ? `${action} ${where}${extras ? ` ${extras}` : ""}` : null;
    }
    case "drag": {
      const from = place("from_element", "from_coordinate");
      const to = place("to_element", "to_coordinate");
      return from && to ? `drag ${from} to ${to}` : null;
    }
    case "scroll": {
      const where = place("element", "coordinate");
      return typeof step.direction === "string" && step.direction ? `scroll ${shown(step.direction)}${step.amount !== void 0 ? ` x${markHidden(String(step.amount))}` : ""}${where ? ` at ${where}` : ""}` : null;
    }
    case "type":
      return typeof step.text === "string" && step.text ? `type ${shown(step.text)}` : null;
    case "set_value": {
      const where = place("element", "coordinate");
      return where && step.value !== void 0 && step.value !== null ? `set_value of ${where} to ${shown(step.value)}` : null;
    }
    case "key":
      return typeof step.keys === "string" && step.keys ? `key ${shown(step.keys)}` : Array.isArray(step.keys) && step.keys.length ? `key ${shown(step.keys.join("+"))}` : null;
    default:
      return null;
  }
}
function settingsStepText(args, command, elements) {
  if (!args || typeof args !== "object") return null;
  const action = String(args.action ?? "");
  const verb = /^computer_use: (\w+)/.exec(String(command ?? ""))?.[1];
  if (!verb || verb !== action) return null;
  if (action === "run_steps") {
    if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > 16) return null;
    const lines = args.steps.map((step, index) => {
      const one = oneStepText(step, elements);
      return one === null ? null : `step ${index + 1}: ${one}`;
    });
    return lines.includes(null) ? null : lines.join("; ");
  }
  return STEP_VERBS[action] ? oneStepText(args, elements) : null;
}
async function decideApproval(input = {}) {
  const { access, stopping = false, command = "" } = input;
  if (access === "full") {
    if (stopping) return { allow: false, why: "the task is being stopped" };
    if (!String(command ?? "").startsWith("computer_use:")) return { allow: false, why: DANGEROUS_STEP_WHY, dangerous: true };
    return decideScreenStep(input);
  }
  if (access !== "computer") return { allow: false, why: "this task has no computer access" };
  return decideScreenStep(input);
}
async function decideScreenStep({
  stopping = false,
  command = "",
  openCount = 1,
  openArgs = {},
  target = null,
  focusedApp = null,
  appAllowed = async () => false,
  stayed = async () => true
} = {}) {
  const text = String(command ?? "");
  if (stopping) return { allow: false, why: "the task is being stopped" };
  if (!text.startsWith("computer_use:")) return { allow: false, why: "not a computer action" };
  if (openCount !== 1) return { allow: false, why: "no single computer action is open" };
  if (/^computer_use:\s+focus\b/.test(text)) {
    const match = /^computer_use: focus (['"])(.+?)\1(?:\s|$)/.exec(text);
    if (!match) return { allow: false, why: "the app to bring to the front is unknown" };
    if (!await appAllowed({ app: match[2] })) return { allow: false, why: "not one of the approved apps" };
    return { allow: true, why: "an approved app", focused: match[2] };
  }
  const bring = /^computer_use: bring_to_front\b/.test(text);
  if (!bring && !INPUT_COMMAND.test(text)) return { allow: false, why: "an action Agent OS does not know" };
  if (bring && focusedApp && await appAllowed({ app: focusedApp })) return { allow: true, why: "the app that was just brought forward" };
  if (!target || !await appAllowed({ pid: target.pid, app: target.app })) {
    return { allow: false, why: "the window is not one of the approved apps" };
  }
  const named = [openArgs, ...stepsOf(openArgs)];
  for (const source of named) {
    if (source.app !== void 0 && source.app !== null && source.app !== "") {
      if (typeof source.app !== "string" || !await appAllowed({ app: source.app })) return { allow: false, why: "not one of the approved apps" };
    }
    if (source.pid !== void 0 && source.pid !== null && source.pid !== "") {
      if (!await appAllowed({ pid: source.pid })) return { allow: false, why: "not one of the approved apps" };
    }
    if (source.window_id !== void 0 && source.window_id !== null && source.window_id !== "") {
      if (target.windowId == null || String(source.window_id) !== String(target.windowId)) {
        return { allow: false, why: "a different window than the one that was looked at" };
      }
    }
  }
  if (POINTER_COMMAND.test(text) && !await stayed()) return { allow: false, why: "the window moved after the helper looked at it" };
  return { allow: true, why: "an approved computer action" };
}
var TERMINAL_NAMES = "Terminal|iTerm2?|Warp|Ghostty|kitty|Alacritty|WezTerm|Hyper|Tabby|Rio|Termius";
function terminalOpenedBy(commandText) {
  const text = String(commandText ?? "");
  const named = new RegExp(`\\bopen\\b[^\\n|;&]*?-\\w*a\\w*\\s+["']?(${TERMINAL_NAMES})\\b`, "i").exec(text) || new RegExp(`tell\\s+application\\s+\\\\?["'](${TERMINAL_NAMES})\\\\?["']`, "i").exec(text);
  if (named) return named[1];
  if (/\bopen\b[^\n|;&]*\.(command|tool)\b/i.test(text) || /\bdo\s+script\b/i.test(text)) return "Terminal";
  return null;
}
var sleep3 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var hex32 = () => crypto2.randomBytes(16).toString("hex");
function preview(args) {
  try {
    return JSON.stringify(args ?? {}).slice(0, 160);
  } catch {
    return "";
  }
}
function toObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
    }
  }
  return {};
}
function openCommand() {
  if (process.env.NODE_ENV === "test" && process.env.AGENT_OS_OPEN_COMMAND) return process.env.AGENT_OS_OPEN_COMMAND;
  return "/usr/bin/open";
}
function defaultOpenApp(appPath) {
  return new Promise((resolve) => {
    execFile5(openCommand(), ["-a", appPath], { windowsHide: true }, () => resolve());
  });
}
function leftoverCommand(command) {
  const flat = String(command ?? "").replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}\u2026` : flat;
}
function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "assistant" && typeof message.content === "string" && message.content.trim()) return message.content;
  }
  return null;
}
var SCREEN_WORDS = /* @__PURE__ */ new Set(["screen", "desktop", "display", "all"]);
var CONFIG_READ_MS = 1e4;
var COMPUTER_STEP_PREFIX = "cua:";
function entryCoversComputerStep(entry) {
  if (typeof entry !== "string") return false;
  const text = entry.trim().toLowerCase();
  if (!text) return false;
  if (text.startsWith(COMPUTER_STEP_PREFIX)) return true;
  const glob = text.search(/[*?[]/);
  if (glob < 0) return false;
  return COMPUTER_STEP_PREFIX.startsWith(text.slice(0, glob));
}
function allowlistState(read) {
  if (read?.state === "missing") return "none";
  if (read?.state !== "value" || !Array.isArray(read.value)) return "unknown";
  return read.value.some(entryCoversComputerStep) ? "some" : "none";
}
var isBlank = (value) => value == null || typeof value === "string" && !value.trim() || Array.isArray(value) && !value.length || typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length;
var textOf = (read) => read?.state === "value" && typeof read.value === "string" ? read.value.trim() : "";
function isPlainAddress(text) {
  try {
    const url = new URL(text);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}
function ownSettingsFor(reads, describe) {
  const refused = { refused: true };
  if (!Array.isArray(describe) || !["ignore_user_config", "model", "provider"].every((name) => describe.includes(name))) return refused;
  const model = textOf(reads.model);
  const provider = textOf(reads.provider);
  if (!model || !provider || ["auto", "custom"].includes(provider.toLowerCase())) return refused;
  const quiet = (read) => read?.state === "missing" || read?.state === "value" && isBlank(read.value);
  if (!quiet(reads.deny) || !quiet(reads.manifest) || !quiet(reads.hooks)) return refused;
  const mode = reads.mode;
  if (!(mode?.state === "missing" || mode?.state === "value" && (isBlank(mode.value) || String(mode.value).trim().toLowerCase() === "standard"))) return refused;
  const params = { ignore_user_config: true, model, provider };
  if (!quiet(reads.baseUrl)) {
    if (!describe.includes("base_url") || !isPlainAddress(textOf(reads.baseUrl))) return refused;
    params.base_url = textOf(reads.baseUrl);
  }
  return { params };
}
function readHermesConfig({ hermesPath, env, key, timeoutMs = CONFIG_READ_MS, run = execFile5 }) {
  return new Promise((resolve) => {
    run(hermesPath, ["config", "get", key, "--json"], { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return resolve({ state: /config key not set/i.test(String(stderr ?? "")) ? "missing" : "unreadable" });
      const text = String(stdout ?? "").trim();
      if (!text) return resolve({ state: "missing" });
      try {
        const value = JSON.parse(text);
        resolve(value === null ? { state: "missing" } : { state: "value", value });
      } catch {
        resolve({ state: "unreadable" });
      }
    });
  });
}
function startTask(job, io, deps = {}) {
  const { out, exit } = io;
  const env = deps.env || process.env;
  const openApp = deps.openApp || defaultOpenApp;
  const settleMs = deps.settleMs ?? OPEN_APP_SETTLE_MS;
  const modelWait = { timeoutMs: deps.modelCheckTimeoutMs || MODEL_CHECK_MS };
  const createWait = deps.createTimeoutMs ? { timeoutMs: deps.createTimeoutMs } : {};
  const access = job.access;
  const apps = Array.isArray(job.apps) ? job.apps : [];
  const state = { target: null, unsure: false, calls: /* @__PURE__ */ new Map(), anonymous: 0, windows: [], places: null, elements: /* @__PURE__ */ new Map() };
  const full = access === "full";
  const open = full ? createOpenChecker({ psComm: deps.psComm, platform: deps.platform, getWindows: () => state.windows }) : null;
  const desk = createQuestionDesk({ out, timeoutMs: deps.askTimeoutMs });
  const psRows = deps.processList || defaultProcessList;
  let answerLimit = null;
  let ownSettings = false;
  async function answerLimitMs() {
    if (Number.isFinite(deps.askTimeoutMs)) return deps.askTimeoutMs;
    if (answerLimit === null) {
      const read = ownSettings ? null : await readConfig("approvals.timeout").catch(() => null);
      const seconds = read?.state === "value" && Number(read.value) > 0 ? Number(read.value) : 300;
      answerLimit = seconds - 20 < 20 ? 0 : Math.min(ASK_TIMEOUT_MS, (seconds - 20) * 1e3);
    }
    return answerLimit;
  }
  const asking = !(full && job.askSteps === false);
  const quiet = createQuietLog(out);
  async function askPerson(question) {
    if (!asking) return quiet.note(question.text);
    const limit = await answerLimitMs();
    if (limit === 0) return desk.refuse("no_time");
    return desk.ask({ ...question, timeoutMs: limit });
  }
  const terminalWatch = full ? createTerminalWatch() : null;
  const psWithStart = deps.processWithStart || listProcesses2;
  let terminalTimer = null;
  let terminalsReported = false;
  const workerWatch = full ? createWorkerWatch({ hermesHome: env.HERMES_HOME || null }) : null;
  let watching = false;
  const freshRows = () => Promise.resolve().then(() => psWithStart()).catch(() => null);
  const pause = deps.sleep || sleep3;
  if (terminalWatch) {
    const lookOnce = () => freshRows().then((rows) => {
      terminalWatch.look(rows);
      workerWatch.look(rows);
    });
    lookOnce();
    terminalTimer = setInterval(lookOnce, deps.terminalLookMs ?? 1e3);
    terminalTimer.unref?.();
  }
  async function reportTerminals() {
    if (!terminalWatch || terminalsReported) return;
    terminalsReported = true;
    clearInterval(terminalTimer);
    const rows = await Promise.resolve(psWithStart()).catch(() => null);
    for (const found of terminalWatch.finish(rows)) toldTerminal(found.app, found.program);
  }
  const terminalsTold = /* @__PURE__ */ new Set();
  function toldTerminal(name, program) {
    const key = `${String(name).toLowerCase()}|${program ? "program" : "typed"}`;
    if (terminalsTold.has(key)) return;
    terminalsTold.add(key);
    out({ type: "system", text: `The helper used ${name}.`, data: { terminalUsed: name, ...program ? { program: String(program).replace(/\s+/g, " ").slice(0, 60) } : {} } });
  }
  const appAnswers = /* @__PURE__ */ new Map();
  const approvedApps = /* @__PURE__ */ new Set();
  const appKeyOf = (name) => String(name).toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");
  function askAboutApp(name) {
    const key = appKeyOf(name);
    if (!appAnswers.has(key)) {
      appAnswers.set(
        key,
        askPerson({
          kind: "app",
          app: name,
          // Opening System Settings changes nothing yet: every input there is its own question (below).
          group: fullAppGroup(name) === "settings" ? "other" : fullAppGroup(name) || "other",
          text: fullAppGroup(name) === "settings" ? `The helper wants to open ${name} and look at it.${asking ? " Every change there needs its own Yes." : ""}` : `The helper wants to use the app ${name} on the screen.`
        }).then(async (yes) => {
          if (yes) {
            approvedApps.add(key);
            const now = isMac ? await approvedPlaces().catch(() => null) : null;
            if (Array.isArray(now)) {
              const old = Array.isArray(state.places) ? state.places : [];
              state.places = [...old, ...now.filter((entry) => !old.some((o) => o.id === entry.id))];
            }
          }
          return yes;
        })
      );
    }
    return appAnswers.get(key);
  }
  const askingAllowed = async (target) => {
    const found = await open.classify(target);
    if (found.rule === "free") return true;
    return found.rule === "ask" ? askAboutApp(found.name) : false;
  };
  const quietAllowed = async (target) => {
    const found = await open.classify(target);
    return found.rule === "free" || found.rule === "ask" && approvedApps.has(appKeyOf(found.name));
  };
  const appAllowed = full ? askingAllowed : createAppChecker({ apps, psComm: deps.psComm, real: deps.realpath, platform: deps.platform, getWindows: () => state.windows });
  const home = deps.home || os.homedir();
  const isMac = (deps.platform || process.platform) === "darwin";
  const windowPlaces = deps.windowPlaces || defaultWindowPlaces;
  const readConfig = deps.readConfig || ((key) => readHermesConfig({ hermesPath: job.hermesPath, env, key }));
  async function approvedPlaces() {
    const all = await windowPlaces();
    if (!Array.isArray(all)) return null;
    const passes = await Promise.all(all.map((entry) => (full ? quietAllowed : appAllowed)({ pid: entry.pid })));
    return all.filter((entry, index) => passes[index]);
  }
  const approvedNames = apps.map(appName).filter(Boolean).join(", ") || "none";
  let stopping = false;
  let wakeStop = () => {
  };
  const stopSignal = new Promise((resolve) => {
    wakeStop = resolve;
  });
  let gateway = null;
  let sessionId = null;
  let generation = null;
  let reconnects = 0;
  let needRecovery = false;
  let finalResult = null;
  let violation = null;
  let failure = null;
  let finished = false;
  let wake = () => {
  };
  let wakePromise = new Promise((resolve) => {
    wake = resolve;
  });
  const poke = () => {
    const old = wake;
    wakePromise = new Promise((resolve) => {
      wake = resolve;
    });
    old();
  };
  const requestStop = () => {
    if (stopping) return;
    stopping = true;
    desk.stop();
    wakeStop();
    poke();
  };
  function stop(message) {
    if (violation) return;
    violation = message;
    desk.stop();
    out({ type: "error", message });
    poke();
  }
  const lookedAtOther = (name) => full ? `Agent OS never lets a helper use ${name}. Agent OS stopped it.` : `The helper looked at another app (${name}). Agent OS stopped it. The person only approved ${approvedNames}.`;
  function openComputerCalls() {
    return [...state.calls.values()].filter((call) => call.name === "computer_use");
  }
  async function onToolStart(payload) {
    const rawName = payload.tool_name ?? payload.name ?? "";
    const name = String(rawName).replace(/^mcp__/, "");
    const args = toObject(payload.args);
    const wrapped = name === "tool_call" ? wrappedToolNotAllowed(access, args) : "";
    if (!toolIsAllowed(access, rawName) || wrapped) {
      stop(`Hermes used a tool that was not allowed (${wrapped || name || "unknown"}). Agent OS stopped it.`);
      return;
    }
    const id = payload.tool_call_id ?? `anon-${state.anonymous += 1}`;
    const call = { id, name, args, action: String(args.action ?? ""), approvals: 0, focused: null };
    state.calls.set(id, call);
    if (full) {
      const place = secretPlace(name, args, { home, agentOsHome: job.agentOsHome || "", cwd: job.cwd, ownDir: job.cwd });
      if (place) return stop(`The helper wanted to open a place that holds keys or passwords (${place}). Agent OS stopped it.`);
    }
    out({ type: "tool", name, preview: preview(payload.args) });
    if (full && (name === "terminal" || name === "execute_code")) {
      const opened = terminalOpenedBy(Object.values(args).filter((v) => typeof v === "string").join("\n"));
      if (opened) toldTerminal(opened);
    }
    if (name !== "computer_use") return;
    if (full && call.action === "capture") {
      if (typeof args.app === "string" && args.app && await open.refused({ app: args.app })) return stop(lookedAtOther(args.app));
      if (args.pid !== void 0 && args.pid !== null && args.pid !== "" && await open.refused({ pid: args.pid, app: typeof args.app === "string" ? args.app : null })) {
        return stop(lookedAtOther(`process ${args.pid}`));
      }
      return;
    }
    if (call.action === "capture") {
      const words = [args.app, args.target, args.scope, args.display].filter((v) => typeof v === "string");
      const hasAnchor = ["app", "pid", "window_id"].some((key) => args[key] !== void 0 && args[key] !== null && args[key] !== "");
      if (words.some((word) => SCREEN_WORDS.has(word.trim().toLowerCase())) || !hasAnchor) return stop(lookedAtOther("the screen"));
      if (typeof args.app === "string" && args.app && !await appAllowed({ app: args.app })) return stop(lookedAtOther(args.app));
      if (args.pid !== void 0 && args.pid !== null && args.pid !== "" && !await appAllowed({ pid: args.pid, app: typeof args.app === "string" ? args.app : null })) {
        return stop(lookedAtOther(`process ${args.pid}`));
      }
    }
  }
  const REFUSED_BEFORE_ACTING = /^(?:BLOCKED\b|denied by user\b|blocked pattern in type text: |blocked key combo: |⚠️ This action is potentially dangerous)/;
  const refusedBeforeActing = (result) => {
    let answer = result;
    if (typeof answer === "string") {
      try {
        answer = JSON.parse(answer);
      } catch {
        return false;
      }
    }
    return typeof answer?.error === "string" && REFUSED_BEFORE_ACTING.test(answer.error);
  };
  const NEEDS_ASKING = /* @__PURE__ */ new Set(["click", "double_click", "right_click", "middle_click", "drag", "scroll", "type", "key", "set_value", "move"]);
  async function onToolComplete(payload) {
    const rawName = payload.tool_name ?? payload.name ?? "";
    const name = String(rawName).replace(/^mcp__/, "");
    let call = payload.tool_call_id !== void 0 ? state.calls.get(payload.tool_call_id) : void 0;
    if (!call) call = [...state.calls.values()].find((candidate) => candidate.name === name);
    if (call) state.calls.delete(call.id);
    if (name !== "computer_use") return;
    const action = call?.action ?? "";
    const failed = payload.is_error === true;
    const windows = readWindows(payload.result);
    if (windows.length) state.windows = windows;
    const elements = full ? readElements(payload.result) : null;
    if (elements?.size) state.elements = elements;
    const targets = readTargets(payload.result);
    for (const seen of targets) {
      const bad = full ? await open.refused({ pid: seen.pid, app: seen.app }) : !await appAllowed({ pid: seen.pid, app: seen.app });
      if (bad) return stop(lookedAtOther(seen.app));
    }
    const switched = ["focus", "focus_app"].includes(action) || Boolean(call?.focused);
    const target = targets[0] ?? (switched && !failed ? readFocused(payload.result) : null);
    if (switched && !elements?.size) state.elements = /* @__PURE__ */ new Map();
    const before = state.unsure ? null : state.target;
    const wasUnsure = state.unsure;
    const elsewhere = !target && readFacts(payload.result).objects.some((object) => Number(object.target?.pid) > 1 && Number(object.target.pid) !== state.target?.pid);
    if (action === "capture") state.target = failed ? null : target;
    else if (target && !failed) state.target = target;
    if (!failed && target) state.unsure = false;
    else if (switched || elsewhere || action === "capture" && !target) state.unsure = true;
    if (isMac && target && !failed) state.places = await approvedPlaces();
    if (full) {
      if (!call) return;
      if (failed && refusedBeforeActing(payload.result)) return;
      let acted2 = NEEDS_ASKING.has(action) ? 1 : 0;
      if (action === "run_steps" || action === "program") acted2 = readSteps(payload.result) ?? call.approvals + 1;
      if (failed && acted2 === 0 && (action === "run_steps" || action === "program")) acted2 = call.approvals + 1;
      if (acted2 <= call.approvals) return;
      let known = 0;
      for (const place of [before, target]) {
        if (!place) continue;
        known += 1;
        const found = await open.classify(place);
        if (found.rule !== "free") return stop(`Hermes acted in ${found.name || place.app || "an app"} without asking first, so Agent OS stopped it.`);
      }
      if (known === 0 && wasUnsure) return stop("Hermes acted in an app Agent OS could not tell without asking first, so Agent OS stopped it.");
      return;
    }
    if (failed || !call) return;
    let acted = NEEDS_ASKING.has(action) ? 1 : 0;
    if (action === "run_steps" || action === "program") {
      acted = readSteps(payload.result);
      if (acted === null) return stop("Agent OS could not read what Hermes did in the app, so it stopped the task.");
    }
    if (acted > call.approvals) stop("Hermes acted without asking first, so Agent OS stopped it.");
  }
  let openPromptId = null;
  async function onApproval(payload, gw) {
    const command = String(payload.command ?? payload.description ?? "");
    openPromptId = payload.prompt_id;
    const opened = openComputerCalls();
    const call = opened.length === 1 ? opened[0] : null;
    if (call && (!full || command.startsWith("computer_use:"))) call.approvals += 1;
    const target = state.unsure || call?.focused ? null : state.target;
    let verdict = await decideApproval({
      access,
      apps,
      stopping: stopping || Boolean(violation),
      command,
      openCount: opened.length,
      openArgs: call?.args ?? {},
      target,
      focusedApp: call?.focused ?? null,
      appAllowed,
      stayed: async () => !isMac || windowsStayed(state.places, await approvedPlaces(), target?.windowId)
    });
    if (full && verdict.dangerous && !stopping && !violation) {
      let yes;
      if (!asking) {
        yes = await askPerson({ kind: "command", text: command });
      } else {
        let running = false;
        let blind = false;
        if (opened.length > 0) {
          running = true;
        } else if (watching) {
          const rows = await freshRows();
          workerWatch.look(rows);
          running = workerWatch.commandRunning(rows) === true;
        } else {
          let listed = await listProcesses(gateway, sessionId, { timeoutMs: 2e3 }).catch(() => ({ ok: false }));
          if (!listed.ok && !listed.unsupported) listed = await listProcesses(gateway, sessionId, { timeoutMs: 2e3 }).catch(() => ({ ok: false }));
          running = listed.ok && listed.running.length > 0;
          blind = !listed.ok && !listed.unsupported;
        }
        yes = blind ? desk.refuse("no_look") : running ? desk.refuse("other_step") : await askPerson({ kind: "command", text: command });
      }
      verdict = yes ? { allow: true, why: "the person said Yes to this step" } : { allow: false, why: "the person was asked and did not say Yes" };
    }
    if (full && verdict.allow && INPUT_COMMAND.test(command) && target) {
      const found = await open.classify(target);
      const group = found.rule === "ask" ? fullAppGroup(found.name) : "";
      if (group === "settings") {
        const step = settingsStepText(call?.args, command, state.elements);
        const windowMoved = async () => POINTER_COMMAND.test(command) && isMac && !windowsStayed(state.places, await approvedPlaces(), target?.windowId);
        let yes = false;
        if (!asking) {
          if (!await windowMoved()) yes = await askPerson({ kind: "app", app: found.name, group: "settings", text: `The helper wants to change something in ${found.name}: ${step ?? command}` });
        } else if (step !== null) {
          yes = await askPerson({ kind: "app", app: found.name, group: "settings", text: `The helper wants to change something in ${found.name}: ${step}` });
          if (yes && await windowMoved()) yes = false;
        }
        if (!yes) verdict = { allow: false, why: "the person did not allow this step in System Settings" };
      } else if (group === "terminal") {
        const rows = await psRows().catch(() => null);
        const bad = findAiInside(rows, Number(target.pid), ancestorsOf(rows, process.pid));
        if (bad) {
          verdict = { allow: false, why: bad.problem === "ai" ? `Claude Code or another AI works in ${found.name}, so Agent OS won't let a helper type there. Use your command tool.` : `Agent OS can't check what runs in ${found.name}, so it won't let a helper type there. Use your command tool.` };
        } else toldTerminal(found.name);
      }
    }
    if (verdict.allow && (stopping || violation)) verdict = { allow: false, why: "the task is being stopped" };
    if (verdict.allow && verdict.focused && call) call.focused = verdict.focused;
    out({ type: "approval", text: command.slice(0, 300), allowed: verdict.allow, ...verdict.allow ? {} : { why: verdict.why } });
    await gw.rpc(
      "approval.respond",
      { session_id: sessionId, execution_generation: generation, prompt_id: payload.prompt_id, choice: verdict.allow ? "once" : "deny" },
      { timeoutMs: 3e3 }
    ).catch(() => {
    });
  }
  async function handleEvent(event, gw) {
    if (!event || typeof event !== "object") return;
    if (event.session_id && sessionId && event.session_id !== sessionId) return;
    if (Number.isFinite(event.execution_generation)) generation = event.execution_generation;
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
    switch (event.type) {
      case "tool.start":
        return onToolStart(payload);
      case "tool.complete":
        return onToolComplete(payload);
      case "message.interim":
        if (typeof payload.text === "string" && payload.text) out({ type: "text", text: payload.text });
        return;
      case "approval.request":
        return onApproval(payload, gw);
      case "clarify.request":
        return gw.rpc(
          "clarify.respond",
          { session_id: sessionId, execution_generation: generation, prompt_id: payload.prompt_id, answer: CLARIFY_ANSWER },
          { timeoutMs: 3e3 }
        ).catch(() => {
        });
      case "message.complete": {
        if (finalResult || violation) return;
        const usage = payload.usage && typeof payload.usage === "object" ? payload.usage : {};
        finalResult = {
          outcome: String(payload.outcome ?? payload.status ?? "completed"),
          text: String(payload.text ?? ""),
          usage: { input: Number(usage.input) || 0, output: Number(usage.output) || 0 },
          model: typeof usage.model === "string" ? usage.model : ""
        };
        poke();
        return;
      }
      case "session.replay_gap":
        needRecovery = true;
        poke();
        return;
      default:
    }
  }
  let queue = Promise.resolve();
  function attach(gw) {
    gateway = gw;
    gw.onEvent((event) => {
      if (gw !== gateway) return;
      if (desk.isOpen()) {
        if (event?.type === "tool.start") desk.settleOpen("other_step");
        else if (["message.complete", "session.replay_gap", "approval.resolved", "approval.cancelled", "approval.timeout", "approval.expired"].includes(event?.type)) desk.settleOpen("too_late");
        else if (event?.type === "approval.settled" && (event?.payload?.prompt_id === void 0 || event.payload.prompt_id === openPromptId)) desk.settleOpen("too_late");
        else if (Number.isFinite(event?.execution_generation) && Number.isFinite(generation) && event.execution_generation !== generation) desk.settleOpen("too_late");
        else if (event?.type === "approval.request" && event?.payload?.prompt_id !== openPromptId) desk.settleOpen("too_late");
      }
      queue = queue.then(() => handleEvent(event, gw)).catch(() => {
      });
    });
    gw.closed.then(() => {
      if (gw === gateway && !finished) {
        needRecovery = true;
        poke();
      }
    });
  }
  async function interruptNow() {
    const result = await interruptHermes();
    if (!watching || !(result.ended === true || result.idle === true)) return result;
    return { ended: await endWorkerPrograms() };
  }
  async function interruptHermes() {
    if (!sessionId) return { ended: true };
    if (gateway) {
      try {
        const result = await interruptSession(gateway, sessionId, { waitMs: STOP_WAIT_MS, processes: full });
        if (result.ended || result.programsUnsupported) return result;
      } catch {
      }
    }
    const fresh = await interruptHermesSession({ hermesPath: job.hermesPath, env, sessionId, timeoutMs: 6e3, processes: full });
    return { ended: Boolean(fresh.ended), ...fresh.programsUnsupported === true ? { idle: true, programsUnsupported: true } : {} };
  }
  const programsTold = /* @__PURE__ */ new Set();
  let problemTold = false;
  function tellProblem(why) {
    if (problemTold) return;
    problemTold = true;
    out({ type: "programs", checked: false, why });
  }
  function tellPrograms(rows) {
    const leaves = workerWatch.leaves(rows);
    const wrappers = workerWatch.alive(rows).filter((entry) => !leaves.includes(entry));
    const list = [...leaves.map((entry) => ({ entry, wrapper: false })), ...wrappers.map((entry) => ({ entry, wrapper: true }))];
    for (const { entry, wrapper } of list.slice(0, PROGRAMS_MAX)) {
      const key = `${entry.pid}|${entry.start}`;
      if (programsTold.has(key)) continue;
      programsTold.add(key);
      out({ type: "programs", checked: true, command: leftoverCommand(entry.command), pid: entry.pid, start: entry.start, ...wrapper ? { wrapper: true } : {} });
    }
    if (list.length > PROGRAMS_MAX) tellProblem("too many");
  }
  const problemOf = (rows) => Array.isArray(rows) ? workerWatch.problem() : "no look";
  async function endWorkerPrograms() {
    let rows = await freshRows();
    workerWatch.look(rows);
    const problem = problemOf(rows);
    if (problem) {
      tellProblem(problem);
      return false;
    }
    const protect = workerWatch.protectedPids(rows);
    const tried = /* @__PURE__ */ new Set();
    const observe = async () => workerWatch.look(await freshRows());
    for (let round = 0; round <= 3; round += 1) {
      const fresh = workerWatch.alive(rows).filter((entry) => !tried.has(`${entry.pid}|${entry.start}`));
      if (!fresh.length) break;
      for (const entry of fresh) tried.add(`${entry.pid}|${entry.start}`);
      await cleanUpLeftovers(fresh, { kill: deps.kill, readStart: deps.readStart, sleep: deps.sleep, now: deps.now, protect, observe });
      rows = await freshRows();
      workerWatch.look(rows);
    }
    if (!Array.isArray(rows)) {
      tellProblem("no look");
      return false;
    }
    if (workerWatch.alive(rows).length) {
      tellPrograms(rows);
      return false;
    }
    return !workerWatch.problem();
  }
  async function tellProgramsAtEnd() {
    let rows = null;
    for (let looks = 0; looks <= PROGRAMS_WAIT_LOOKS; looks += 1) {
      rows = await freshRows();
      workerWatch.look(rows);
      if (Array.isArray(rows) && !workerWatch.alive(rows).length) break;
      if (looks < PROGRAMS_WAIT_LOOKS) await pause(300);
    }
    const problem = problemOf(rows);
    if (problem) return tellProblem(problem);
    if (workerWatch.alive(rows).length) tellPrograms(rows);
  }
  async function recover() {
    needRecovery = false;
    if (reconnects >= 1) throw new Error("The connection to Hermes was lost twice.");
    reconnects += 1;
    const old = gateway;
    gateway = null;
    old?.close();
    const fresh = await connectGateway({ hermesPath: job.hermesPath, env, start: true });
    attach(fresh);
    const resumed = await fresh.rpc("session.resume", { session_id: sessionId });
    if (Number.isFinite(resumed?.execution_generation)) generation = resumed.execution_generation;
    if (workState(resumed) !== "idle") return;
    const text = lastAssistantText(resumed?.messages);
    if (text === null) throw new Error("Hermes stopped, but its answer could not be read back.");
    finalResult = { outcome: "completed", text, usage: { input: 0, output: 0 }, model: "" };
  }
  async function stoppedExit() {
    await reportTerminals();
    const result = await interruptNow();
    out({ type: "stopped", ended: Boolean(result.ended) });
    gateway?.close();
    return exit(130);
  }
  async function body() {
    if (usesScreen(access) && (deps.platform || process.platform) === "darwin") {
      for (const app of apps) {
        const appPath = String(app?.path ?? "");
        if (!path4.isAbsolute(appPath) || !appPath.endsWith(".app")) throw new Error("One of the apps could not be opened.");
      }
      for (const app of [...apps].reverse()) {
        if (stopping) break;
        await openApp(app.path);
      }
      if (apps.length) await Promise.race([sleep3(settleMs), stopSignal]);
    }
    if (stopping) return stoppedExit();
    attach(await connectGateway({ hermesPath: job.hermesPath, env, start: true }));
    const described = await gateway.rpc("runtime.describe", {});
    const parameters = described?.session_create?.parameters;
    if (!Array.isArray(parameters) || !parameters.includes("toolsets") || !parameters.includes("ignore_rules")) {
      out({ type: "error", message: "This Hermes version can't limit its tools for one task, so nothing was started." });
      gateway.close();
      return exit(1);
    }
    if (stopping) return stoppedExit();
    const ready = await Promise.race([gateway.rpc("setup.runtime_check", {}, modelWait).catch(() => null), stopSignal]);
    if (stopping) return stoppedExit();
    if (ready && typeof ready === "object" && ready.ok === false) {
      out({ type: "error", code: "needs_model", message: "Hermes has no AI model it can use yet, so nothing was started." });
      gateway.close();
      return exit(1);
    }
    const createParams = {
      request_id: hex32(),
      source: "cli",
      title: String(job.title ?? "Agent OS task"),
      toolsets: Array.isArray(job.toolsets) ? job.toolsets : TOOL_GROUPS[access] || [],
      ignore_rules: true,
      cwd: job.cwd
    };
    if (parameters.includes("run_budget") && Number(job.budgetSeconds) > 0) createParams.run_budget = Number(job.budgetSeconds);
    if (access === "computer" || full) {
      const listed = await Promise.race([readConfig("command_allowlist"), stopSignal]);
      if (stopping) return stoppedExit();
      if (allowlistState(listed) === "some") {
        const keys = { model: "model.default", provider: "model.provider", baseUrl: "model.base_url", deny: "approvals.deny", mode: "computer_use.permission_mode", manifest: "computer_use.capability_manifest", hooks: "hooks" };
        const values = await Promise.race([Promise.all(Object.values(keys).map((key) => readConfig(key))), stopSignal]);
        if (stopping) return stoppedExit();
        const reads = Object.fromEntries(Object.keys(keys).map((name, index) => [name, values[index]]));
        const own = ownSettingsFor(reads, parameters);
        if (own.refused) {
          out({
            type: "error",
            code: "always_allow",
            message: `Hermes has "always allow" saved for mouse and keyboard in its own settings, so Agent OS can't check each step. Remove those entries (command_allowlist) in Hermes and try again. Nothing was started.`
          });
          gateway.close();
          return exit(1);
        }
        Object.assign(createParams, own.params);
        ownSettings = true;
      }
    }
    const created = await gateway.rpc("session.create", createParams, createWait).catch((error) => {
      if (!error?.timedOut || stopping) throw error;
      return gateway.rpc("session.create", createParams, createWait);
    });
    sessionId = created?.stored_session_id;
    if (!sessionId) throw new Error("Hermes did not start a session.");
    if (Number.isFinite(created?.execution_generation)) generation = created.execution_generation;
    out({ type: "session", id: sessionId });
    let info = created?.info;
    if (!info || typeof info !== "object") {
      info = (await gateway.rpc("session.info", { session_id: sessionId }).catch(() => null))?.info ?? null;
    }
    const checked = checkSwitchedOn(access, info);
    if (checked.names) out({ type: "tools", names: checked.names, model: typeof info?.model === "string" ? info.model : "" });
    if (checked.problem) {
      const shown = (checked.extra || checked.names || []).join(", ");
      const message = checked.problem === "unreadable" || checked.problem === "empty" ? "Agent OS could not read which tools Hermes switched on, so nothing was started." : checked.problem === "yolo" ? "Hermes is set to act without asking in this profile, so Agent OS can't check each step. Set Hermes approvals to manual or smart, then try again." : `Hermes switched on more tools than you approved (${shown}). Nothing was started.`;
      out({ type: "error", message });
      gateway.close();
      return exit(1);
    }
    if (stopping) return stoppedExit();
    if (ownSettings && workerWatch) {
      workerWatch.baseline(await freshRows());
      watching = true;
    }
    await gateway.rpc("prompt.submit", { session_id: sessionId, input_id: hex32(), text: String(job.prompt ?? "") });
    if (watching) {
      void (async () => {
        for (let looks = 0; looks < 10 && !finished && !stopping && ["no look", "not seen"].includes(workerWatch.problem()); looks += 1) {
          await sleep3(300);
          workerWatch.look(await freshRows());
        }
      })();
    }
    while (!finalResult && !stopping && !violation && !failure) {
      if (needRecovery) {
        try {
          await recover();
        } catch (error) {
          failure = String(error?.message || "The connection to Hermes was lost.");
        }
        continue;
      }
      await Promise.race([wakePromise, stopSignal]);
    }
    if (violation) {
      await reportTerminals();
      const result = await interruptNow();
      out({ type: "stopped", ended: Boolean(result.ended) });
      gateway?.close();
      return exit(1);
    }
    if (stopping) return stoppedExit();
    if (failure) {
      await reportTerminals();
      out({ type: "error", message: failure });
      const result = await interruptNow();
      out({ type: "stopped", ended: Boolean(result.ended) });
      gateway?.close();
      return exit(1);
    }
    finished = true;
    await queue;
    if (watching) await tellProgramsAtEnd();
    else if (full) {
      const listed = await listProcessesSurely(gateway, sessionId);
      if (!listed.ok) out({ type: "programs", checked: false, why: listed.why });
      else if (listed.running.length) out({ type: "programs", checked: true, command: leftoverCommand(listed.running[0].command) });
    }
    await reportTerminals();
    out({ type: "result", ...finalResult });
    gateway.close();
    return exit(finalResult.outcome === "completed" ? 0 : 1);
  }
  const budgetTimer = Number(job.budgetSeconds) > 0 ? setTimeout(() => desk.stop(), Number(job.budgetSeconds) * 1e3) : null;
  const done = body().catch(async (error) => {
    if (stopping) return stoppedExit();
    out({ type: "error", message: String(error?.message || "The task could not run.") });
    if (sessionId) {
      const result = await interruptNow();
      out({ type: "stopped", ended: Boolean(result.ended) });
    }
    gateway?.close();
    return exit(1);
  }).finally(() => {
    finished = true;
    clearTimeout(budgetTimer);
    clearInterval(terminalTimer);
  });
  return { requestStop, done, answer: (message) => desk.answer(message) };
}
function isMain() {
  try {
    return realpathSync2(process.argv[1] || "") === realpathSync2(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
function main() {
  const out = (object) => process.stdout.write(`${JSON.stringify(object)}
`);
  const exit = (code) => {
    process.stdout.write("", () => process.exit(code));
  };
  let controller = null;
  let earlyStop = false;
  const onStop = () => {
    if (controller) controller.requestStop();
    else earlyStop = true;
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  let buffer = "";
  let jobRead = false;
  process.stdin.setEncoding("utf8");
  const readAnswers = () => {
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        controller?.answer(JSON.parse(line));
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
    let job;
    const jobLine = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    try {
      job = JSON.parse(jobLine);
    } catch {
      out({ type: "error", message: "The task runner got a job it could not read." });
      exit(1);
      return;
    }
    if (earlyStop) {
      out({ type: "stopped", ended: true });
      exit(130);
      return;
    }
    controller = startTask(job, { out, exit });
    readAnswers();
  });
  process.stdin.on("end", onStop);
  process.stdin.on("close", onStop);
  process.stdin.on("end", () => {
    if (!jobRead) {
      out({ type: "stopped", ended: true });
      exit(130);
    }
  });
}
if (isMain()) main();
export {
  DANGEROUS_STEP_WHY,
  TOOL_GROUPS,
  allowedToolNames,
  allowlistState,
  appNameApproved,
  checkSwitchedOn,
  createAppChecker,
  createOpenChecker,
  decideApproval,
  entryCoversComputerStep,
  leftoverCommand,
  ownSettingsFor,
  readElements,
  readFocused,
  readHermesConfig,
  readSteps,
  readTarget,
  readTargets,
  readWindows,
  secretPlace,
  settingsStepText,
  startTask,
  terminalOpenedBy,
  toolIsAllowed,
  windowsStayed,
  wrappedToolNotAllowed
};
