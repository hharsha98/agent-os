// "Show the work": bring the app a helper is using to the front, so the person can watch it. Used by both task runners and by the
// screen gate (macOS only; everywhere else every function here quietly does nothing).
//
// Why: Hermes and OpenClaw drive app windows in the background on purpose, so without this the person sees nothing until the
// answer is back. A background program can't raise a window by itself on newer macOS, but `open -a <app>` can.
//
// Safety rules kept here:
//   - the app is found from the PROCESS NUMBER the checks already approved, never from a name the model wrote;
//   - only an absolute path of a ".app" folder is used (the outermost one in the program's path), else nothing happens;
//   - a failing or slow `open` (1.5 s at most) never fails, blocks or changes the verdict of a step;
//   - an app is raised once per change of app: when the person clicks another window meanwhile, nobody fights them.
//   - closing (after a task that is done): only an app the task itself opened, only politely (`terminate`, never a force), by the path of
//     its ".app" folder given as an argument and never pasted into the program text, and only when a process of it really runs.
// The caller has already said Yes to the step (the "never" and "ask" rules ran first). This file never decides that.
import { execFile } from "node:child_process";
import { defaultPsComm } from "./app-judge.js";
import { defaultProcessList } from "./screen-guards.js";

export const OPEN_LIMIT_MS = 1500;
export const SETTLE_MS = 250;

// The outermost ".app" folder of a program's path ("/Applications/Foo.app/Contents/MacOS/Foo" -> "/Applications/Foo.app"), or null
// when the path is not absolute, has no ".app" folder, or looks odd (control characters, ".." parts).
export function bundleOf(comm) {
  const text = String(comm ?? "").trim();
  if (!text.startsWith("/") || /[\u0000-\u001f\u007f]/.test(text)) return null;
  const found = /^(\/.*?\.app)(?:\/|$)/.exec(text);
  if (!found) return null;
  const bundle = found[1];
  if (bundle.split("/").includes("..")) return null;
  return bundle;
}

// Runs `open -a <bundle>` and never throws. It gives up after `limitMs` (the program is ended, the answer is ignored).
function defaultOpen(bundle, limitMs) {
  return new Promise((resolve) => {
    try {
      execFile("/usr/bin/open", ["-a", bundle], { windowsHide: true, timeout: limitMs }, () => resolve());
    } catch {
      resolve();
    }
  });
}

// Waits for `work`, but never longer than `ms`. Never throws.
async function within(work, ms) {
  let timer;
  try {
    await Promise.race([Promise.resolve(work).catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  } catch {
    // never fails a step
  } finally {
    clearTimeout(timer);
  }
}

// -> { raise(pid), last() }
//   raise(pid)  { raised: boolean, bundle: string | null }
//               raised is true only when `open` was started for an app that is not the one raised last.
//   last()      the folder of the app raised last (null: none yet)
// `psComm(pid)` -> the program's path; `open(bundle, limitMs)` runs the real thing. Both are for tests.
export function createRaiser({ platform = process.platform, psComm = defaultPsComm, open = defaultOpen, limitMs = OPEN_LIMIT_MS } = {}) {
  let last = null;
  return {
    last: () => last,
    async raise(pid) {
      if (platform !== "darwin") return { raised: false, bundle: null };
      const number = Number(pid);
      if (!Number.isInteger(number) || number <= 1) return { raised: false, bundle: null };
      let bundle = null;
      try {
        bundle = bundleOf(await psComm(number));
      } catch {
        bundle = null;
      }
      if (!bundle) return { raised: false, bundle: null };
      if (bundle === last) return { raised: false, bundle };
      last = bundle;
      await within(open(bundle, limitMs), limitMs);
      return { raised: true, bundle };
    }
  };
}

// ---- the app in front (for "back to where the person was") -----------------------------------------------------------

// `lsappinfo` is part of macOS, needs no permission and does not start anything. Its answer is lines like `"LSBundlePath"="/Applications/Foo.app"`.
function runLsappinfo(args, run = execFile) {
  return new Promise((resolve) => {
    try {
      run("/usr/bin/lsappinfo", args, { windowsHide: true, timeout: 1500 }, (error, stdout) => resolve(error ? "" : String(stdout)));
    } catch {
      resolve("");
    }
  });
}

// -> { bundle } of the app in front, or null (not a Mac, nothing readable, no ".app" folder).
export async function frontApp({ platform = process.platform, run = execFile } = {}) {
  if (platform !== "darwin") return null;
  const asn = (await runLsappinfo(["front"], run)).trim();
  if (!/^ASN:[0-9a-fx-]+:?$/i.test(asn)) return null;
  const info = await runLsappinfo(["info", "-only", "bundlepath", asn], run);
  const bundle = bundleOf(/"LSBundlePath"="([^"\n]*)"/.exec(info)?.[1]);
  return bundle ? { bundle } : null;
}

// Brings `bundle` back to the front. Never throws; true when `open` was started.
export async function bringBack(bundle, { platform = process.platform, open = defaultOpen, limitMs = OPEN_LIMIT_MS } = {}) {
  if (platform !== "darwin" || !bundleOf(bundle)) return false;
  await within(open(bundle, limitMs), limitMs);
  return true;
}

// ---- the process number of an app that Hermes only NAMED --------------------------------------------------------------
// Hermes's answers name the app ("capture ... app=Calculator") but carry no process number. This finds it from the list of windows
// (names and numbers only, never a window title). It decides nothing: the number goes through the same check as any other, and
// that check reads the program's PATH, so a refused app under a harmless name is still refused.

export const appKey = (name) => String(name ?? "").toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");

// Option 0 = also windows that are minimised or on another desktop. Only normal windows (layer 0) taller than 60 points.
const WINDOW_OWNERS = `ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0))) || [];
JSON.stringify(list.filter((w) => w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowBounds.Height > 60).map((w) => ({ pid: w.kCGWindowOwnerPID, owner: w.kCGWindowOwnerName })))`;

// -> [{ pid, owner }] or null.
export function defaultWindowOwners(run = execFile) {
  return new Promise((resolve) => {
    try {
      run("/usr/bin/osascript", ["-l", "JavaScript", "-e", WINDOW_OWNERS], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
        try {
          const list = error ? null : JSON.parse(String(stdout));
          resolve(Array.isArray(list) ? list : null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

// The one process number whose windows carry exactly this app name; null for none, for two different ones, or for an odd name.
export function pidForName(name, owners) {
  const key = appKey(name);
  if (!key || !Array.isArray(owners)) return null;
  const pids = new Set();
  for (const one of owners) {
    if (typeof one?.owner === "string" && appKey(one.owner) === key && Number.isInteger(one.pid) && one.pid > 1) pids.add(one.pid);
  }
  return pids.size === 1 ? [...pids][0] : null;
}

// -> { find(name) } -> a process number or null. Remembers name -> number for the task, but looks again when the number is no
// longer that program (the app was closed and the number given to another). `owners()` and `psComm(pid)` are for tests.
export function createPidFinder({ platform = process.platform, owners = defaultWindowOwners, psComm = defaultPsComm } = {}) {
  const known = new Map(); // app key -> { pid, bundle }
  return {
    async find(name) {
      if (platform !== "darwin") return null;
      const key = appKey(name);
      if (!key) return null;
      try {
        const old = known.get(key);
        if (old) {
          const now = bundleOf(await psComm(old.pid));
          if (now && now === old.bundle) return old.pid;
          known.delete(key);
        }
        const pid = pidForName(name, await owners());
        if (!pid) return null;
        const bundle = bundleOf(await psComm(pid));
        if (!bundle) return null;
        known.set(key, { pid, bundle });
        return pid;
      } catch {
        return null;
      }
    }
  };
}

// ---- "Leave open: yes" ----------------------------------------------------------------------------------------------------

export const LEAVE_OPEN_LINE = "Leave open: yes";
export const LEAVE_OPEN_SENTENCE = `Agent OS closes the apps you opened when the task is over. Only when the result itself is meant to stay on the screen (music or a video that plays on, a page or document the person wants to read now, or they said to leave it open; opening an app to do a job in it is not such a case), make the very last line of your answer exactly: ${LEAVE_OPEN_LINE}`;

// The answer without its last line when that line is exactly "Leave open: yes" (any case, spaces around it ignored) -> { text, leaveOpen }.
export function splitLeaveOpen(text) {
  const whole = String(text ?? "");
  const lines = whole.replace(/\s+$/, "").split("\n");
  if (lines.length === 0 || !/^\s*leave open:\s*yes\s*$/i.test(lines[lines.length - 1])) return { text: whole, leaveOpen: false };
  lines.pop();
  return { text: lines.join("\n").replace(/\s+$/, ""), leaveOpen: true };
}

// ---- closing an app the task opened ---------------------------------------------------------------------------------

// The ".app" folders that run now, from the process list (paths only) -> Set, or null when the list could not be read.
export async function runningBundles({ platform = process.platform, list = defaultProcessList } = {}) {
  if (platform !== "darwin") return null;
  try {
    const rows = await list();
    if (!Array.isArray(rows)) return null;
    const found = new Set();
    for (const row of rows) {
      const bundle = bundleOf(String(row?.command ?? ""));
      if (bundle) found.add(bundle);
    }
    return found;
  } catch {
    return null;
  }
}

// The program for `osascript -l JavaScript`: the path comes in as an argument. `terminate` asks politely: an app with unsaved work asks
// the person itself. Never forceTerminate, never kill, and no "tell application" (that would ask for a permission).
export const QUIT_SCRIPT = `ObjC.import("AppKit");
function run(argv) {
  var path = String(argv[0] || "");
  var apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  var asked = 0;
  for (var i = 0; i < Number(apps.count); i++) {
    var app = apps.objectAtIndex(i);
    if (app.bundleURL && String(ObjC.unwrap(app.bundleURL.path)) === path) { app.terminate; asked += 1; }
  }
  return String(asked);
}`;

// Asks the app to quit. true when the request was sent. Not on a Mac, not for a path that is no ".app" folder, and not when no process of it runs: false.
export async function quitApp(bundle, { platform = process.platform, run = execFile, list = defaultProcessList, limitMs = OPEN_LIMIT_MS } = {}) {
  if (platform !== "darwin" || bundleOf(bundle) !== bundle) return false;
  const running = await runningBundles({ platform, list });
  if (!running || !running.has(bundle)) return false;
  await within(
    new Promise((resolve) => {
      try {
        run("/usr/bin/osascript", ["-l", "JavaScript", "-e", QUIT_SCRIPT, bundle], { windowsHide: true, timeout: limitMs }, () => resolve());
      } catch {
        resolve();
      }
    }),
    limitMs
  );
  return true;
}
