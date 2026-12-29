// The plug-in program starts Agent OS by itself (only when a server bundle lies next to it, in `app/`).
//
// When a tool call finds no answering Agent OS, this starts one in the background and the call goes on. It never runs for
// "initialize", "ping" or "tools/list" (stdio.mjs only asks for it inside a tool call), and a program with no `app/` next to
// it never gets here at all, so everything behaves exactly as before for the desktop app and for `npm start`.
//
// The rules, in the order they matter:
//   - ONE server only. A lock file in the data folder is made with "wx" (it must not exist yet) and holds the pid and the
//     time. Whoever has it starts the server; everybody else just waits for the connection file to answer. A lock of a dead
//     process, or older than 60 seconds, is taken over; two programs taking over at once are sorted out by a second tiny lock.
//   - The server runs from a PRIVATE COPY of `app/` in <data folder>/plugin-app/<version>-<hash>/. A plug-in update (or an
//     uninstall) replaces or removes the plug-in's folder while the old server still serves its page; the copy is not touched.
//     Copies no process uses any more are removed.
//   - The child is detached (its own process group), has no input and no output of its own: what it says goes to a private
//     log file (0600, kept small). Its environment is clean: no secret of the calling program travels into it.
//   - A server of an older version that the plug-in started, and that is not busy, is ended and replaced. A busy one, and the
//     desktop app, are used as they are.
// Nothing in here ever writes to standard output.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const LOCK_NAME = "plugin-start.lock";
export const APP_COPIES_DIR = "plugin-app";
export const LOG_NAME = "plugin-server.log";
export const LOCK_STALE_MS = 60000;
export const START_WAIT_MS = 30000;
export const LOG_CAP_BYTES = 256 * 1024;
export const SERVER_META = "agent-os/server";
// "Always ready": how long the login starter watches the server it started for an early crash before it leaves.
export const ALWAYS_READY_SETTLE_MS = 3000;

const TAKEOVER_STALE_MS = 10000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// -> the folder `app` next to the program, or null when there is none (then nothing here is used).
export function appFolderNextTo(moduleFile) {
  if (!moduleFile) return null;
  const dir = path.join(path.dirname(moduleFile), "app");
  try {
    if (statSync(path.join(dir, "server.mjs")).isFile()) return dir;
  } catch {
    // no server bundle here
  }
  return null;
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

// A short hash of every file's name and bytes: the copy's folder name changes whenever anything in `app/` does.
export async function hashFolder(dir) {
  const hash = crypto.createHash("sha256");
  for (const file of await listFiles(dir)) {
    hash.update(`${file}\0`);
    hash.update(await fs.readFile(path.join(dir, file)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

export async function readBundleVersion(appDir) {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(appDir, "bundle.json"), "utf8"));
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// "0.4.3" < "0.4.10": numbers, not text. Anything that is not a plain version counts as 0.
export function versionLess(a, b) {
  const parts = (text) => String(text).split(/[.-]/).slice(0, 3).map((n) => (/^\d+$/.test(n) ? Number(n) : 0));
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  }
  return false;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// Is this process really a server that runs from `dir`? After a crash the number in `.pid` may belong to another program.
function runsFrom(pid, dir, platform) {
  if (!pidAlive(pid)) return Promise.resolve(false);
  if (platform === "win32") return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], { timeout: 5000 }, (error, stdout) => resolve(error ? pidAlive(pid) : String(stdout).includes(dir)));
  });
}

// Has a server this plug-in started survived, although it does not answer (still starting, or its connection is off)?
export async function aliveCopy({ home, platform = process.platform }) {
  const copies = path.join(home, APP_COPIES_DIR);
  for (const name of await fs.readdir(copies).catch(() => [])) {
    const dir = path.join(copies, name);
    const pid = Number(await fs.readFile(path.join(dir, ".pid"), "utf8").catch(() => ""));
    if (await runsFrom(pid, dir, platform)) return pid;
  }
  return null;
}

// "Let programs on this Mac connect" was switched off by the person: then this program must not get in, and must not start
// anything either. (No settings yet = a new computer: the server switches it on, because the plug-in was installed.)
export async function connectingIsOff(home) {
  try {
    const saved = JSON.parse(await fs.readFile(path.join(home, "config", "mcp-access.json"), "utf8"));
    return Boolean(saved) && typeof saved === "object" && Object.keys(saved).length > 0 && saved.localConnect !== true;
  } catch {
    return false;
  }
}

// ---- the clean environment of the server ------------------------------------------------------------------------

// What the child must not inherit: the same names envWithoutServerSecrets (server/runtime/safety.js) drops, and the
// secrets of the AI programs that may have started this one. (Not imported: this file is bundled into the small program.)
const SECRET_OWN = /^(HERMES_)?AGENT_OS_.*(TOKEN|SECRET|KEY|PASSWORD)/i;
const SECRET_OTHERS = /^(CLAUDE|CODEX|ANTHROPIC_|OPENAI_)/i;
// Names that would change what kind of server it is.
const MODE_NAMES = new Set(["AGENT_OS_PORT", "PORT", "HOST", "AGENT_OS_STDIN_SHUTDOWN", "DEMO_PUBLIC", "HERMES_AGENT_OS_DEMO_PUBLIC", "HERMES_AGENT_OS_REQUIRE_AUTH", "HERMES_AGENT_OS_PUBLIC_MODE", "HERMES_AGENT_OS_HOME", "AGENT_OS_STATIC_DIR", "AGENT_OS_STARTED_BY", "AGENT_OS_PACKAGED", "AGENT_OS_ENV_FILE", "AGENT_OS_PLUGIN_APP", "AGENT_OS_OPEN_PAGE"]);

export function cleanChildEnv({ env, home, copyDir, appDir = null, platform = process.platform, testRun = false }) {
  const clean = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (SECRET_OWN.test(name) || SECRET_OTHERS.test(name) || MODE_NAMES.has(name)) continue;
    clean[name] = value;
  }
  // The person's normal PATH, with the usual system folders added when a program started from the Dock has too short a one.
  if (!testRun && platform !== "win32") {
    const have = String(clean.PATH || "").split(path.delimiter).filter(Boolean);
    const extra = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : [])];
    clean.PATH = [...have, ...extra.filter((dir) => !have.includes(dir))].join(path.delimiter);
  }
  clean.PORT = "0";
  clean.AGENT_OS_PACKAGED = "1";
  clean.AGENT_OS_STARTED_BY = "plugin";
  clean.AGENT_OS_STATIC_DIR = path.join(copyDir, "web");
  clean.AGENT_OS_HOME = home;
  // Where the plug-in's own `app/` is: when that is gone (the plug-in was removed) the server ends once idle.
  if (appDir) clean.AGENT_OS_PLUGIN_APP = appDir;
  // No .env file is read, and no background update check starts: this server only answers handed tasks.
  clean.AGENT_OS_ENV_FILE = platform === "win32" ? path.join(home, "no-env-file") : "/dev/null";
  clean.AGENT_OS_UPDATE_CHECKS = "0";
  return clean;
}

// ---- the private copy of app/ -----------------------------------------------------------------------------------

export async function ensureAppCopy({ appDir, home }) {
  const copies = path.join(home, APP_COPIES_DIR);
  await fs.mkdir(copies, { recursive: true, mode: 0o700 });
  await fs.chmod(copies, 0o700).catch(() => {});
  const name = `${await readBundleVersion(appDir)}-${await hashFolder(appDir)}`;
  const finalDir = path.join(copies, name);
  try {
    if ((await fs.stat(path.join(finalDir, "server.mjs"))).isFile()) return { dir: finalDir, name };
  } catch {
    // not copied yet
  }
  // Written beside and renamed, so nobody ever starts from half a copy.
  const temp = path.join(copies, `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    await fs.cp(appDir, temp, { recursive: true });
    await fs.chmod(temp, 0o700).catch(() => {});
    await fs.rename(temp, finalDir).catch(async (error) => {
      // Somebody else finished the same copy first: theirs is as good.
      if (error?.code !== "ENOTEMPTY" && error?.code !== "EEXIST") throw error;
    });
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
  return { dir: finalDir, name };
}

// Copies no process uses: a folder whose `.pid` names a process that is gone (or has no `.pid`), and old half-made copies.
export async function removeUnusedCopies({ home, keep }) {
  const copies = path.join(home, APP_COPIES_DIR);
  let entries = [];
  try {
    entries = await fs.readdir(copies, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keep) continue;
    const dir = path.join(copies, entry.name);
    try {
      let pid = NaN;
      try {
        pid = Number((await fs.readFile(path.join(dir, ".pid"), "utf8")).trim());
      } catch {
        // no .pid: nobody runs from it
      }
      if (pidAlive(pid)) continue;
      // A copy that is still being written has a fresh time.
      if (entry.name.startsWith(".tmp-") && Date.now() - (await fs.stat(dir)).mtimeMs < 5 * 60 * 1000) continue;
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

// ---- the lock ---------------------------------------------------------------------------------------------------

async function tryCreate(file, content) {
  // On a new computer the data folder is not there yet, and the lock is the first thing written into it.
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const handle = await fs.open(file, "wx", 0o600);
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

async function ageMs(file) {
  try {
    return Date.now() - (await fs.stat(file)).mtimeMs;
  } catch {
    return 0;
  }
}

async function lockIsStale(file) {
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return "gone";
    // Empty or half written: it is only the lock of someone who is writing it now, unless it is old.
    return (await ageMs(file)) > LOCK_STALE_MS;
  }
  return !pidAlive(parsed?.pid) || !(Date.now() - Number(parsed?.time) <= LOCK_STALE_MS);
}

export function createLock(home) {
  const file = path.join(home, LOCK_NAME);
  const takeFile = `${file}.take`;
  const content = () => JSON.stringify({ pid: process.pid, time: Date.now() });
  return {
    file,
    // true: this program now holds the lock.
    async acquire() {
      if (await tryCreate(file, content())) return true;
      const stale = await lockIsStale(file);
      if (stale === "gone") return tryCreate(file, content());
      if (!stale) return false;
      // Taking over: only one program at a time may do it, so two of them cannot each remove the other's NEW lock.
      if (!(await tryCreate(takeFile, content()))) {
        if ((await ageMs(takeFile)) > TAKEOVER_STALE_MS) await fs.rm(takeFile, { force: true });
        return false;
      }
      try {
        const again = await lockIsStale(file);
        if (again === "gone") return tryCreate(file, content());
        if (!again) return false;
        await fs.rm(file, { force: true });
        return await tryCreate(file, content());
      } finally {
        await fs.rm(takeFile, { force: true });
      }
    },
    async release() {
      try {
        const parsed = JSON.parse(await fs.readFile(file, "utf8"));
        if (parsed?.pid === process.pid) await fs.rm(file, { force: true });
      } catch {
        // already gone
      }
    }
  };
}

// ---- the log ------------------------------------------------------------------------------------------------------

async function openLog(home) {
  const file = path.join(home, LOG_NAME);
  // Kept small: a log that has grown is started again.
  try {
    if ((await fs.stat(file)).size > LOG_CAP_BYTES) await fs.rm(file, { force: true });
  } catch {
    // none yet
  }
  const handle = await fs.open(file, "a", 0o600);
  await handle.chmod(0o600).catch(() => {});
  return { handle, file };
}

// ---- the whole thing ----------------------------------------------------------------------------------------------

// `look()` -> { connection, meta } when an Agent OS answers, else null. The caller (stdio.mjs) gives it, so this file
// has no second way to reach the app.
export function createSelfStart({ home, appDir, originDir = appDir, look, nodePath = process.execPath, env = process.env, platform = process.platform, testRun = false, startWaitMs = START_WAIT_MS, offText = "Connecting programs is switched off in Agent OS, so nothing was started.", spawnImpl = spawn, note = () => {} }) {
  const lock = createLock(home);

  const outdated = (state, expected) => state.meta?.startedBy === "plugin" && state.meta.busy === false && typeof state.meta.version === "string" && versionLess(state.meta.version, expected);

  async function retire(state, signal) {
    // The program of the old server is told to end (a normal quit), and given a moment to take its files away.
    const pid = state.connection.pid;
    if (!pidAlive(pid)) return;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
    const until = Date.now() + 10000;
    while (Date.now() < until && !signal?.aborted && pidAlive(pid)) await sleep(100);
  }

  async function startServer(expected, { openPage = false } = {}) {
    // An app folder that already is one of this data folder's private copies is used as it is (the "Always ready" starter
    // may have nothing else left): copying it again would make a second copy under another name.
    const { dir } = path.dirname(appDir) === path.join(home, APP_COPIES_DIR) ? { dir: appDir } : await ensureAppCopy({ appDir, home });
    await removeUnusedCopies({ home, keep: path.basename(dir) });
    const { handle, file: logFile } = await openLog(home);
    let child;
    try {
      child = spawnImpl(nodePath, [path.join(dir, "server.mjs")], {
        cwd: dir,
        detached: true,
        stdio: ["ignore", handle.fd, handle.fd],
        env: { ...cleanChildEnv({ env, home, copyDir: dir, appDir: originDir, platform, testRun }), ...(openPage ? { AGENT_OS_OPEN_PAGE: "1" } : {}) },
        windowsHide: true
      });
    } finally {
      await handle.close();
    }
    // Written here already: until it listens, nobody else may take it for a dead copy or start a second one.
    if (child.pid) await fs.writeFile(path.join(dir, ".pid"), String(child.pid), { mode: 0o600 }).catch(() => {});
    let early = null;
    child.once("error", (error) => {
      early = `it could not be started (${error?.code || "error"})`;
    });
    child.once("exit", (code) => {
      early = `it stopped right after it started (code ${code})`;
    });
    child.unref();
    return { child, logFile, early: () => early, expected };
  }

  // The connection is off, but the person asked for the page (to switch it on again): start a server that opens it itself.
  async function openWhileOff(expected) {
    if (await aliveCopy({ home, platform })) return { ok: false, text: offText };
    if (!(await lock.acquire())) return { ok: false, text: offText };
    try {
      await startServer(expected, { openPage: true });
      return { ok: false, opening: true, text: "Agent OS is opening in the browser. Connecting programs is switched off there; the person can switch it on again under Safety." };
    } catch {
      return { ok: false, text: offText };
    } finally {
      await lock.release();
    }
  }

  // -> { ok: true, connection } | { ok: false, text }
  // `alwaysReady`: the person asked for Agent OS to be there from login on (the starter of "Always ready" calls it). Then a
  // switched-off "Programs on this Mac" does not stop the start (apps with a key use the fixed address), a server of ours
  // that is already alive counts as started, and it returns soon after the start instead of waiting for the connection file.
  async function ensure({ signal, openPage = false, alwaysReady = false } = {}) {
    let state = await look();
    const expected = await readBundleVersion(appDir);
    if (state && !outdated(state, expected)) return { ok: true, connection: state.connection };
    if (!alwaysReady && !state && (await connectingIsOff(home))) return openPage ? openWhileOff(expected) : { ok: false, text: offText };
    const deadline = Date.now() + startWaitMs;
    while (Date.now() < deadline && !signal?.aborted) {
      if (await lock.acquire()) {
        let started = null;
        try {
          state = await look();
          if (state && !outdated(state, expected)) return { ok: true, connection: state.connection };
          if (state) await retire(state, signal);
          // One of ours is alive but does not answer (yet): wait for it. Starting another would leave two running.
          if (await aliveCopy({ home, platform })) {
            if (alwaysReady) return { ok: true, alive: true };
            await sleep(500);
            continue;
          }
          started = await startServer(expected);
          const settleUntil = alwaysReady ? Math.min(deadline, Date.now() + ALWAYS_READY_SETTLE_MS) : deadline;
          while (Date.now() < settleUntil && !signal?.aborted) {
            state = await look();
            if (state && !outdated(state, expected)) return { ok: true, connection: state.connection };
            if (started.early()) {
              note(`the server ${started.early()}`);
              return { ok: false, text: `Agent OS could not be started: ${started.early()}. Ask the person to open the Agent OS app instead.` };
            }
            await sleep(150);
          }
          if (alwaysReady && !started.early()) return { ok: true, started: true };
        } catch (error) {
          note(`could not start the server: ${error?.code || error?.message || error}`);
          return { ok: false, text: "Agent OS could not be started from here. Ask the person to open the Agent OS app instead." };
        } finally {
          await lock.release();
        }
        break;
      }
      // Somebody else is starting it: wait for it to answer, and look again at the lock now and then.
      await sleep(200);
      state = await look();
      if (state && !outdated(state, expected)) return { ok: true, connection: state.connection };
    }
    return { ok: false, text: "Agent OS was started but has not answered yet. Try again in a moment, or ask the person to open the Agent OS app." };
  }

  return { ensure, lock, home, os: os.platform() };
}
