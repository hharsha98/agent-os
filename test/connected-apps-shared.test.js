// The "Connected apps (MCP)" card's pure logic (src/ui/connectedAppsShared.ts). Node strips the TypeScript types
// itself (decision P14), so the .ts file is imported directly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as shared from "../src/ui/connectedAppsShared.ts";

const GOOD = { keySet: true, keyCreatedAt: "2026-11-10T12:00:00.000Z", allowStart: false, url: "http://127.0.0.1:8090/mcp", headerName: "Authorization" };

test("the card's words are the ones the owner chose", () => {
  assert.equal(shared.MCP_HEADING, "Connected apps (MCP)");
  assert.equal(
    shared.MCP_INTRO,
    "Another app on this computer, such as LoopBay, can read your agents and the runs it started, and start read-only Claude Code runs. It needs a key, and it can never change your safety level."
  );
  assert.equal(shared.MCP_KEY_ONCE, "Paste this as the header value in the other app. It is shown only once.");
  assert.equal(shared.MCP_REVOKE_WORDS, "Revoke the key? The other app stops working until you create a new one.");
  assert.equal(shared.MCP_SWITCH_LABEL, "Let connected apps start runs");
  assert.equal(shared.MCP_SWITCH_HELP, "Off: the other app can only read. Runs also need level 1 (Run agents). What a run prints goes back to the other app.");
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
