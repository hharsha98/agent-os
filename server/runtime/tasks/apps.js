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
    "Termius", "Activity Monitor", "Grok Bot", "Grok Build"
  ].map(squeeze)
);
// "Claude", "Cursor", "Codex" and the rest also with a suffix ("Cursor Nightly", "Xcode-beta"). Not "ChatGPT": its browser, "ChatGPT Atlas", is allowed.
const REFUSED_PREFIX = ["1password", "keepass", "agentos", "claude", "cursor", "codex", "hermes", "openclaw", "xcode"];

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
