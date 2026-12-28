// R: editors and AI programs the terminal rule used to miss. T(3) T(4) T(5): the gate's window checks, iTermServer, the wildcard limit.
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appRefused, fullAppGroup, fullAppRule } from "../server/runtime/tasks/apps.js";
import { findAiInside, programNames, windowsInFront } from "../server/runtime/agents/screen-guards.js";
import { createGate } from "../server/runtime/agents/openclaw-screen-gate.mjs";
import { secretPlace } from "../server/runtime/agents/secret-places.js";

test("R: editors with a terminal are the terminal group (ask), prefix where versions exist", () => {
  for (const name of ["Cursor", "Windsurf", "Antigravity", "IntelliJ IDEA", "IntelliJ IDEA CE", "PyCharm", "PyCharm CE", "WebStorm", "GoLand", "CLion", "Rider", "RubyMine", "PhpStorm", "DataGrip", "Android Studio", "Android Studio Preview", "Sublime Text", "Nova", "TextMate", "Eclipse", "Fleet", "Cursor Nightly"]) {
    assert.equal(fullAppRule(name), "ask", name);
    assert.equal(fullAppGroup(name), "terminal", name);
  }
  assert.equal(fullAppGroup("Safari"), "");
  assert.equal(fullAppRule("Novabench"), "free", "Nova is an exact name");
});

test("R: more password apps are never", () => {
  for (const name of ["Enpass", "NordPass", "Proton Pass", "Strongbox", "RoboForm", "Keeper Password Manager", "1Password 7", "Bitwarden"]) assert.equal(fullAppRule(name), "never", name);
  assert.equal(fullAppRule("Safari"), "free");
});

test("R: app control (computer) refuses what it refused before and the new editors and password apps; browsers stay free", () => {
  for (const name of ["Terminal", "Visual Studio Code", "Windsurf", "Zed", "Xcode", "Cursor", "Claude", "1Password", "Bitwarden", "Keychain Access", "System Settings",
    "Antigravity", "IntelliJ IDEA CE", "PyCharm", "WebStorm", "GoLand", "CLion", "Rider", "RubyMine", "PhpStorm", "DataGrip", "Android Studio", "Sublime Text", "Nova", "TextMate", "Eclipse", "Fleet",
    "Enpass", "NordPass", "Proton Pass", "Strongbox", "RoboForm", "Keeper Password Manager"]) assert.equal(appRefused(name), true, name);
  for (const name of ["Safari", "Google Chrome", "Firefox", "Arc", "Notes", "Calculator"]) assert.equal(appRefused(name), false, name);
});

test("R: AI programs and multiplexers inside a terminal are found", () => {
  const found = (command) => findAiInside([{ pid: 2, ppid: 1, command: "/Applications/Cursor.app/Contents/MacOS/Cursor" }, { pid: 3, ppid: 2, command }], 2);
  for (const command of ["gemini", "/opt/bin/aider --model x", "opencode", "goose session", "crush", "cursor-agent chat", "python3 -m hermes_cli.main chat", "/usr/bin/python3 -m hermes_cli chat",
    "node --require x claude", "node --max-old-space-size 4096 --require ./a.js claude", "node /x/bin/claude --resume"]) {
    assert.equal(found(command)?.problem, "ai", command);
  }
  for (const command of ["zellij", "docker exec -it web sh", "docker run -it ubuntu bash", "kubectl exec -it pod -- sh", "tmux new"]) assert.equal(found(command)?.problem, "multiplexer", command);
  for (const command of ["npm run dev", "python3 -m http.server", "node server.js", "docker ps", "docker run ubuntu ls"]) assert.equal(found(command), null, command);
  assert.deepEqual(programNames("node --require x claude").includes("claude"), true);
});

test("T4: programs below an iTermServer process (anywhere) count as below iTerm2 when looking for an AI", () => {
  const rows = [
    { pid: 10, ppid: 1, command: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
    { pid: 11, ppid: 1, command: "/Users/h/Library/Application Support/iTerm2/iTermServer-3.5.0 /tmp/s" },
    { pid: 12, ppid: 11, command: "-zsh" },
    { pid: 13, ppid: 12, command: "claude" }
  ];
  assert.equal(findAiInside(rows, 10)?.problem, "ai");
  assert.equal(findAiInside(rows.slice(0, 3), 10), null);
});

test("T3: floating windows of a never app lie in front too; other floating windows (menu bar, Dock) do not", () => {
  const list = [
    { id: 1, pid: 50, x: 0, y: 0, width: 100, height: 100, layer: 3 }, // a floating panel
    { id: 2, pid: 60, x: 0, y: 0, width: 1000, height: 30, layer: 24 }, // the menu bar
    { id: 3, pid: 70, x: 0, y: 0, width: 400, height: 400, layer: 0 }, // the target
    { id: 4, pid: 80, x: 0, y: 0, width: 400, height: 400, layer: 0 } // behind
  ];
  assert.deepEqual(windowsInFront(list, 70).sort(), [50, 60].sort());
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
function gateWith({ windows, comm }) {
  const out = [];
  const toDriver = [];
  const asked = [];
  const gate = createGate({
    toClient: (m) => out.push(m), toDriver: (m) => toDriver.push(m), platform: "darwin",
    ask: (q) => { asked.push(q); return { answer: Promise.resolve(true), cancel() {} }; },
    judge: undefined, listWindows: async () => windows, listProcesses: async () => [{ pid: 1, ppid: 0, command: "launchd" }], ownPid: 999
  });
  return { gate, out, toDriver, asked, comm };
}

import { createAppJudge } from "../server/runtime/agents/app-judge.js";
async function runClick({ windows, comm }) {
  const out = [];
  const toDriver = [];
  const gate = createGate({
    toClient: (m) => out.push(m), toDriver: (m) => toDriver.push(m), platform: "darwin",
    ask: () => ({ answer: Promise.resolve(true), cancel() {} }),
    judge: createAppJudge({ psComm: async (pid) => comm[pid] ?? "", platform: "darwin", remember: false }),
    listWindows: async () => windows, listProcesses: async () => [], ownPid: 999
  });
  gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: { select: 70 } } }));
  await flush();
  gate.fromDriver(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Selected Calculator (pid 70). Observe it." }] } }));
  await flush();
  gate.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "computer", arguments: { actions: [{ click: { row: 1 } }] } } }));
  await flush();
  return { out, toDriver };
}
const CALC = "/System/Applications/Calculator.app/Contents/MacOS/Calculator";
const OK_WINDOWS = [{ id: 3, pid: 70, x: 0, y: 0, width: 400, height: 400, layer: 0 }];

test("T3: the program of a window in front can't be read -> no click (an error the helper understands)", async () => {
  const unreadable = await runClick({ windows: [{ id: 9, pid: 55, x: 0, y: 0, width: 500, height: 500, layer: 0 }, ...OK_WINDOWS], comm: { 70: CALC } });
  assert.equal(unreadable.toDriver.filter((m) => m.id === 2).length, 0, "nothing was sent");
  assert.equal(unreadable.out.find((m) => m.id === 2).result.isError, true);
  assert.match(unreadable.out.find((m) => m.id === 2).result.content[0].text, /can't tell which app/);
  const fine = await runClick({ windows: [{ id: 9, pid: 55, x: 0, y: 0, width: 500, height: 500, layer: 0 }, ...OK_WINDOWS], comm: { 70: CALC, 55: "/System/Applications/Notes.app/Contents/MacOS/Notes" } });
  assert.equal(fine.toDriver.filter((m) => m.id === 2).length, 1);
});

test("T3: a floating panel of a never app in front blocks the click", async () => {
  const floating = await runClick({ windows: [{ id: 9, pid: 55, x: 0, y: 0, width: 500, height: 500, layer: 3 }, ...OK_WINDOWS], comm: { 70: CALC, 55: "/Applications/1Password.app/Contents/MacOS/1Password" } });
  assert.equal(floating.toDriver.filter((m) => m.id === 2).length, 0);
  assert.match(floating.out.find((m) => m.id === 2).result.content[0].text, /in front/);
  // a floating panel of a free app (or the Dock) is no problem
  const dock = await runClick({ windows: [{ id: 9, pid: 55, x: 0, y: 0, width: 500, height: 500, layer: 20 }, ...OK_WINDOWS], comm: { 70: CALC, 55: "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock" } });
  assert.equal(dock.toDriver.filter((m) => m.id === 2).length, 1);
});

test("T5: a wildcard over a folder with more than 100 entries is 'not sure', never 'fine'", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wild-"));
  try {
    for (let i = 0; i < 105; i += 1) await writeFile(path.join(dir, `f${String(i).padStart(3, "0")}.txt`), "x");
    const hit = secretPlace("terminal", { command: `cat ${dir}/*.txt` }, { home: "/Users/nobody", cwd: dir, ownDir: dir });
    assert.ok(hit, "not sure counts as a hit");
    const few = await mkdtemp(path.join(os.tmpdir(), "wild-few-"));
    try {
      await writeFile(path.join(few, "a.txt"), "x");
      assert.equal(secretPlace("terminal", { command: `cat ${few}/*.txt` }, { home: "/Users/nobody", cwd: few, ownDir: few }), "");
    } finally {
      await rm(few, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  void symlink;
});
