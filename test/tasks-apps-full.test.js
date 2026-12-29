// fullAppRule: the three classes of apps in a "full" task (free / ask / never), for both helpers.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { appRefused, fullAppGroup, fullAppRule, resolveApp, resolvedFullAppRule } from "../server/runtime/tasks/apps.js";

test("never: password apps and Agent OS itself, in any spelling", () => {
  for (const name of [
    "Keychain Access", "keychain access", "Keychain-Access.app", "Passwords", "1Password", "1Password 7", "1Password for Safari",
    "KeePassXC", "KeePass", "keepassium", "Bitwarden", "Dashlane", "LastPass", "Agent OS", "agent-os", "AgentOS.app", "  Agent OS  "
  ]) assert.equal(fullAppRule(name), "never", name);
});

test("ask: System Settings and AI apps with their own permission questions", () => {
  for (const name of [
    "System Settings", "System Preferences", "system settings.app", "Claude", "Claude Code", "Claude Desktop", "Codex", "Codex CLI",
    "Cursor", "Cursor Nightly", "ChatGPT", "chatgpt.app", "Windsurf", "Hermes", "Hermes Agent", "OpenClaw", "openclaw-gateway", "Grok", "Grok Bot", "Grok Build"
  ]) assert.equal(fullAppRule(name), "ask", name);
});

test("ask (group terminal): the terminals and the editors that hold one", () => {
  for (const name of [
    "Terminal", "iTerm2", "iTerm", "Warp", "Ghostty", "kitty", "Alacritty", "WezTerm", "Hyper", "Tabby", "Rio", "Termius",
    "Visual Studio Code", "VSCodium", "Zed", "Xcode", "Xcode-beta", "Automator", "Script Editor", "Shortcuts"
  ]) {
    assert.equal(fullAppRule(name), "ask", name);
    assert.equal(fullAppGroup(name), "terminal", name);
  }
  assert.equal(fullAppGroup("System Settings"), "settings");
  assert.equal(fullAppGroup("Claude"), "other");
  assert.equal(fullAppGroup("Calculator"), "");
  assert.equal(fullAppGroup("Keychain Access"), "");
});

test("free: everything else, also Activity Monitor and the other tools a computer task refuses", () => {
  for (const name of ["Calculator", "Safari", "Notes", "ChatGPT Atlas", "Activity Monitor"]) assert.equal(fullAppRule(name), "free", name);
  // a computer task still refuses the same apps, as before
  for (const name of ["Terminal", "Xcode", "Activity Monitor"]) assert.equal(appRefused(name), true, name);
});

test("a name that is not text, or empty, is free (nothing to judge)", () => {
  for (const name of ["", "   ", null, undefined, 5, {}]) assert.equal(fullAppRule(name), "free");
});

test("resolvedFullAppRule: the stricter of the name and the real name behind a link wins", () => {
  assert.equal(resolvedFullAppRule({ name: "Notes", realName: "Keychain Access" }), "never");
  assert.equal(resolvedFullAppRule({ name: "Notes", realName: "System Settings" }), "ask");
  assert.equal(resolvedFullAppRule({ name: "System Settings", realName: "Keychain Access" }), "never");
  assert.equal(resolvedFullAppRule({ name: "Keychain Access", realName: "Notes" }), "never");
  assert.equal(resolvedFullAppRule({ name: "Notes", realName: "Notes" }), "free");
  assert.equal(resolvedFullAppRule({ name: "Notes" }), "free");
  assert.equal(resolvedFullAppRule(null), "free");
});

test("resolvedFullAppRule works on what resolveApp finds, also a link called Notes.app that points at Keychain Access", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "agent-os-apps-full-"));
  try {
    await mkdir(path.join(folder, "Keychain Access.app"));
    await mkdir(path.join(folder, "Calculator.app"));
    await symlink(path.join(folder, "Keychain Access.app"), path.join(folder, "Notes.app"));
    const link = await resolveApp("Notes", { folders: [folder] });
    assert.equal(resolvedFullAppRule(link), "never");
    assert.equal(resolvedFullAppRule(await resolveApp("Calculator", { folders: [folder] })), "free");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
