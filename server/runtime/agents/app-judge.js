// Judges an app or a running program for a "full" task (both helpers): "free", "ask", "never" (fullAppRule in
// tasks/apps.js) or "unknown" (it could not be told what the program is). Shared by the Hermes task runner and the
// OpenClaw screen gate, so the two can never judge differently. A program is known by the app folders in its path
// ("/Applications/Foo.app/Contents/..."): a helper program inside 1Password.app is 1Password.
import { execFile } from "node:child_process";
import path from "node:path";
import { fullAppRule, stricterRule } from "../tasks/apps.js";

export function defaultPsComm(pid) {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "comm=", "-p", String(pid)], { windowsHide: true }, (error, stdout) => {
      resolve(error ? "" : String(stdout).trim());
    });
  });
}

// The strictest rule of every ".app" folder name in the path and of the program's own name -> { rule, name }.
// `name` is the one that caused the rule (what a question to the person should call the app).
export function programRule(comm) {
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

const stricterOf = (a, b) => (stricterRule(a.rule, b.rule) === a.rule ? a : b);

// -> { classify({pid, app}), refused(target), usable(target) }, all async.
//   classify  { rule: "free"|"ask"|"never"|"unknown", name }. A process number (on macOS) is judged by its program's path,
//             and so is a name that the latest list of windows (`getWindows()`: [{pid, app}]) maps to programs. A name
//             alone is judged as written. A number that cannot be read is "unknown", whatever name comes with it; a
//             "never" name is "never" before anything is read.
//   refused   true only when it is certain the target is a "never" app (not knowing is not a violation).
//   usable    true only when it is known AND free (an "ask" app needs the person's Yes first; unknown is no).
// `remember: false` reads the program of a process number every time (a long-running gate: numbers get reused).
export function createAppJudge({ psComm = defaultPsComm, platform = process.platform, getWindows = () => [], remember = true } = {}) {
  const cache = new Map();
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
    const hasPid = pid !== null && pid !== undefined && pid !== "";
    const named = hasName ? { rule: fullAppRule(app), name: app.trim() } : null;
    if (named?.rule === "never") return named;
    if (hasPid && platform === "darwin") {
      const found = await pidRule(pid);
      if (found.rule === "unknown") return found;
      return named ? stricterOf(found, named) : found;
    }
    if (!hasName) return { rule: "unknown", name: "" };
    // A translated name: the latest list of windows says which programs carry it.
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
