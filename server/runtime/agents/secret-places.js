// A brake for a helper with full access: places that hold keys, passwords or Agent OS's own data.
//
// Hermes's own file tools already refuse Hermes's credential files and any project .env, but they do not refuse ~/.ssh,
// ~/.aws, keychains or Agent OS's data. This looks at a tool's arguments when the tool starts and names such a place.
//
// It is a BRAKE, NOT A LOCK: the event arrives as the tool starts, text is only searched (a script can build a path in
// pieces, or reach it through a link), and a program that was already running is not looked at. It stops the plain and the
// honest-mistake cases; it is not what keeps secrets safe.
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

// One resolved path -> the place's name, or "".
function placeOfPath(raw, ctx) {
  const abs = resolvePlace(raw, ctx);
  if (!abs) return "";
  const low = abs.toLowerCase();
  const home = ctx.homeLow;
  if (ctx.agentOsLow && insideOrSame(low, ctx.agentOsLow)) return "Agent OS's data folder";
  for (const place of HOME_PLACES) {
    const folder = `${home}/${place.rel}`;
    if (!insideOrSame(low, folder)) continue;
    const rest = low.slice(folder.length + 1);
    if (place.except?.includes(rest)) continue;
    return place.name;
  }
  return secretFileName(path.basename(abs)) || browserProfileFile(abs, path.basename(abs));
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

// The places named in a piece of command or program text: only the usual spellings of the home folder are understood.
function placeInText(text, ctx) {
  const homes = ["~", "\\$HOME", "\\$\\{HOME\\}", escapeRegex(ctx.home)].join("|");
  for (const place of HOME_PLACES) {
    const relPattern = place.rel.split("/").map(escapeRegex).join("/");
    const regex = new RegExp(`(?:${homes})/${relPattern}${BOUNDARY}${TAIL}`, "gi");
    for (const match of text.matchAll(regex)) {
      const rest = (match[1] || "").replace(/^\//, "").toLowerCase();
      if (place.except?.includes(rest)) continue;
      return place.name;
    }
  }
  if (ctx.agentOs) {
    const forms = [escapeRegex(ctx.agentOs)];
    if (ctx.agentOs.startsWith(`${ctx.home}/`)) {
      const rel = escapeRegex(ctx.agentOs.slice(ctx.home.length + 1));
      forms.push(`(?:~|\\$HOME|\\$\\{HOME\\})/${rel}`);
    }
    if (new RegExp(`(?:${forms.join("|")})${BOUNDARY}`, "i").test(text)) return "Agent OS's data folder";
  }
  if (/\bsecurity\s+(?:find-[a-z-]*password|dump-keychain)\b/i.test(text)) return "the keychain";
  // Names that are secret wherever they are written: .env (not the example files), password databases, browser logins.
  for (const match of text.matchAll(/(?:^|[\s"'`=:/])(\.env(?:\.[\w.-]+)?)(?=$|[\s"'`;|&)/<>])/gi)) {
    if (!NOT_SECRET_ENV.test(match[1])) return ".env file";
  }
  if (/\.kdbx(?![\w])/i.test(text)) return "a password database";
  if (/(?:^|[\s"'`/])(?:logins\.json|key4\.db)(?![\w])/i.test(text)) return "browser logins";
  if (/Login Data(?![\w])/.test(text)) return "browser logins";
  return "";
}

// Does this tool call name a place that holds keys or passwords? -> its plain name, or "".
// `home` is the person's home folder, `agentOsHome` Agent OS's data folder, `cwd` where relative paths start.
export function secretPlace(toolName, args, { home, agentOsHome = "", cwd } = {}) {
  const name = String(toolName ?? "").replace(/^mcp__/, "");
  const homeClean = cleanHome(home);
  const agentOs = agentOsHome ? cleanHome(agentOsHome) : "";
  const ctx = { home: homeClean, homeLow: homeClean.toLowerCase(), agentOs, agentOsLow: agentOs.toLowerCase(), cwd: cwd || homeClean };
  if (name === "tool_call") {
    // Hermes's wrapper names the real tool and its arguments.
    const calls = [args, ...(Array.isArray(args?.calls) ? args.calls : [])];
    for (const call of calls) {
      const inner = call?.arguments ?? call?.args ?? call?.parameters ?? {};
      if (typeof call?.name !== "string") continue;
      const hit = secretPlace(call.name, typeof inner === "string" ? safeJson(inner) : inner, { home, agentOsHome, cwd });
      if (hit) return hit;
    }
    return "";
  }
  if (PATH_TOOLS.has(name)) {
    for (const raw of pathStrings(args)) {
      const hit = placeOfPath(raw, ctx);
      if (hit) return hit;
    }
    return "";
  }
  if (TEXT_TOOLS.has(name)) {
    for (const text of allStrings(args)) {
      const hit = placeInText(text, ctx);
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
