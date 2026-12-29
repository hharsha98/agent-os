// The apps a "computer" task may name. Agent OS opens them itself after the person's Yes, because Hermes has no
// "open an app" action. So a name from a connected app is never used as a path: it must look like a plain app name,
// and it must match a real "<name>.app" in one of the four usual folders. The real folder entry is what is used.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const NAME_PATTERN = /^[A-Za-z0-9 .&+()-]{1,60}$/;

export function defaultAppFolders() {
  return ["/System/Applications", "/System/Applications/Utilities", "/Applications", path.join(os.homedir(), "Applications")];
}

// "Safari.app" and "Safari" mean the same app. Spaces at the ends do not count.
export function cleanAppName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim().replace(/\.app$/i, "").trim();
  if (!NAME_PATTERN.test(trimmed)) return null;
  if (trimmed.startsWith(".") || trimmed.startsWith("-")) return null;
  return trimmed;
}

// Spelling does not matter: case, spaces, dots and dashes are squeezed out before comparing.
function squeeze(name) {
  return String(name).toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");
}

const REFUSED_EXACT = new Set(
  [
    "Terminal", "iTerm", "iTerm2", "Warp", "Ghostty", "kitty", "Alacritty", "WezTerm", "Hyper",
    "Script Editor", "Automator", "Shortcuts",
    "System Settings", "System Preferences",
    "Keychain Access", "Passwords", "Bitwarden", "Dashlane", "LastPass",
    // Apps that hold a terminal or run commands for an AI: a helper in one of them could run anything.
    "Visual Studio Code", "Visual Studio Code - Insiders", "VSCodium", "Windsurf", "Zed", "Xcode", "ChatGPT", "Tabby", "Rio",
    "Termius", "Activity Monitor", "Grok Bot", "Grok Build",
    // Editors with a terminal, and more password apps (the same names as the full task's terminal group and "never" list below).
    "Antigravity", "Nova", "TextMate", "Eclipse", "Fleet", "Rider", "Enpass", "NordPass", "Proton Pass", "Strongbox", "RoboForm", "Keeper Password Manager"
  ].map(squeeze)
);
// "Claude", "Cursor", "Codex" and the rest also with a suffix ("Cursor Nightly", "Xcode-beta"). Not "ChatGPT": its browser, "ChatGPT Atlas", is allowed.
const REFUSED_PREFIX = [
  "1password", "keepass", "agentos", "claude", "cursor", "codex", "hermes", "openclaw", "xcode",
  "intellijidea", "pycharm", "webstorm", "goland", "clion", "rubymine", "phpstorm", "datagrip", "androidstudio", "sublimetext", "eclipse", "windsurf", "antigravity"
];

// True when a helper must never control this app, even when the person is asked. Checked on the name given AND on
// the real name found on disk, so another spelling or a trailing ".app" cannot get past it.
export function appRefused(name) {
  const key = squeeze(typeof name === "string" ? name.trim() : "");
  if (!key) return false;
  return REFUSED_EXACT.has(key) || REFUSED_PREFIX.some((prefix) => key.startsWith(prefix));
}

// An app found on disk, checked by the name it has AND the name it really is.
export function resolvedAppRefused(app) {
  return appRefused(app?.name) || appRefused(app?.realName);
}

// ---- a "full" task: three classes of apps, the same for both helpers ------------------------------------------------
// A full task may run commands anyway, so refusing Terminal, editors and the like would protect nothing there. What is left:
//   never: password apps and Agent OS itself (the person is not asked)
//   ask:   System Settings, AI apps with their own permission questions, terminals and the editors that hold one (the person is
//          asked once per task and app; System Settings asks again for every call that changes something)
//   free:  everything else
const FULL_NEVER_EXACT = new Set(["Keychain Access", "Passwords", "Enpass", "NordPass", "Proton Pass", "Strongbox", "RoboForm", "Keeper Password Manager"].map(squeeze));
const FULL_NEVER_PREFIX = ["1password", "keepass", "bitwarden", "dashlane", "lastpass", "agentos", "enpass", "nordpass", "protonpass", "strongbox", "roboform", "keeperpassword"];
const FULL_ASK_EXACT = new Set(["System Settings", "System Preferences", "ChatGPT"].map(squeeze)); // not "ChatGPT Atlas": that one is a browser
const FULL_ASK_PREFIX = ["claude", "codex", "hermes", "openclaw", "grok"]; // Cursor and Windsurf are editors with a terminal: the terminal group
// Terminals and the editors that hold one: a helper typing there can run anything, and an AI may be working in the window.
// "ask" like the rest, but the question says kind "app", group "terminal" (fullAppGroup).
const FULL_TERMINAL_EXACT = new Set(
  ["Terminal", "iTerm", "iTerm2", "Warp", "Ghostty", "kitty", "Alacritty", "WezTerm", "Hyper", "Tabby", "Rio", "Termius",
    "Visual Studio Code", "Visual Studio Code - Insiders", "VSCodium", "Zed", "Xcode", "Script Editor", "Automator", "Shortcuts",
    "Cursor", "Windsurf", "Antigravity", "Nova", "TextMate", "Eclipse", "Fleet", "Rider"].map(squeeze)
);
// "Xcode-beta", "Cursor Nightly", "IntelliJ IDEA CE", "PyCharm CE", "Android Studio Preview", "Sublime Text 4", "Eclipse IDE"
const FULL_TERMINAL_PREFIX = ["xcode", "cursor", "windsurf", "antigravity", "intellijidea", "pycharm", "webstorm", "goland", "clion", "rubymine", "phpstorm", "datagrip", "androidstudio", "sublimetext", "eclipse"];

// -> "free" | "ask" | "never". Spelling does not matter (case, spaces, dots, dashes, ".app").
export function fullAppRule(name) {
  const key = squeeze(typeof name === "string" ? name.trim() : "");
  if (!key) return "free";
  if (FULL_NEVER_EXACT.has(key) || FULL_NEVER_PREFIX.some((prefix) => key.startsWith(prefix))) return "never";
  if (FULL_ASK_EXACT.has(key) || FULL_ASK_PREFIX.some((prefix) => key.startsWith(prefix))) return "ask";
  if (FULL_TERMINAL_EXACT.has(key) || FULL_TERMINAL_PREFIX.some((prefix) => key.startsWith(prefix))) return "ask";
  return "free";
}

// For an "ask" app: "terminal" (terminals and editors), "settings" (System Settings: every changing call is its own question),
// or "other" (AI apps). Anything else: "".
export function fullAppGroup(name) {
  const key = squeeze(typeof name === "string" ? name.trim() : "");
  if (!key || fullAppRule(name) !== "ask") return "";
  if (FULL_TERMINAL_EXACT.has(key) || FULL_TERMINAL_PREFIX.some((prefix) => key.startsWith(prefix))) return "terminal";
  if (key === squeeze("System Settings") || key === squeeze("System Preferences")) return "settings";
  return "other";
}

const STRICTNESS = { free: 0, ask: 1, never: 2 };
export function stricterRule(a, b) {
  return (STRICTNESS[b] ?? 0) > (STRICTNESS[a] ?? 0) ? b : a;
}

// An app found on disk (resolveApp): judged by the name it has AND the name it really is; the stricter rule wins.
export function resolvedFullAppRule(app) {
  return stricterRule(fullAppRule(app?.name), fullAppRule(app?.realName));
}

export function appRefusedMessage(name) {
  return `Agent OS won't let a helper control ${name}.`;
}

// -> { name, path, realName } or null. `realName` is the app's name after following symbolic links: a link called
// "Notes.app" that points at Terminal.app must be refused by what it really is. `folders` can be given for a test.
export async function resolveApp(name, { folders = defaultAppFolders() } = {}) {
  const clean = cleanAppName(name);
  if (!clean) return null;
  const wanted = `${clean}.app`.toLowerCase();
  for (const folder of folders) {
    let entries;
    try {
      entries = await fs.readdir(folder);
    } catch {
      continue;
    }
    const found = entries.find((entry) => entry.toLowerCase() === wanted);
    if (found) {
      const full = path.join(folder, found);
      let real = full;
      try {
        real = await fs.realpath(full);
      } catch {
        // a link that points nowhere: the name it has is all there is to check
      }
      return { name: found.slice(0, -4), path: full, realName: path.basename(real).replace(/\.app$/i, "") };
    }
  }
  return null;
}

const BROWSERS = [
  "Safari", "Google Chrome", "Google Chrome Beta", "Google Chrome Canary", "Chromium", "Firefox", "Arc",
  "Brave Browser", "Microsoft Edge", "Opera", "Vivaldi", "Orion", "Zen", "DuckDuckGo", "ChatGPT Atlas", "Comet"
];
const BROWSER_KEYS = new Set(BROWSERS.map(squeeze));

// Chrome variants ("Google Chrome Dev", ...) count as browsers too.
export function isBrowserApp(name) {
  const key = squeeze(name);
  return BROWSER_KEYS.has(key) || key.startsWith("googlechrome") || key.startsWith("firefox");
}
