// The shared judge of a program or app in a full task (used by the Hermes runner and the OpenClaw screen gate).
import assert from "node:assert/strict";
import test from "node:test";
import { createAppJudge, programRule } from "../server/runtime/agents/app-judge.js";

const COMM = {
  11: "/Applications/Safari.app/Contents/MacOS/Safari",
  12: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  13: "/System/Applications/System Settings.app/Contents/MacOS/System Settings",
  14: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
  15: "/Applications/Notes.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper",
  16: "/Applications/1Password.app/Contents/Frameworks/Helper (Renderer).app/Contents/MacOS/Helper (Renderer)",
  17: "/usr/libexec/something"
};
const psComm = async (pid) => COMM[pid] || "";

test("programRule: the strictest rule of every .app folder in the path and the program's own name", () => {
  assert.deepEqual(programRule(COMM[11]), { rule: "free", name: "Safari" });
  assert.deepEqual(programRule(COMM[12]), { rule: "never", name: "Keychain Access" });
  assert.deepEqual(programRule(COMM[13]), { rule: "ask", name: "System Settings" });
  assert.equal(programRule(COMM[14]).rule, "ask", "a terminal asks");
  assert.equal(programRule(COMM[16]).rule, "never", "a helper inside the 1Password app is 1Password");
  assert.equal(programRule("/opt/bin/1password-helper").rule, "never", "the program's own name counts too");
  assert.equal(programRule("").rule, "free");
});

test("classify: a process number is judged by its path, and its name cannot lift it", async () => {
  const judge = createAppJudge({ psComm, platform: "darwin" });
  assert.deepEqual(await judge.classify({ pid: 12, app: "Calculator" }), { rule: "never", name: "Keychain Access" });
  assert.equal((await judge.classify({ pid: 13 })).rule, "ask");
  assert.equal((await judge.classify({ pid: 13 })).name, "System Settings");
  assert.equal((await judge.classify({ pid: 11, app: "Safari" })).rule, "free");
  assert.equal((await judge.classify({ pid: 14 })).rule, "ask", "Terminal asks in a full task");
  assert.equal((await judge.classify({ pid: 999, app: "Safari" })).rule, "unknown", "a number that cannot be read is unknown, whatever name comes with it");
  assert.equal((await judge.classify({ pid: 11, app: "System Settings" })).rule, "ask", "the stricter of the name and the program wins");
  assert.equal((await judge.classify({ pid: 11, app: "Keychain Access" })).rule, "never");
});

test("classify: a name alone is judged by the name, and a translated name by the windows list", async () => {
  const windows = [{ pid: 12, app: "Schlüsselbund" }, { pid: 11, app: "Safari" }];
  const judge = createAppJudge({ psComm, platform: "darwin", getWindows: () => windows });
  assert.equal((await judge.classify({ app: "Calculator" })).rule, "free");
  assert.equal((await judge.classify({ app: "Claude" })).rule, "ask");
  assert.equal((await judge.classify({ app: "Agent OS" })).rule, "never");
  assert.equal((await judge.classify({ app: "Schlüsselbund" })).rule, "never", "the list maps the translated name to Keychain Access");
  assert.equal((await judge.classify({ app: "Safari" })).rule, "free");
  assert.equal((await judge.classify({})).rule, "unknown");
  assert.equal((await judge.classify({ app: "  " })).rule, "unknown");
  assert.equal((await judge.classify({ app: "Rechner" })).rule, "free", "an unseen name is judged as it is written");
});

test("refused and usable keep their old meaning: certain never, and known and free", async () => {
  const judge = createAppJudge({ psComm, platform: "darwin" });
  assert.equal(await judge.refused({ pid: 12 }), true);
  assert.equal(await judge.refused({ pid: 13 }), false, "an ask app is not refused");
  assert.equal(await judge.refused({ pid: 999 }), false, "not knowing is not a violation");
  assert.equal(await judge.usable({ pid: 11 }), true);
  assert.equal(await judge.usable({ pid: 13 }), false, "ask is not usable without a Yes");
  assert.equal(await judge.usable({ pid: 999 }), false);
});

test("the answer for a process number is remembered unless the judge is told not to", async () => {
  let calls = 0;
  const counting = async (pid) => { calls += 1; return COMM[pid] || ""; };
  const remembering = createAppJudge({ psComm: counting, platform: "darwin" });
  await remembering.classify({ pid: 11 });
  await remembering.classify({ pid: 11 });
  assert.equal(calls, 1);
  calls = 0;
  const forgetting = createAppJudge({ psComm: counting, platform: "darwin", remember: false });
  await forgetting.classify({ pid: 11 });
  await forgetting.classify({ pid: 11 });
  assert.equal(calls, 2);
});

test("on another system a process number is not read; the name decides", async () => {
  const judge = createAppJudge({ psComm, platform: "linux" });
  assert.equal((await judge.classify({ pid: 12, app: "Calculator" })).rule, "free");
});
