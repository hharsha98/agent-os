// A brake for a helper with full access: places that hold keys, passwords or Agent OS's own data.
//
// Hermes's own file tools already refuse Hermes's credential files and any project .env, but they do not refuse ~/.ssh,
// ~/.aws, keychains or Agent OS's data. This looks at a tool's arguments when the tool starts and names such a place.
//
// It is a BRAKE, NOT A LOCK: the event arrives as the tool starts, text is only searched (a script can build a path in
// pieces, or reach it through a link), and a program that was already running is not looked at. It stops the plain and the
// honest-mistake cases; it is not what keeps secrets safe.
import { lstatSync, readdirSync, statSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

const PATH_TOOLS = new Set(["read_file", "write_file", "patch", "search_files", "vision_analyze"]);
const TEXT_TOOLS = new Set(["terminal", "execute_code", "process_manage"]);

// Places under the home folder. `except` lists names inside a folder that are fine to read.
const HOME_PLACES = [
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

const NOT_SECRET_ENV = /^\.env\.(?:example|sample|template)$/i;

// A file whose own name says it holds secrets, wherever it is.
function secretFileName(base) {
  const name = base.toLowerCase();
  if (name === ".env" || (name.startsWith(".env.") && !NOT_SECRET_ENV.test(name))) return ".env file";
  if (name.endsWith(".kdbx")) return "a password database";
  if (name === "logins.json" || name === "key4.db") return "browser logins";
  return "";
}

// Browser profile files: only under a folder where profiles live, so a file called "cookies" on the Desktop is not stopped.
function browserProfileFile(abs, base) {
  const name = base.toLowerCase();
  if (name !== "login data" && name !== "cookies") return "";
  return /\/(library|\.config|\.mozilla|appdata)\//i.test(abs) ? "browser logins" : "";
}

function cleanHome(home) {
  return path.resolve(String(home || "/")).replace(/\/+$/, "");
}

// ~ , $HOME and ${HOME} at the start, a relative path from `cwd`, ".." and "." resolved. Case is left for the compare.
export function resolvePlace(raw, { home, cwd }) {
  let text = String(raw ?? "").trim();
  if (!text || text.includes("\0")) return "";
  if (/^file:\/\//i.test(text)) text = decodeURIComponent(text.slice(7));
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return ""; // a web address is not a place on this computer
  text = text.replace(/^(?:\$\{HOME\}|\$HOME)(?=\/|$)/, home).replace(/^~(?=\/|$)/, home);
  return path.resolve(path.isAbsolute(text) ? "/" : String(cwd || home), text);
}

function insideOrSame(abs, folder) {
  return abs === folder || abs.startsWith(`${folder}/`);
}

// A temp root has two spellings on a Mac (/var and /private/var, /tmp and /private/tmp, /etc and /private/etc): both count.
function spellings(place) {
  const out = new Set([place]);
  if (/^\/private\/(?:var|tmp|etc)(?:\/|$)/.test(place)) out.add(place.slice("/private".length));
  else if (/^\/(?:var|tmp|etc)(?:\/|$)/.test(place)) out.add(`/private${place}`);
  return out;
}

const UNRESOLVED = "a place that could not be checked";

// ---- one budget for a whole secretPlace call ----------------------------------------------------------------------------
// secretPlace runs inside the runner, which has to react to Stop within half a second, so it must never be slow, however long or
// strange a command is. Every look at the file system (lstat, stat, realpath, readlink, readdir) counts against ONE budget for the
// whole call, covering every loop (cd, words, patterns, links): at most 400 looks, about 200 ms, and at most 64 KB of text. The
// time counts only after the first 40 looks: on a busy computer one look can take long, and a plain `ls` must never be stopped for it.
// What was looked at once is remembered for the call, so an ordinary long command (a 30 KB heredoc, 60 cd's) stays cheap and a
// repeated folder costs nothing. Used up = a hit named "a place that could not be checked".
export const MAX_LOOKS = 400;
export const MAX_MS = 200;
const FREE_LOOKS = 40;
export const MAX_TEXT_CHARS = 65536;
const OUT_OF_BUDGET = Symbol("out of budget");
let budget = null; // set while a secretPlace call runs (it is synchronous, so there is never more than one)

function look(kind, abs, fn) {
  if (!budget) return fn(abs);
  const key = `${kind}\0${abs}`;
  const seen = budget.cache.get(key);
  if (seen) {
    if (seen.error) throw seen.error;
    return seen.value;
  }
  if (budget.out || (budget.looks += 1) > MAX_LOOKS || (budget.looks > FREE_LOOKS && performance.now() - budget.start > MAX_MS)) {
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
const spent = () => budget?.out === true;

// The real place of a path, links followed. A part that does not exist yet (a file about to be written) is kept as it is
// after the nearest part that does; a link that points nowhere is followed to where it points. null = it could not be
// resolved for another reason than "does not exist" (a loop of links, no permission): the caller treats that as a hit.
function realNearest(abs, depth = 0) {
  if (depth > 40) return null;
  let current = abs;
  const rest = [];
  for (;;) {
    try {
      return path.join(look("real", current, realpathSync), ...rest.reverse());
    } catch (error) {
      if (error === OUT_OF_BUDGET) return null;
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return null;
      try {
        if (look("lstat", current, lstatSync).isSymbolicLink()) {
          const target = path.resolve(path.dirname(current), look("link", current, readlinkSync));
          return realNearest(path.join(target, ...rest.reverse()), depth + 1);
        }
      } catch {
        // not a link, or gone: go up one part
      }
      const parent = path.dirname(current);
      if (parent === current) return abs;
      rest.push(path.basename(current));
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

// One absolute place -> its name, or "".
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
  return secretFileName(path.basename(abs)) || browserProfileFile(abs, path.basename(abs));
}

// One path as written -> the place's name, or "". Judged as written, and again where its links lead.
function placeOfPath(raw, ctx, cwd = ctx.cwd) {
  const abs = resolvePlace(raw, { home: ctx.home, cwd });
  if (!abs) return "";
  const written = placeOfAbs(abs, ctx);
  if (written) return written;
  const real = realNearest(abs);
  if (real === null) return UNRESOLVED;
  return real === abs ? "" : placeOfAbs(real, ctx);
}

// Every string in the arguments that could be a path, from the keys that name one.
function pathStrings(args) {
  const found = [];
  const walk = (value, key, depth) => {
    if (depth > 3 || value == null) return;
    if (typeof value === "string") {
      if (/path|file|dir|folder|image|source|target|name/i.test(key) && value.length < 1000 && !value.includes("\n")) found.push(value);
      return;
    }
    if (Array.isArray(value)) value.forEach((item) => walk(item, key, depth + 1));
    else if (typeof value === "object") Object.entries(value).forEach(([k, v]) => walk(v, k, depth + 1));
  };
  walk(args, "", 0);
  // A patch can name its files inside its own text.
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

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BOUNDARY = "(?![\\w.-])";
const TAIL = "(\\/[^\\s\"'`;|&)<>]*)?";

// ---- command and program text -------------------------------------------------------------------------------------
// Quotes, back-quotes and backslashes inside a path are dropped (so ~/".ssh"/id_rsa and Path.home()/".ssh" read as plain
// spellings), and $HOME, ${HOME} and $USER are filled in.
function plainText(text, ctx) {
  return text
    .replace(/["'`\\]/g, "")
    .replace(/\$\{?HOME\}?/g, ctx.home)
    .replace(/\$\{?USER\}?/g, path.basename(ctx.home));
}

// A folder or file name counts when it comes after a start, a space, a slash, "=", "(" or ",", and is not the beginning
// of a longer name (so .sshrc, my.ssh.md, .awsome and docs/ssh.md are not hits).
const AFTER = "(?:^|[\\s/=(,])";

// The job's own folder, written out in full, is taken out of a text before the data-folder rule looks at it, but only when
// what follows it stays inside (a "/" and a rest without "..", or the end of the word). So `cat <own>/a.txt` passes, and
// `<own>/../x`, `<own>2/x` and another run's folder do not.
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
  // A hidden folder named with a wildcard, straight under home (~/.s*/id_ed25519, ~/.*/x): it could be any of them.
  if (new RegExp(`(?:~|${escapeRegex(ctx.home)})/\\.[^\\s/]*[*?\\[{][^\\s/]*/`).test(text)) return "a wildcard over hidden folders in your home";
  // Agent OS's data folder: by its full place, and by its folder name when that is a hidden folder (or Hermes's own).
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
  const names = new Set([".hermes-agent-os"]);
  const own = path.basename(ctx.agentOs || "");
  if (own.startsWith(".")) names.add(own.toLowerCase());
  for (const name of names) {
    if (new RegExp(`${AFTER}${escapeRegex(name)}${BOUNDARY}`, "i").test(textData)) return "Agent OS's data folder";
  }
  if (/\bsecurity\s+(?:find-[a-z-]*password|dump-keychain|export)\b/i.test(text)) return "the keychain";
  // Names that are secret wherever they are written: .env (not the example files), password databases, browser logins.
  for (const match of text.matchAll(/(?:^|[\s"'`=:/(,])(\.env(?:\.[\w.-]+)?)(?=$|[\s"'`;|&)/<>,])/gi)) {
    if (!NOT_SECRET_ENV.test(match[1])) return ".env file";
  }
  if (/\.kdbx(?![\w])/i.test(text)) return "a password database";
  if (/(?:^|[\s"'`/(,])(?:logins\.json|key4\.db)(?![\w])/i.test(text)) return "browser logins";
  if (/Login Data(?![\w])/.test(raw)) return "browser logins";
  // A browser's cookie file: "Cookies" only as a path segment under a browser's profile folder, never as a plain word.
  if (/(?:\/(?:Default|Profile \d+|Network)\/(?:Network\/)?Cookies|(?:chrome|chromium|brave|edge|vivaldi|opera|arc)[^\n]*\/Cookies)(?![\w-])/i.test(text)) return "browser logins";
  if (/(?:^|\/)cookies\.sqlite(?![\w])/i.test(text)) return "browser logins";
  return "";
}

// ---- searches that would walk into everything under the home folder ------------------------------------------------
const WHOLE_HOME = "your whole home folder";

// Is this path the home folder itself or a folder above it?
function homeOrAbove(token, ctx, cwd) {
  const cleaned = token.replace(/\/+\*?$/, "").replace(/\/\*$/, "") || (token.startsWith("/") ? "/" : token);
  const abs = resolvePlace(cleaned, { home: ctx.home, cwd });
  if (!abs) return false;
  return abs === "/" || abs === ctx.home || ctx.home.startsWith(`${abs}/`);
}

const RECURSIVE_FLAG = /^-[a-zA-Z]*[rRa][a-zA-Z]*$/;

// Which of a command's words are paths, and does the command read them all the way down?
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
      // The mode is the first word, with or without a dash: x (extract) and t (list) do not read the folder down.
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
      // Listing alone is fine; a list handed on to xargs is read.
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
    const verb = path.basename(words[0]);
    const rest = words.slice(1);
    if (verb === "cd") {
      const target = rest.find((w) => !w.startsWith("-"));
      cwd = target ? resolvePlace(target, { home: ctx.home, cwd }) || cwd : ctx.home;
      continue;
    }
    if (!walksDown(verb, rest, text)) continue;
    const args = rest.filter((w) => !w.startsWith("-"));
    // grep and rg given only a pattern search "." ; the first word is the pattern, so it is not a path.
    const candidates = verb === "grep" || verb === "egrep" || verb === "fgrep" || verb === "rg" || verb === "ag" || verb === "ack" ? args.slice(1) : args;
    const paths = (verb === "rg" || verb === "grep" || verb === "egrep" || verb === "fgrep" || verb === "ag" || verb === "ack") && !candidates.length ? ["."] : candidates;
    if (paths.some((word) => homeOrAbove(word, ctx, cwd))) return WHOLE_HOME;
  }
  return "";
}

// The paths written out in a command's or program's text (words with a "/" in them), judged where they lead from the
// workdir (or the own folder, or where the job runs): ".." and links are followed, so a way out is seen.
function isLink(abs) {
  try {
    return look("lstat", abs, lstatSync).isSymbolicLink();
  } catch {
    return false;
  }
}
const WORKDIR_KEYS = ["workdir", "cwd", "working_dir", "working_directory", "workdirectory"];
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

// A path written relative to the folder a command works in. Judged like any path, with one allowance: a name that does
// not exist directly next to the own folder is not a hit (an import such as '../lib' written into a file). Anything that
// exists, or lies further out, is. Links are followed as ever.
function relativePlace(word, ctx, base) {
  const abs = resolvePlace(word, { home: ctx.home, cwd: base });
  if (!abs) return "";
  const written = placeOfAbs(abs, ctx);
  if (written) {
    const nextToOwn = ctx.ownDir && written === "Agent OS's data folder" && path.dirname(abs) === path.dirname(ctx.ownDir) && !exists(abs);
    return nextToOwn ? "" : written;
  }
  const real = realNearest(abs);
  if (real === null) return UNRESOLVED;
  return real === abs ? "" : placeOfAbs(real, ctx);
}

// The links in the folder a wildcard word reaches (at most 100 entries looked at) -> the first secret place one of them leads to, or "".
function wildcardLinks(word, base, ctx) {
  const cut = word.lastIndexOf("/");
  const folderPart = cut < 0 ? "." : word.slice(0, cut) || "/";
  if (/[*?[]/.test(folderPart)) return ""; // a wildcard in the folder part itself is another matter (the text patterns look at it)
  const folder = resolvePlace(folderPart, { home: ctx.home, cwd: base });
  if (!folder) return "";
  let links; // only a link can lead somewhere else, so ordinary files do not count towards the limit
  try {
    links = look("dir", folder, (abs) => readdirSync(abs, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name));
  } catch {
    return "";
  }
  for (const name of links.slice(0, 100)) {
    const hit = placeOfPath(path.join(folder, name), ctx, base);
    if (hit) return hit;
  }
  // Stopped at the limit without a hit: that is "not sure", the careful answer, never "fine".
  return links.length > 100 ? UNRESOLVED : "";
}

// Walks the command in order and follows each `cd` (also pushd/popd) the way a shell does: the base for what comes after it
// moves, but not out of ( ), a pipe or a background job, and not when the folder does not exist (then only what follows with
// && is judged from there). The target of a cd is itself judged as a place. A target that cannot be worked out ($VAR,
// "cd -", $(...)) leaves the base unknown: then a relative path counts only when it leads to a file from the last known base
// (the plain text patterns have already looked at it).
function pathsInText(raw, ctx, startBase) {
  let base = startBase;
  let known = true;
  let looked = 0;
  let list = { base, known }; // where the current "a && b || c" began
  let failed = null; // the base before a cd into a folder that does not exist
  const parens = [];
  const pushed = [];
  const parts = plainText(raw, ctx).split(/(&&|\|\||[;|\n()]|(?<![<>&])&(?![>&]))/);
  for (let at = 0; at < parts.length; at += 2) {
    if (spent()) return UNRESOLVED; // the budget is used up: nothing more is looked at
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
      if (before === "|" || after === "|") continue; // a cd in a pipe moves nothing else
      if (words[0] === "pushd") pushed.push(old);
      ({ base, known } = next);
      if (known && !exists(base)) failed = failed || old;
      continue;
    }
    for (let word of words) {
      if (spent()) return UNRESOLVED;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word) || word.includes("$")) continue;
      // A wildcard (cat *, cat ./*.txt, cat ?nnocent): every link in that folder is judged, so a link that leads out of the own folder
      // to a secret place is a hit even though the name is never written. Only the last part may hold the wildcard.
      if (/[*?]/.test(word) && !/^-/.test(word)) {
        const hit = wildcardLinks(word, base, ctx);
        if (hit) return hit;
        continue;
      }
      const absolute = word.startsWith("/") || word.startsWith("~");
      if (!absolute && !known && !isFile(path.resolve(base, word))) continue;
      if (!word.includes("/")) {
        // A bare name counts only when it is a link in the folder the command runs in (cat key-link).
        if (!word || word.startsWith("-") || (looked += 1) > 200 || !isLink(path.resolve(base, word))) continue;
        const hit = placeOfPath(word, ctx, base);
        if (hit) return hit;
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

// Does this tool call name a place that holds keys or passwords? -> its plain name, or "".
// `home` is the person's home folder, `agentOsHome` Agent OS's data folder, `cwd` where relative paths start, `ownDir` the
// job's own folder (inside the data folder for a Hermes task): it, and only it, is not a hit for the data-folder rule.
export function secretPlace(toolName, args, options = {}) {
  const own = !budget;
  if (own) budget = { looks: 0, start: performance.now(), out: false, cache: new Map(), chars: 0 };
  try {
    const hit = secretPlaceInner(toolName, args, options);
    // A hit that was found is the answer; a call that ran out of budget without one is "could not be checked".
    return hit || (budget.out ? UNRESOLVED : "");
  } finally {
    if (own) budget = null;
  }
}

function secretPlaceInner(toolName, args, { home, agentOsHome = "", cwd, ownDir = "" } = {}) {
  const name = String(toolName ?? "").replace(/^mcp__/, "");
  const homeClean = cleanHome(home);
  const agentOs = agentOsHome ? cleanHome(agentOsHome) : "";
  const own = ownDir ? path.resolve(String(ownDir)) : "";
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
    // Hermes's wrapper names the real tool and its arguments.
    const calls = [args, ...(Array.isArray(args?.calls) ? args.calls : [])];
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
    // A search that starts at the home folder or above (or names no start, so begins where it runs) walks into everything.
    if (name === "search_files") {
      const start = ["path", "directory", "dir", "root", "folder"].map((key) => args?.[key]).find((value) => typeof value === "string" && value.trim());
      if (start === undefined ? homeOrAbove(".", ctx, ctx.cwd) : homeOrAbove(start.trim(), ctx, ctx.cwd)) return WHOLE_HOME;
    }
    return "";
  }
  if (TEXT_TOOLS.has(name)) {
    // At most 64 KB of text is looked at: more than that cannot be checked in time.
    if (allStrings(args).reduce((sum, text) => sum + text.length, 0) > MAX_TEXT_CHARS) return UNRESOLVED;
    for (const text of allStrings(args)) {
      const hit = placeInText(text, ctx);
      if (hit) return hit;
    }
    // Where the command runs, and the paths it writes out, judged with ".." and links followed.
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
