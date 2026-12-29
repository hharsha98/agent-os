// The "Connected apps (MCP)" card's pure logic (src/ui/connectedAppsShared.ts). Node strips the TypeScript types
// itself (decision P14), so the .ts file is imported directly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as shared from "../src/ui/connectedAppsShared.ts";

const GOOD = { keySet: true, keyCreatedAt: "2026-11-10T12:00:00.000Z", allowStart: false, url: "http://127.0.0.1:8090/mcp", headerName: "Authorization" };

test("the card's words are the ones the owner chose", () => {
  assert.equal(shared.MCP_HEADING, "Connected apps (MCP)");
  assert.match(shared.MCP_INTRO, /^Another app can read your agents/);
  assert.match(shared.MCP_INTRO, /ask you to hand a task to Hermes/);
  assert.equal(shared.MCP_KEY_ONCE, "Paste this as the header value in the other app. It is shown only once.");
  assert.equal(shared.MCP_REVOKE_WORDS, "Revoke the key? The other app stops working until you create a new one.");
  assert.equal(shared.MCP_SWITCH_LABEL, "Let connected apps start runs and ask for tasks");
  assert.equal(
    shared.MCP_SWITCH_HELP,
    "Off: other apps can only look. On: they can start read-only Claude Code runs, and ask you to hand a task to Hermes or OpenClaw. Every handed task waits for your Yes, unless you turned that off for apps with your key."
  );
});

test("the header value is the word Bearer, one space and the key", () => {
  assert.equal(shared.headerValueFor("aos_mcp_abc"), "Bearer aos_mcp_abc");
});

test("usableStatus accepts the server's answer and refuses odd shapes", () => {
  assert.equal(shared.usableStatus(GOOD), true);
  assert.equal(shared.usableStatus({ ...GOOD, keySet: false, keyCreatedAt: null }), true);
  for (const bad of [null, undefined, "x", 5, [], {}, { ...GOOD, keySet: "yes" }, { ...GOOD, allowStart: 1 }, { ...GOOD, url: 5 }, { ...GOOD, headerName: null }]) {
    assert.equal(shared.usableStatus(bad), false, JSON.stringify(bad));
  }
});

test("the key's age reads as a sentence, even when the date is missing or broken", () => {
  assert.match(shared.keyCreatedWords("2026-11-10T12:00:00.000Z", "en-GB"), /^Key created .*2026/);
  assert.equal(shared.keyCreatedWords(null), "Key created earlier");
  assert.equal(shared.keyCreatedWords("not a date"), "Key created earlier");
});

test("the start switch needs a key and waits while a change is on its way", () => {
  assert.equal(shared.switchDisabled(null, false), true);
  assert.equal(shared.switchDisabled({ ...GOOD, keySet: false }, false), true);
  assert.equal(shared.switchDisabled(GOOD, true), true);
  assert.equal(shared.switchDisabled(GOOD, false), false);
  assert.equal(shared.switchChecked(null), false);
  assert.equal(shared.switchChecked({ ...GOOD, allowStart: true }), true);
  assert.equal(shared.switchChecked({ ...GOOD, keySet: false, allowStart: true }), false, "with no key the switch shows off");
  assert.equal(shared.switchChecked(GOOD), false);
});

test("the card never stores or logs the key: it is held in state only", () => {
  const card = readFileSync(new URL("../src/ui/components/SafetyConnectedApps.tsx", import.meta.url), "utf8");
  const api = readFileSync(new URL("../src/mcpAccessApi.ts", import.meta.url), "utf8");
  for (const text of [card, api]) {
    assert.equal(/localStorage|sessionStorage|indexedDB|console\./.test(text), false);
  }
});

const NEW = {
  ...GOOD,
  localConnect: true,
  connectionFile: { ok: true, problem: null },
  door: { state: "listening", port: 47329, url: "http://127.0.0.1:47329/mcp" },
  command: { program: "/Applications/Agent OS.app/Contents/MacOS/node", args: ["/Applications/Agent OS.app/Contents/Resources/it's/agent-os-mcp.mjs", "--home", "/Users/a b/.agent-os"] }
};

test("the start switch can be turned on with a key or with local connect on", () => {
  const none = { ...GOOD, keySet: false, allowStart: true };
  assert.equal(shared.switchDisabled(none, false), true);
  assert.equal(shared.switchDisabled({ ...none, localConnect: true }, false), false);
  assert.equal(shared.switchChecked({ ...none, localConnect: true }), true);
  assert.equal(shared.switchChecked(none), false);
});

test("an older server without the new fields still gives a usable status and block 1 is not available", () => {
  assert.equal(shared.usableStatus(GOOD), true);
  assert.equal(shared.localAvailable(GOOD), false);
  assert.equal(shared.usableCommand(GOOD), null);
  assert.equal(shared.localAvailable(NEW), true);
  assert.equal(shared.usableCommand({ ...NEW, command: { program: "x", args: [1] } }), null);
});

test("shell quoting: single quotes, and a quote inside becomes '\\''", () => {
  assert.equal(shared.shellQuote("a b"), "'a b'");
  assert.equal(shared.shellQuote("it's"), "'it'\\''s'");
  assert.equal(shared.shellQuote("$HOME `x`"), "'$HOME `x`'");
});

test("the local commands use the program and every argument, quoted, even with spaces and a quote", () => {
  const command = shared.usableCommand(NEW);
  const claude = shared.claudeLocalCommand(command);
  assert.equal(
    claude,
    "claude mcp add --scope user agent-os -- '/Applications/Agent OS.app/Contents/MacOS/node' '/Applications/Agent OS.app/Contents/Resources/it'\\''s/agent-os-mcp.mjs' '--home' '/Users/a b/.agent-os'"
  );
  assert.ok(shared.codexLocalCommand(command).startsWith("codex mcp add agent-os -- '/Applications/Agent OS.app"));
  assert.ok(shared.codexLocalCommand(command).endsWith("'--home' '/Users/a b/.agent-os'"));
  const json = JSON.parse(shared.localJson(command));
  assert.deepEqual(json, { mcpServers: { "agent-os": { command: command.program, args: command.args } } });
});

test("the web-address commands: Claude Code header, Codex env variable, Cursor headers", () => {
  const url = "http://127.0.0.1:47329/mcp";
  assert.equal(shared.claudeHttpCommand(url, "YOUR_KEY"), "claude mcp add --transport http --scope user agent-os 'http://127.0.0.1:47329/mcp' --header 'Authorization: Bearer YOUR_KEY'");
  assert.equal(shared.codexHttpCommand(url), "codex mcp add agent-os --url 'http://127.0.0.1:47329/mcp' --bearer-token-env-var AGENT_OS_KEY");
  assert.match(shared.CODEX_HTTP_NOTE, /AGENT_OS_KEY must hold the key/);
  assert.deepEqual(JSON.parse(shared.cursorHttpJson(url, "k1")), { mcpServers: { "agent-os": { url, headers: { Authorization: "Bearer k1" } } } });
  assert.equal(shared.keyPlaceholder(null), "YOUR_KEY");
  assert.equal(shared.keyPlaceholder("Bearer abc"), "abc");
});

test("the address shown: the fixed one when listening, otherwise today's with the change sentence, port taken in words", () => {
  assert.equal(shared.httpAddress(NEW).url, "http://127.0.0.1:47329/mcp");
  const off = shared.httpAddress({ ...NEW, door: { state: "off", port: null, url: null } });
  assert.equal(off.url, GOOD.url);
  assert.match(off.note, /changes every time Agent OS starts/);
  const taken = shared.httpAddress({ ...NEW, door: { state: "port_taken", port: 47329, url: null } });
  assert.match(taken.note, /Port 47329 is used by another program/);
  assert.equal(shared.httpAddress(GOOD).url, GOOD.url);
  const waiting = shared.httpAddress({ ...NEW, keySet: false, door: { state: "off", port: 47329, url: null } });
  assert.equal(waiting.url, "http://127.0.0.1:47329/mcp", "no key yet: the address it will have, not one that changes");
  assert.match(waiting.note, /when you create a key/);
});

test("the note about the key: none while it is on screen, and never \"create one\" when there is one", () => {
  assert.equal(shared.keyNote({ ...NEW, keySet: true }, "Bearer aos_x"), undefined);
  assert.match(shared.keyNote({ ...NEW, keySet: true }, null), /Replace key/);
  assert.match(shared.keyNote({ ...NEW, keySet: false }, null), /Create a key first/);
});

test("the tool table: nine tools plus open_agent_os, only give_task needs a Yes", () => {
  assert.equal(shared.MCP_TOOL_ROWS.length, 10);
  assert.deepEqual(shared.MCP_TOOL_ROWS.filter((row) => row.needsYes).map((row) => row.name), ["give_task"]);
  assert.equal(shared.MCP_TOOL_ROWS.find((row) => row.name === "open_agent_os").onlyLocal, true);
});

test("the lock is recognised by its status and code", () => {
  assert.equal(shared.isTaskLock({ status: 409, message: "computer_task_working" }), true);
  assert.equal(shared.isTaskLock({ status: 409, message: "other" }), false);
  assert.equal(shared.isTaskLock(null), false);
});

test("D: the Safety page says why the start switch went off after a start that was not clean, in the server's sentence", async () => {
  const { NOT_CLEAN_STOP_TEXT } = await import("../src/ui/connectedAppsShared.ts");
  const { NOT_CLEAN_SENTENCE } = await import("../server/runtime/tasks/clean-stop.js");
  assert.equal(NOT_CLEAN_STOP_TEXT, NOT_CLEAN_SENTENCE);
  const source = (await import("node:fs")).readFileSync(new URL("../src/ui/components/SafetyConnectedApps.tsx", import.meta.url), "utf8");
  assert.match(source, /status\?\.notCleanStop === true/);
  assert.match(source, /NOT_CLEAN_STOP_TEXT/);
});
