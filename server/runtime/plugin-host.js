// A server that the plug-in started by itself (AGENT_OS_STARTED_BY=plugin, see server/runtime/mcp/self-start.mjs).
// The desktop app and `npm start` never set that, and then none of this runs.
//
// What it does, and the rules it keeps:
//   - "Programs on this Mac" is on from the start, because installing the plug-in was the person's choice. A person who
//     switches it off under Safety keeps it off after a restart (setMcpLocalConnect marks the choice as theirs).
//   - It opens the Agent OS page by itself when a question starts to wait and no page is looking: the normal browser, at a
//     NEW one-time address (local-session.js newOpenPath), never the launch link. If a page IS open, a macOS notification
//     with one fixed sentence (no task text) is shown instead. At most one browser opening a minute.
//   - With "Always ready" on (always-ready.js, read from its files) it never ends for being idle, and a vanished plug-in folder
//     is first checked for an UPDATE (a newer version stands beside it: move over, remove nothing) and must stay gone a few
//     minutes before it counts as removed; then the start files go first. "Gone" also means: Claude Code left the version
//     folder but marked it with an ".orphaned_at" file (after an uninstall or an update), see pluginVersionIsGone.
//   - It ends by itself: after 30 minutes with nothing waiting or working, no run, no live session, no setup job, no open
//     page and no MCP call; and, once idle, when the plug-in folder it came from is gone (uninstalled) or when the connection
//     file now belongs to another Agent OS (the desktop app took over). In the second case it removes what it made first.
//   - The launch token is never printed here (server/index.js prints no login line for it) and never leaves this process.
// Everything that touches the computer (the opener, the notification, the clock, the exit) can be replaced by a test.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { newOpenPath } from "./local-session.js";
import { RUNTIME_VERSION } from "./store.js";

export const WAITING_NOTICE = "A question is waiting in Agent OS";
export const PAGE_WINDOW_MS = 6000;
export const OPEN_EVERY_MS = 60000;
export const EXPLICIT_OPEN_EVERY_MS = 10000;
export const IDLE_MS = 30 * 60 * 1000;
export const TICK_MS = 30000;
// With "Always ready" on: how long the plug-in folder must stay gone (no newer version beside it) before it counts as removed.
export const REMOVAL_GRACE_MS = 3 * 60 * 1000;
// A question is given this long to be answered in the chat pop-up before the page is opened for it.
export const QUESTION_DELAY_MS = 3000;

export const ORPHAN_MARKER = ".orphaned_at";
// Once the plug-in was removed or replaced, a page or a chat call this recent still keeps a gone server alive. Without it a
// chat that is still open could start the server by a tool call and see it end again at the next look.
export const GONE_QUIET_MS = 2 * 60 * 1000;

// Has this plug-in version gone away? `appDir` is <version folder>/server/app. Claude Code does not always delete a removed
// or replaced version: it can leave the folder and put an ".orphaned_at" file in it (only that it exists counts).
// The marker is only looked at in a folder that really is a plug-in version (.claude-plugin/plugin.json), so a source
// checkout or the app itself is never affected.
export function pluginVersionIsGone(appDir) {
  if (!appDir) return false;
  if (!existsSync(path.join(appDir, "server.mjs"))) return true;
  const versionDir = path.dirname(path.dirname(appDir));
  return existsSync(path.join(versionDir, ORPHAN_MARKER)) && existsSync(path.join(versionDir, ".claude-plugin", "plugin.json"));
}

export function isPluginStarted(env = process.env) {
  return env.AGENT_OS_STARTED_BY === "plugin";
}

function isTestRun(env) {
  return env.NODE_ENV === "test" || Boolean(env.NODE_TEST_CONTEXT);
}

// Page and MCP activity, kept at module level so the routes can note it without knowing about the host.
const seen = { page: 0, mcp: 0 };
let current = null;
export function notePageSeen(now = Date.now()) {
  seen.page = now;
}
export function noteMcpCall(now = Date.now()) {
  seen.mcp = now;
}
export function getPluginHost() {
  return current;
}

export function createPluginHost({
  env = process.env,
  platform = process.platform,
  getPort,
  probes = {},
  connectionFilePath = null,
  connectionFile = null,
  now = () => Date.now(),
  run = execFile,
  exit = () => process.kill(process.pid, "SIGTERM"),
  idleMs = IDLE_MS,
  openEveryMs = OPEN_EVERY_MS,
  pageWindowMs = PAGE_WINDOW_MS,
  questionDelayMs = QUESTION_DELAY_MS,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Is the question shown in the chat's own pop-up right now? (The chat-answer module connects the real one later.)
  isShownInChat = () => false,
  // Is the question still waiting for a Yes? Given by the server; without it every question counts as waiting.
  isStillWaiting = async () => true,
  // Registers a listener that is called when a chat pairing is waiting for the page: the page opens at once.
  onPairingWaiting = null,
  // "Always ready" (always-ready.js): { isOn, turnOff, findNewer, remember }. Without it nothing here changes.
  alwaysReady = null,
  removalGraceMs = REMOVAL_GRACE_MS
} = {}) {
  const startedAt = now();
  let lastOpenAt = 0;
  let lastExplicitAt = 0;
  let superseded = false;
  let ending = false;
  let removeCopyOnExit = false;
  let goneSince = 0;
  let originServer = env.AGENT_OS_PLUGIN_APP ? path.join(env.AGENT_OS_PLUGIN_APP, "server.mjs") : null;
  const copyDir = env.AGENT_OS_STATIC_DIR ? path.dirname(path.resolve(env.AGENT_OS_STATIC_DIR)) : null;
  // Only a folder directly inside "plugin-app" is ever removed.
  const ownCopy = copyDir && path.basename(path.dirname(copyDir)) === "plugin-app" ? copyDir : null;

  async function asked(name) {
    try {
      return (await probes[name]?.()) === true;
    } catch {
      return true; // cannot tell: counts as busy
    }
  }

  // Is anything going on that must not be cut off?
  async function busy() {
    for (const name of ["tasks", "runs", "sessions", "setup"]) if (await asked(name)) return true;
    return false;
  }

  function opener(url) {
    if (isTestRun(env)) return env.AGENT_OS_OPEN_COMMAND ? [env.AGENT_OS_OPEN_COMMAND, [url]] : null;
    if (platform === "darwin") return ["/usr/bin/open", [url]];
    if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
    return ["xdg-open", [url]];
  }

  function launch(command) {
    return new Promise((resolve) => {
      if (!command) return resolve(false);
      try {
        const child = run(command[0], command[1], { timeout: 10000, windowsHide: true }, (error) => resolve(!error));
        child?.unref?.();
      } catch {
        resolve(false);
      }
    });
  }

  // Opens the page in the normal browser at a new one-time address. The address is given to the opener and to nobody else.
  async function openPage({ explicit = false } = {}) {
    const t = now();
    if (explicit ? t - lastExplicitAt < EXPLICIT_OPEN_EVERY_MS : t - lastOpenAt < openEveryMs) return { opened: false, reason: "too_soon" };
    const port = Number(getPort());
    if (!Number.isInteger(port) || port <= 0) return { opened: false, reason: "not_listening" };
    const command = opener(`http://127.0.0.1:${port}${newOpenPath()}`);
    if (!command) return { opened: false, reason: "no_opener" };
    lastOpenAt = t;
    if (explicit) lastExplicitAt = t;
    return (await launch(command)) ? { opened: true } : { opened: false, reason: "failed" };
  }

  // The fixed sentence, on a Mac only. Never the task.
  async function notify() {
    const command = isTestRun(env)
      ? env.AGENT_OS_NOTIFY_COMMAND
        ? [env.AGENT_OS_NOTIFY_COMMAND, [WAITING_NOTICE]]
        : null
      : platform === "darwin"
        ? ["/usr/bin/osascript", ["-e", `display notification "${WAITING_NOTICE}" with title "Agent OS"`]]
        : null;
    return launch(command);
  }

  // A question has just started to wait. It gets a few seconds to be answered in the chat; only if it is still waiting
  // and not shown there, the page is opened (or the notification shown).
  async function onQuestion(taskId) {
    if (ending) return;
    await wait(questionDelayMs);
    if (ending) return;
    try {
      if (!(await isStillWaiting(taskId))) return;
      if ((await isShownInChat(taskId)) === true) return;
    } catch {
      // cannot tell: the person is still told
    }
    if (now() - seen.page < pageWindowMs) {
      await notify();
      return;
    }
    await openPage();
  }

  // Why no new task may be taken, or null. A server that has been taken over (or is ending) takes none.
  function refusal() {
    if (superseded || ending) {
      return { error: "agent_os_closing", message: "This Agent OS is closing because another Agent OS took over or nobody needs it any more. Ask again in a moment." };
    }
    return null;
  }

  function connectionIsOthers() {
    if (!connectionFilePath) return false;
    try {
      const parsed = JSON.parse(readFileSync(connectionFilePath(), "utf8"));
      return Number.isInteger(parsed?.pid) && parsed.pid !== process.pid;
    } catch {
      return false; // missing: switched off, not taken over
    }
  }

  async function end({ clean = false } = {}) {
    if (ending) return;
    ending = true;
    if (clean) {
      // The plug-in is gone: take away what this server made, first.
      await connectionFile?.remove?.().catch(() => {});
      removeCopyOnExit = true;
    }
    exit();
  }

  // "Always ready" is on and the plug-in folder is gone: is it really removed? A newer version beside it means it was updated
  // (move over to it, remove nothing). Otherwise it must stay gone for a while, because an update may take the old folder
  // away a moment before the new one is there.
  async function removalIsReal() {
    const newer = alwaysReady.findNewer(path.dirname(originServer));
    if (newer) {
      originServer = path.join(newer, "server.mjs");
      goneSince = 0;
      await alwaysReady.remember(newer).catch(() => {});
      return false;
    }
    if (!goneSince) goneSince = now();
    return now() - goneSince >= removalGraceMs;
  }

  const inUse = (t) => t > 0 && now() - t >= 0 && now() - t < GONE_QUIET_MS;

  // One look: should this server end now?
  async function tick() {
    if (ending) return "ending";
    if (!superseded && connectionIsOthers()) superseded = true;
    const keep = alwaysReady ? await alwaysReady.isOn().catch(() => false) : false;
    let gone = originServer !== null && pluginVersionIsGone(path.dirname(originServer));
    if (gone && keep) gone = await removalIsReal();
    else if (!gone) goneSince = 0;
    if (await busy()) return "busy";
    if (gone && (inUse(seen.page) || inUse(seen.mcp))) return "ok";
    if (gone) {
      // The start files first: nothing may be left that starts a server for a plug-in that is not there.
      if (keep) await alwaysReady.turnOff().catch(() => {});
      await end({ clean: true });
      return "plugin_removed";
    }
    if (superseded) {
      await end();
      return "taken_over";
    }
    const last = Math.max(startedAt, seen.page, seen.mcp);
    if (!keep && now() - last >= idleMs) {
      await end();
      return "idle";
    }
    return "ok";
  }

  // A pairing in the chat needs the page: opened at once (still one-time address, still at most once a minute).
  if (typeof onPairingWaiting === "function") {
    onPairingWaiting(() => {
      if (!ending) void openPage().catch(() => {});
    });
  }

  let timer = null;
  const pidFile = ownCopy ? path.join(ownCopy, ".pid") : null;
  const onExit = () => {
    try {
      if (pidFile) unlinkSync(pidFile);
    } catch {
      // gone already
    }
    if (removeCopyOnExit && ownCopy) {
      try {
        rmSync(ownCopy, { recursive: true, force: true });
        const home = path.dirname(path.dirname(ownCopy));
        const lock = path.join(home, "plugin-start.lock");
        // Only a lock nobody holds any more.
        try {
          const held = JSON.parse(readFileSync(lock, "utf8"));
          if (held?.pid === process.pid) unlinkSync(lock);
          else process.kill(held?.pid, 0);
        } catch (error) {
          if (error?.code === "ESRCH") unlinkSync(lock);
        }
      } catch {
        // best effort
      }
    }
  };

  const host = {
    // What the local key's ping answers (the plug-in's program reads it to decide about an older server).
    async serverMeta() {
      return { version: RUNTIME_VERSION, startedBy: "plugin", busy: await busy() };
    },
    busy,
    openPage,
    notify,
    onQuestion,
    refusal,
    tick,
    isSuperseded: () => superseded,
    start({ setInterval: every = setInterval } = {}) {
      try {
        if (pidFile) writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
      } catch {
        // the copy may be gone
      }
      process.on("exit", onExit);
      // An update may have moved the plug-in since "Always ready" was switched on: the login starter must look at this folder.
      if (alwaysReady && env.AGENT_OS_PLUGIN_APP) void alwaysReady.remember(env.AGENT_OS_PLUGIN_APP).catch(() => {});
      timer = every(() => void tick().catch(() => {}), TICK_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      process.removeListener("exit", onExit);
    }
  };
  current = host;
  return host;
}
