// "Always ready": Agent OS starts together with the Mac, for apps that cannot start it themselves (LoopBay reaches Agent OS
// only at the fixed address 127.0.0.1:47329, with a key).
//
// Only a server that the plug-in started (AGENT_OS_STARTED_BY=plugin) on a Mac offers it; everywhere else the page says
// "not available" and the block is not shown. The person turns it on in the Agent OS window and nowhere else.
//
// What "on" is, in files only (the page reads these files, there is no separate setting that could disagree with them):
//   ~/Library/LaunchAgents/dev.agentos.plugin.plist      the Mac's own "run this when I log in" entry (0600, no KeepAlive)
//   <data folder>/always-ready/start.mjs                 the small starter the entry runs, with the Node found now
//   <data folder>/always-ready/plugin.json               which plug-in folder it came from (paths only, never a key)
// The starter starts the server through the SAME code as the plug-in (agent-os-mcp.mjs, startAlwaysReady): one lock, one
// server, a private copy. Then it ends. It never keeps a second copy running.
//
// What a test may NOT do: write to the real LaunchAgents folder or call the real launchctl. So the home folder and the
// launchctl program are given in from outside, and inside a test run nothing real is ever used as a default.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isTestRun } from "./mcp/local-door.js";
import { ORPHAN_MARKER, isPluginStarted } from "./plugin-host.js";
import { computerTaskLockBody, isComputerTaskWorking } from "./tasks/lock.js";

export const LABEL = "dev.agentos.plugin";
export const FOLDER_NAME = "always-ready";
export const STARTER_NAME = "start.mjs";
export const MEMORY_NAME = "plugin.json";
export const REAL_LAUNCHCTL = "/bin/launchctl";

const PROBLEM_NOT_LOADED =
  "The start file is there, but your Mac has not loaded it. Turn this off and on again. If that does not help, look under System Settings, General, Login Items & Extensions.";
const PROBLEM_DISABLED =
  "The start file is there, but your Mac has it switched off. Switch Agent OS back on under System Settings, General, Login Items & Extensions, or turn this off here.";
const PROBLEM_MISSING_PART = "Part of the start files is missing. Turn this off and on again to make them again.";
const PROBLEM_NO_NODE = "The Node program that starts Agent OS has moved. Turn this off and on again to find it again.";
const PROBLEM_CANNOT_ASK = "Agent OS could not ask your Mac whether the start file is loaded.";
const REFUSED = "Your Mac did not accept the start file, so Agent OS will not start with it. Nothing was left behind.";

const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ProcessType: "Background" would make the Mac slow the starter down, and the server it starts inherits that for good (on a
// busy Mac it then took over 40 seconds to answer instead of 4). The person waits for this server, so "Interactive".
// The entry the Mac reads. No KeepAlive: the starter runs once at login and ends, the server it started keeps itself running.
export function plistText({ node, starter }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(starter)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`;
}

// ---- the starter ----------------------------------------------------------------------------------------------------
// Plain Node with no imports from Agent OS: it lives in the data folder and must still run after the plug-in's folder
// has changed. It holds no key, no token and no launch link.
export const STARTER_SOURCE = `// Written by Agent OS ("Always ready" on the Safety page). It starts Agent OS when you log in to this Mac, then ends.
// To remove it by hand: delete ~/Library/LaunchAgents/dev.agentos.plugin.plist and the folder this file is in.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const folder = path.dirname(fileURLToPath(import.meta.url));
const home = path.dirname(folder);
const memoryFile = path.join(folder, ${JSON.stringify(MEMORY_NAME)});

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};
const memory = readJson(memoryFile) || {};

// "0.4.3" < "0.4.10": numbers, not text.
function parts(text) {
  return String(text).split(/[.-]/).slice(0, 3).map((n) => (/^\\d+$/.test(n) ? Number(n) : 0));
}
function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// Claude Code may keep each plug-in version in its own folder: <versions>/<version>/server/app. When the remembered one
// is gone, a newer version beside it means "updated", not "removed".
function newestBeside(appDir) {
  const mine = path.dirname(path.dirname(appDir));
  const versions = path.dirname(mine);
  let best = null;
  let bestVersion = "0";
  let names = [];
  try {
    names = fs.readdirSync(versions);
  } catch {
    return null;
  }
  for (const name of names) {
    const candidate = path.join(versions, name, "server", "app");
    if (path.join(versions, name) === mine) continue;
    if (!isFile(path.join(candidate, "server.mjs")) || !isFile(path.join(versions, name, ".claude-plugin", "plugin.json"))) continue;
    // Claude Code marks a removed or replaced version with this file instead of always deleting the folder.
    if (fs.existsSync(path.join(versions, name, ${JSON.stringify(ORPHAN_MARKER)}))) continue;
    const version = (readJson(path.join(candidate, "bundle.json")) || {}).version || "0";
    if (!best || newer(version, bestVersion)) {
      best = candidate;
      bestVersion = version;
    }
  }
  return best;
}

function remember(appDir) {
  try {
    const temp = memoryFile + "." + process.pid + ".tmp";
    fs.writeFileSync(temp, JSON.stringify({ ...memory, pluginApp: appDir }), { mode: 0o600 });
    fs.renameSync(temp, memoryFile);
  } catch {
    // the next start looks again
  }
}

// The newest private copy of the server that the plug-in made earlier.
function newestCopy() {
  const copies = path.join(home, "plugin-app");
  let best = null;
  let bestTime = -1;
  try {
    for (const name of fs.readdirSync(copies)) {
      const dir = path.join(copies, name);
      if (!isFile(path.join(dir, "server.mjs")) || !isFile(path.join(dir, "agent-os-mcp.mjs"))) continue;
      const time = fs.statSync(dir).mtimeMs;
      if (time > bestTime) {
        best = dir;
        bestTime = time;
      }
    }
  } catch {
    return null;
  }
  return best;
}

// Nothing is left to start Agent OS from: take the start files away, so nothing stays behind.
function removeSelf() {
  const finish = () => {
    try {
      if (typeof memory.plist === "string") fs.rmSync(memory.plist, { force: true });
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // best effort
    }
    process.exit(0);
  };
  if (typeof memory.launchctl === "string" && Number.isInteger(memory.uid)) {
    execFile(memory.launchctl, ["bootout", "gui/" + memory.uid + "/${LABEL}"], { timeout: 10000 }, finish);
  } else finish();
}

let appDir = typeof memory.pluginApp === "string" ? memory.pluginApp : null;
const origin = appDir;
const isGone = (dir) => {
  if (!isFile(path.join(dir, "server.mjs"))) return true;
  const version = path.dirname(path.dirname(dir));
  return fs.existsSync(path.join(version, ${JSON.stringify(ORPHAN_MARKER)})) && isFile(path.join(version, ".claude-plugin", "plugin.json"));
};
if (appDir && isGone(appDir)) {
  const moved = newestBeside(appDir);
  if (moved) {
    appDir = moved;
    remember(moved);
  }
}
let program = null;
if (appDir && !isGone(appDir) && isFile(path.join(path.dirname(appDir), "agent-os-mcp.mjs"))) {
  program = path.join(path.dirname(appDir), "agent-os-mcp.mjs");
} else {
  // The plug-in's folder is not there (yet): the newest private copy still starts Agent OS, and the server then decides
  // whether the plug-in was really removed.
  const copy = newestCopy();
  if (copy) {
    appDir = copy;
    program = path.join(copy, "agent-os-mcp.mjs");
  }
}
if (!program) removeSelf();
else {
  try {
    const mod = await import(pathToFileURL(program).href);
    if (typeof mod.startAlwaysReady === "function") await mod.startAlwaysReady({ home, appDir, originDir: origin || appDir });
  } catch {
    // Nothing may be printed here. The next login tries again.
  }
  process.exit(0);
}
`;

// ---- the piece the server uses ---------------------------------------------------------------------------------------

function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || "") }));
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

// Written beside and renamed, so nobody ever reads half a file.
async function writeFileAtomic(file, text, mode) {
  const temp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temp, text, { mode });
    await fs.chmod(temp, mode).catch(() => {});
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

// "0.4.3" < "0.4.10": numbers, not text.
function versionOf(appDir) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(appDir, "bundle.json"), "utf8"));
    return typeof parsed.version === "string" ? parsed.version : "0";
  } catch {
    return "0";
  }
}
function isNewer(a, b) {
  const parts = (text) => String(text).split(/[.-]/).slice(0, 3).map((n) => (/^\d+$/.test(n) ? Number(n) : 0));
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// Claude Code may keep each plug-in version in its own folder: <versions>/<version>/server/app. When the app folder this
// server came from is gone but another version stands beside it, the plug-in was UPDATED, not removed. -> that app folder or null.
// (The starter has its own copy of this rule: it must run without any of this code.)
export function findNewerPluginApp(appDir) {
  if (!appDir) return null;
  const mine = path.dirname(path.dirname(appDir));
  const versions = path.dirname(mine);
  let best = null;
  let bestVersion = "0";
  let names = [];
  try {
    names = readdirSync(versions);
  } catch {
    return null;
  }
  for (const name of names) {
    const base = path.join(versions, name);
    if (base === mine) continue;
    const candidate = path.join(base, "server", "app");
    try {
      // A version that Claude Code has marked as left behind is not a newer one.
      if (existsSync(path.join(base, ORPHAN_MARKER))) continue;
      if (!statSync(path.join(candidate, "server.mjs")).isFile() || !statSync(path.join(base, ".claude-plugin", "plugin.json")).isFile()) continue;
    } catch {
      continue;
    }
    const version = versionOf(candidate);
    if (!best || isNewer(version, bestVersion)) {
      best = candidate;
      bestVersion = version;
    }
  }
  return best;
}

// `home` is the data folder. `homeDir` (the person's home folder) and `launchctl` must be given in a test run: the real
// ones are the default only outside one.
export function createAlwaysReady({
  env = process.env,
  platform = process.platform,
  home,
  homeDir = null,
  launchctl = null,
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  nodePath = process.execPath,
  pluginApp = env.AGENT_OS_PLUGIN_APP || null
} = {}) {
  const testRun = isTestRun(env);
  // Inside a test run nothing real is a default: without both, "Always ready" is simply not available.
  const injected = homeDir !== null && launchctl !== null;
  const where = {
    homeDir: homeDir ?? (testRun ? null : os.homedir()),
    launchctl: launchctl ?? (testRun ? null : REAL_LAUNCHCTL)
  };
  // The person's real home folder, as the system knows it (a test may change HOME, but not this).
  const realHome = (() => {
    try {
      return os.userInfo().homedir;
    } catch {
      return null;
    }
  })();
  const unavailable = () => {
    if (!isPluginStarted(env)) return "not_plugin";
    if (platform !== "darwin") return "not_mac";
    // A test run may never reach the real LaunchAgents folder or the real launchctl, even when it is handed to us by mistake.
    if (testRun && ((realHome && where.homeDir && path.resolve(where.homeDir) === path.resolve(realHome)) || where.launchctl === REAL_LAUNCHCTL)) return "test_run";
    if (!home || where.homeDir === null || where.launchctl === null || uid === null) return testRun && !injected ? "test_run" : "no_home";
    return null;
  };
  const folder = home ? path.join(home, FOLDER_NAME) : null;
  const starterFile = folder ? path.join(folder, STARTER_NAME) : null;
  const memoryFile = folder ? path.join(folder, MEMORY_NAME) : null;
  const plistFile = where.homeDir ? path.join(where.homeDir, "Library", "LaunchAgents", `${LABEL}.plist`) : null;
  const target = `gui/${uid}`;
  let chain = Promise.resolve();
  const inTurn = (work) => {
    const turn = chain.then(work, work);
    chain = turn.catch(() => {});
    return turn;
  };

  async function readMemory() {
    try {
      const parsed = JSON.parse(await fs.readFile(memoryFile, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  // Both files there: the server must not end for being idle (and the Mac starts it at login).
  async function isOn() {
    if (unavailable()) return false;
    return (await exists(plistFile)) && (await exists(starterFile));
  }

  async function status() {
    const reason = unavailable();
    if (reason) return { available: false, reason, on: false, problem: null };
    const plist = await exists(plistFile);
    const starter = await exists(starterFile);
    if (!plist && !starter) return { available: true, on: false, problem: null };
    // Anything left counts as "on", so that switching off takes it all away.
    let problem = null;
    if (!plist || !starter) problem = PROBLEM_MISSING_PART;
    else {
      const memory = await readMemory();
      if (typeof memory.node === "string" && !(await exists(memory.node))) problem = PROBLEM_NO_NODE;
      else {
        const loaded = await run(where.launchctl, ["print", `${target}/${LABEL}`]);
        const listed = await run(where.launchctl, ["print-disabled", target]);
        if (!loaded.ok && !listed.ok) problem = PROBLEM_CANNOT_ASK;
        else if (new RegExp(`"${LABEL.replace(/\./g, "\\.")}"\\s*=>\\s*(disabled|true)`).test(listed.stdout)) problem = PROBLEM_DISABLED;
        else if (!loaded.ok) problem = PROBLEM_NOT_LOADED;
      }
    }
    return { available: true, on: true, problem };
  }

  async function removeFiles() {
    await fs.rm(plistFile, { force: true }).catch(() => {});
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  }

  // Off: always works, also when the files are already gone or the Mac does not know the entry.
  function disable() {
    return inTurn(async () => {
      if (unavailable()) return status();
      await run(where.launchctl, ["bootout", `${target}/${LABEL}`]);
      await removeFiles();
      return status();
    });
  }

  // On. A refusal by the Mac leaves nothing behind.
  function enable() {
    return inTurn(async () => {
      const reason = unavailable();
      if (reason) return { ...(await status()), ok: false, message: "Always ready is not available here." };
      try {
        await fs.mkdir(folder, { recursive: true, mode: 0o700 });
        await fs.chmod(folder, 0o700).catch(() => {});
        await writeFileAtomic(starterFile, STARTER_SOURCE, 0o600);
        await writeFileAtomic(
          memoryFile,
          JSON.stringify({ pluginApp: pluginApp || null, node: nodePath, plist: plistFile, launchctl: where.launchctl, uid }),
          0o600
        );
        await fs.mkdir(path.dirname(plistFile), { recursive: true });
        await writeFileAtomic(plistFile, plistText({ node: nodePath, starter: starterFile }), 0o600);
      } catch {
        await removeFiles();
        return { ...(await status()), ok: false, message: REFUSED };
      }
      // An older entry with the same name must go first, or the Mac answers "already loaded".
      await run(where.launchctl, ["bootout", `${target}/${LABEL}`]);
      const loaded = await run(where.launchctl, ["bootstrap", target, plistFile]);
      if (!loaded.ok) {
        await removeFiles();
        return { ...(await status()), ok: false, message: REFUSED };
      }
      return { ...(await status()), ok: true };
    });
  }

  // The plug-in moved to a newer version: the starter must look there from now on.
  async function remember(appDir) {
    if (!appDir || !(await isOn())) return;
    const memory = await readMemory();
    if (memory.pluginApp === appDir) return;
    await writeFileAtomic(memoryFile, JSON.stringify({ ...memory, pluginApp: appDir }), 0o600);
  }

  return { status, isOn, enable, disable, remember, findNewer: findNewerPluginApp, paths: { plist: plistFile, starter: starterFile, folder } };
}

// ---- the Safety page's address ----------------------------------------------------------------------------------------

// Mounted at /api/always-ready in local mode only, behind the normal session cookie.
//   GET /        { available, on, problem }
//   PUT /        { on: true | false } -> the same, plus { ok, message } when the Mac refused.
// Changing it needs the Agent OS window itself (isWindow), and turning it on waits while a helper controls this Mac.
// Turning it off always works.
export function createAlwaysReadyRouter({ alwaysReady, isWindow }) {
  return async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      if (req.method === "GET" && (req.path === "/" || req.path === "")) {
        res.json(await alwaysReady.status());
        return;
      }
      if (req.method === "PUT" && (req.path === "/" || req.path === "")) {
        if (typeof req.body?.on !== "boolean") {
          res.status(400).json({ error: "on must be true or false" });
          return;
        }
        if (typeof isWindow !== "function" || isWindow(req) !== true) {
          res.status(403).json({ error: "window_only", message: "This can only be changed in the Agent OS window." });
          return;
        }
        if (req.body.on === true && isComputerTaskWorking()) {
          res.status(409).json(computerTaskLockBody());
          return;
        }
        const answer = req.body.on ? await alwaysReady.enable() : await alwaysReady.disable();
        if (answer.ok === false) {
          res.status(502).json({ error: "mac_refused", message: answer.message });
          return;
        }
        const { ok: _ok, message: _message, ...status } = answer;
        res.json(status);
        return;
      }
      res.status(404).end();
    } catch (error) {
      next(error);
    }
  };
}
