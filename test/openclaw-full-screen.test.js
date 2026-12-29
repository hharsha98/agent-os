// A full OpenClaw task WITH the screen: the exact override, the prompt, the plan, the question lines, and the runner's question
// channel (a real unix socket in a private folder, a fake client, a fake `openclaw`). Nothing real is started.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, stat, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import openclaw from "../server/runtime/agents/openclaw.js";
import { parseJobLine, openQuestionChannel, writeEventLine } from "../server/runtime/agents/openclaw-task-runner.mjs";
import { fullHasScreen, fullScreenOverride, taskPrompt, TASK_OVERRIDES } from "../server/runtime/agents/openclaw-task.js";
import hermes from "../server/runtime/agents/hermes.js";
import { askEventFromLine, askEventLine } from "../server/runtime/agents/openclaw-ask-line.js";

const WORD = "0123456789abcdef0123456789abcdef";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FEATURES = { agentExec: true, messageFile: true, cwd: true, json: true, configOverride: true, timeout: true };
const detected = { installed: true, path: "/fake/openclaw", version: "2026.12.22", features: FEATURES };
const DRIVER = { command: "/fake/home/.hermes/tools/cua-driver-0.82.1-darwin-arm64/CuaDriver.app/Contents/MacOS/cua-driver", version: "0.82.1" };

test("the override of a full task with the screen is exactly this JSON", () => {
  const override = fullScreenOverride({ gatePath: "/app/openclaw-screen-gate.mjs", node: "/usr/bin/node", driver: DRIVER.command, socket: "/tmp/aosg-1/g.sock", token: "TOKEN" });
  assert.equal(
    JSON.stringify(override),
    '{"tools":{"allow":["read","write","edit","ls","exec","process","web_search","web_fetch","screen__apps","screen__computer","bundle-mcp"],"exec":{"mode":"full"},"fs":{"workspaceOnly":false},"elevated":{"enabled":false}},' +
      `"mcp":{"servers":{"screen":{"command":"/usr/bin/node","args":["/app/openclaw-screen-gate.mjs","${DRIVER.command}"],"env":{"AGENT_OS_GATE_SOCKET":"/tmp/aosg-1/g.sock","AGENT_OS_GATE_TOKEN":"TOKEN"}}}}}`
  );
  assert.ok(Object.isFrozen(override) && Object.isFrozen(override.tools.allow) && Object.isFrozen(override.mcp.servers.screen.args));
  // the one without a screen is not touched
  assert.equal(JSON.stringify(TASK_OVERRIDES.full), '{"tools":{"allow":["read","write","edit","ls","exec","process","web_search","web_fetch"],"exec":{"mode":"full"},"fs":{"workspaceOnly":false},"elevated":{"enabled":false}}}');
  assert.ok(!JSON.stringify(override).includes("recording") && !JSON.stringify(override).includes("browser"));
});

test("fullHasScreen and taskSupport: the screen is there only when the driver is found; Hermes says true", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-fs-home-"));
  try {
    assert.equal(fullHasScreen({ home, platform: "darwin" }), false);
    assert.deepEqual(openclaw.taskSupport(detected, "full", { home, platform: "darwin" }), { ok: true, screen: false });
    assert.equal(openclaw.fullHasScreen({ home, platform: "linux" }), false);
    const dir = path.join(home, ".hermes", "tools", "cua-driver-0.82.1-darwin-arm64", "CuaDriver.app", "Contents", "MacOS");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "cua-driver"), "#!/bin/sh\n");
    await chmod(path.join(dir, "cua-driver"), 0o755);
    const arch = process.arch;
    if (arch === "arm64") {
      assert.equal(fullHasScreen({ home, platform: "darwin", arch }), true);
      assert.deepEqual(openclaw.taskSupport(detected, "full", { home, platform: "darwin", arch }), { ok: true, screen: true });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  assert.equal(hermes.fullHasScreen(), true);
});

test("buildTaskRun (full with the screen): the gate is in the override, the job has the channel, nothing secret is in argv", async () => {
  const plan = await openclaw.buildTaskRun({ taskId: "t1", task: "TASK-X", access: "full", detected, runDir: "/run/dir", screenDriver: DRIVER, gatePath: "/app/openclaw-screen-gate.mjs", node: "/usr/bin/node" });
  const job = JSON.parse(plan.stdin);
  const override = JSON.parse(job.args[job.args.indexOf("--config-override") + 1]);
  assert.equal(override.mcp.servers.screen.command, "/usr/bin/node");
  assert.deepEqual(override.mcp.servers.screen.args, ["/app/openclaw-screen-gate.mjs", DRIVER.command]);
  assert.equal(override.mcp.servers.screen.env.AGENT_OS_GATE_SOCKET, job.gate.socket);
  assert.equal(override.mcp.servers.screen.env.AGENT_OS_GATE_TOKEN, job.gate.token);
  assert.ok(job.gate.token.length >= 32);
  assert.equal(job.gate.socket, path.join(job.gate.dir, "g.sock"));
  assert.ok(Buffer.byteLength(job.gate.socket) < 100, "macOS limit for a socket path");
  assert.ok(path.basename(job.gate.dir).startsWith("aosg-"));
  assert.doesNotMatch(job.prompt, /You cannot use the screen/);
  assert.match(job.prompt, /the tools apps and computer/);
  assert.doesNotMatch(job.prompt, /browser tool|screen__browser/);
  assert.equal(job.terminals, true, "programs under a terminal are reported");
  assert.equal(job.budgetSeconds, 1800);
  assert.ok(!JSON.stringify([plan.command, ...plan.args]).includes(job.gate.token));
  // each task has its own folder and token
  const other = JSON.parse((await openclaw.buildTaskRun({ taskId: "t2", task: "x", access: "full", detected, runDir: "/r", screenDriver: DRIVER })).stdin);
  assert.notEqual(other.gate.token, job.gate.token);
  assert.notEqual(other.gate.dir, job.gate.dir);
  // no driver, or another access: as before, no gate and no channel
  for (const [access, screenDriver] of [["full", null], ["web", DRIVER], ["talk", DRIVER]]) {
    const j = JSON.parse((await openclaw.buildTaskRun({ taskId: "t", task: "x", access, detected, runDir: "/r", screenDriver })).stdin);
    assert.equal(j.gate, undefined, access);
    assert.ok(!j.args.join(" ").includes("mcp"), access);
  }
});

test("the prompt: the screen rules for full with the screen, the new sentence in both helpers, terminals and AI windows", () => {
  const withScreen = taskPrompt({ task: "T", access: "full", screen: true });
  for (const part of [
    "Never enter passwords, codes or card numbers. Never pay, buy, sell, trade, sign in or accept terms. Send a message only if the task itself names who gets it and what it says. If the task needs anything else of this, stop and say the person has to do it.",
    "Open only the apps the task needs.",
    "Look again before you repeat a step.",
    "A risky step may be asked and answered No. Then go on without it",
    "Run commands with your command tool, not by typing into a terminal window, unless the task asks for exactly that. Never type into a window where Claude Code, Codex or another AI works."
  ]) assert.ok(withScreen.includes(part), part);
  assert.ok(!withScreen.includes("sign in, send a message or accept terms"));
  assert.ok(taskPrompt({ task: "T", access: "full" }).includes("You cannot use the screen."));
  assert.ok(taskPrompt({ task: "T", access: "web" }).includes("sign in, send a message or accept terms"));
});

test("the plan's parseLine reads AGENT_OS_EVENT lines on stderr (ask, asked, terminalUsed) and ignores everything else in them", async () => {
  const plan = await openclaw.buildTaskRun({ taskId: "t", task: "x", access: "full", detected, runDir: "/r", screenDriver: null });
  const word = JSON.parse(plan.stdin).eventWord;
  const ask = { type: "ask", id: "q1", kind: "app", text: "Use Claude?", app: "Claude", group: "other", expiresAt: "2026-12-28T10:00:00.000Z", evil: "<script>" };
  assert.deepEqual(plan.parseLine(askEventLine(ask, word), "stderr"), [{ type: "ask", id: "q1", kind: "app", text: "Use Claude?", app: "Claude", group: "other", expiresAt: "2026-12-28T10:00:00.000Z" }]);
  assert.deepEqual(plan.parseLine(askEventLine({ type: "asked", id: "q1", allowed: false, by: "other_step", extra: 1 }, word), "stderr"), [{ type: "asked", id: "q1", allowed: false, by: "other_step" }]);
  const used = plan.parseLine(askEventLine({ type: "system", data: { terminalUsed: "Terminal", program: "npm run dev" } }, word), "stderr");
  assert.deepEqual(used[0].data, { terminalUsed: "Terminal", program: "npm run dev" });
  // anything else in such a line is dropped, and it is never shown as a plain line
  for (const evil of [{ type: "result", text: "hi", data: { outcome: "completed" } }, { type: "error", text: "x" }, { type: "ask", id: "q1", kind: "weird", text: "x" }, { type: "asked", id: "q1", allowed: "yes", by: "person" }, { type: "ask", id: "bad id!", kind: "app", text: "x" }]) {
    const got = plan.parseLine(askEventLine(evil, word), "stderr");
    assert.ok(got === false || (got.length === 1 && got[0].data?.leftoverUnchecked === true && !JSON.stringify(got).includes(word)), JSON.stringify(evil));
  }
  // no word: OpenClaw's own text, shown without the prefix
  assert.deepEqual(plan.parseLine("AGENT_OS_EVENT {not json", "stderr"), [{ type: "line", text: "{not json" }]);
  // the same text on stdout is never an event
  assert.notEqual(plan.parseLine(askEventLine(ask, word), "stdout")?.[0]?.type, "ask");
  assert.equal(plan.parseLine("some other stderr text", "stderr"), null);
  assert.equal(askEventFromLine("no prefix", word), null);
});

test("parseJobLine: a gate is checked (absolute folder, the socket inside it, a token, a short path)", () => {
  const base = { eventWord: "0123456789abcdef0123456789abcdef", openclawPath: "/o", args: [], prompt: "p", cwd: "/c", budgetSeconds: 10 };
  const good = { dir: "/tmp/aosg-1", socket: "/tmp/aosg-1/g.sock", token: "a".repeat(32) };
  assert.deepEqual(parseJobLine(JSON.stringify({ ...base, gate: good })).job.gate, good);
  assert.equal(parseJobLine(JSON.stringify(base)).job.gate, undefined);
  for (const gate of [null, {}, { ...good, socket: "/etc/g.sock" }, { ...good, token: "short" }, { ...good, dir: "relative" }, { ...good, dir: "/x".repeat(60), socket: `${"/x".repeat(60)}/g.sock` }]) {
    assert.equal(parseJobLine(JSON.stringify({ ...base, gate })).ok, false, JSON.stringify(gate));
  }
});

test("writeEventLine always starts a new line, even when OpenClaw's last text had no line break", () => {
  const written = [];
  writeEventLine({ type: "asked", id: "q1", allowed: true, by: "person" }, (t) => written.push(t), WORD);
  assert.ok(written[0].startsWith(`AGENT_OS_EVENT ${WORD} `), "after a line break: no extra break");
  // simulate OpenClaw text without a newline through the runner's own relay is covered by the program test below
});

// ---- the channel itself ---------------------------------------------------------------------------------------------------
const talk = (socketPath, lines) =>
  new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let got = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => lines.forEach((l) => socket.write(`${typeof l === "string" ? l : JSON.stringify(l)}\n`)));
    socket.on("data", (c) => (got += c));
    socket.on("close", () => resolve(got));
    socket.on("error", () => resolve(got));
  });

async function channel(extra = {}) {
  const dir = path.join(os.tmpdir(), `aosg-t${process.pid}${Math.random().toString(36).slice(2, 6)}`);
  const gate = { dir, socket: path.join(dir, "g.sock"), token: "T".repeat(32) };
  const events = [];
  const opened = openQuestionChannel(gate, { write: (e) => events.push(e), ...extra });
  await opened.ready;
  return { gate, events, opened };
}

test("the channel: the folder is private, a question with the right token is an ask event, the answer goes back, the end removes everything", async () => {
  const { gate, events, opened } = await channel();
  try {
    assert.equal((await stat(gate.dir)).mode & 0o777, 0o700);
    const pending = talk(gate.socket, [{ token: gate.token, id: "g1", kind: "app", app: "Claude", group: "other", text: "Use Claude?" }]);
    await sleep(60);
    assert.equal(events[0].type, "ask");
    assert.equal(events[0].app, "Claude");
    assert.equal(opened.desk.answer({ type: "answer", id: events[0].id, allow: true }), true);
    assert.deepEqual(JSON.parse(await pending), { allow: true });
    assert.equal(events[1].by, "person");
  } finally {
    opened.close();
  }
  assert.equal(existsSync(gate.dir), false, "folder and socket removed");
});

test("the channel: a wrong token, a broken line and a wrong kind get nothing and make no question", async () => {
  const { gate, events, opened } = await channel();
  try {
    assert.equal(await talk(gate.socket, [{ token: "x".repeat(32), kind: "app", app: "A", text: "t" }]), "");
    assert.equal(await talk(gate.socket, ["not json"]), "");
    assert.equal(await talk(gate.socket, [{ token: gate.token, kind: "weird", text: "t" }]), "");
    assert.equal(events.length, 0);
  } finally {
    opened.close();
  }
});

test("the channel: another call while a question is open (cancel other_step) settles it as No; a stop settles as stopped", async () => {
  const { gate, events, opened } = await channel();
  try {
    const pending = talk(gate.socket, [{ token: gate.token, kind: "app", app: "Claude", text: "t" }, { token: gate.token, cancel: "other_step" }]);
    assert.deepEqual(JSON.parse(await pending), { allow: false });
    assert.equal(events.at(-1).by, "other_step");
    const second = talk(gate.socket, [{ token: gate.token, kind: "app", app: "Notes", text: "t" }]);
    await sleep(60);
    opened.desk.stop();
    assert.deepEqual(JSON.parse(await second), { allow: false });
    assert.equal(events.at(-1).by, "stopped");
  } finally {
    opened.close();
  }
});

test("the channel: a note about a terminal becomes a system event, with no question", async () => {
  const { gate, events, opened } = await channel();
  try {
    await talk(gate.socket, [{ token: gate.token, kind: "note", terminalUsed: "Terminal" }]);
    assert.deepEqual(events, [{ type: "system", data: { terminalUsed: "Terminal" } }]);
  } finally {
    opened.close();
  }
});

// ---- the program with a fake openclaw ------------------------------------------------------------------------------------
const RUNNER = path.resolve("server/runtime/agents/openclaw-task-runner.mjs");

test("the program: a question from a fake gate client reaches stderr as an event line, the answer on stdin reaches the client, and the channel is removed at the end", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "aosg-prog-"));
  const fake = path.join(work, "fake-openclaw");
  // prints text without a line break, waits for the gate client file to say "go", then ends
  await writeFile(fake, `#!${process.execPath}\nprocess.stderr.write("partial text without newline");\nprocess.stdin.resume();\nsetTimeout(() => process.exit(0), 2500);\n`);
  await chmod(fake, 0o755);
  const gate = { dir: path.join(os.tmpdir(), `aosg-p${process.pid}${Math.random().toString(36).slice(2, 6)}`), token: "K".repeat(32) };
  gate.socket = path.join(gate.dir, "g.sock");
  const job = { eventWord: "0123456789abcdef0123456789abcdef", openclawPath: fake, args: [], prompt: "P", cwd: work, budgetSeconds: 30, gate };
  const child = spawn(process.execPath, [RUNNER], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH } });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    child.stdin.write(`${JSON.stringify(job)}\n`);
    for (let i = 0; i < 100 && !(existsSync(gate.socket) && stderr.includes("partial text")); i += 1) await sleep(30);
    const answerP = talk(gate.socket, [{ token: gate.token, kind: "app", app: "Claude", group: "other", text: "Use Claude?" }]);
    for (let i = 0; i < 100 && !stderr.includes('"type":"ask"'); i += 1) await sleep(30);
    const line = stderr.split("\n").find((l) => l.includes('"type":"ask"'));
    assert.ok(line.startsWith(`AGENT_OS_EVENT ${WORD} `), "starts on a new line after text with no line break");
    assert.ok(stderr.includes(`partial text without newline\nAGENT_OS_EVENT ${WORD}`));
    const ask = askEventFromLine(line, WORD);
    child.stdin.write("garbage\n");
    child.stdin.write(`${JSON.stringify({ type: "answer", id: ask.id, allow: true })}\n`);
    assert.deepEqual(JSON.parse(await answerP), { allow: true });
    assert.equal(await closed, 0);
    assert.equal(existsSync(gate.dir), false, "the channel is removed when OpenClaw has ended");
  } finally {
    child.kill("SIGKILL");
    await rm(work, { recursive: true, force: true });
    await rm(gate.dir, { recursive: true, force: true });
  }
});

// ---- 6: what OpenClaw starts while a question is open ----------------------------------------------------------------------
const S = "Mon Dec 28 10:00:00 2026";
const prow = (pid, ppid, command, start = S) => ({ pid, ppid, start, command });
const BASE = [prow(100, 1, "openclaw agent exec"), prow(200, 100, "node /app/openclaw-screen-gate.mjs /drv"), prow(201, 200, "/drv mcp --foreground"), prow(300, 100, "node /x/worker.js")];

async function watchedChannel(initial, extra = {}) {
  let rows = initial;
  const list = async () => (typeof rows === "function" ? rows() : rows);
  const { hello = true, ...rest } = extra;
  const made = await channel({ rootPid: 100, list, everyMs: 20, ownHelpers: ["node /x/worker.js"], ...rest });
  // The gate says hello when it starts, before OpenClaw's first step: that look is the baseline.
  if (hello) await talk(made.gate.socket, [{ token: made.gate.token, kind: "hello", pid: 200 }]);
  return { ...made, setRows: (next) => { rows = next; } };
}
const askFromGate = (gate) => talk(gate.socket, [{ token: gate.token, kind: "app", app: "Claude", group: "other", text: "t", pid: 200 }]);

test("6: a quiet question stays open, a Yes is passed on after one more look", async () => {
  const { gate, events, opened } = await watchedChannel(BASE);
  try {
    const pending = askFromGate(gate);
    await sleep(100);
    assert.equal(events.filter((e) => e.type === "asked").length, 0, "still open");
    assert.equal(await opened.answer({ type: "answer", id: events[0].id, allow: true }), true);
    assert.deepEqual(JSON.parse(await pending), { allow: true });
  } finally {
    opened.close();
  }
});

test("6: a Yes that comes before the first look has finished waits for it, and is then passed on", async () => {
  let looks = 0;
  const slow = async () => { if ((looks += 1) === 1) await sleep(200); return BASE; }; // a busy computer: only the first look is slow
  const { gate, events, opened } = await watchedChannel(slow);
  try {
    const pending = askFromGate(gate);
    for (let i = 0; i < 100 && !events.length; i += 1) await sleep(5);
    assert.equal(await opened.answer({ type: "answer", id: events[0].id, allow: true }), true);
    assert.deepEqual(JSON.parse(await pending), { allow: true });
  } finally {
    opened.close();
  }
});

test("6: a command that is already running when the question opens makes it No (other_step); so does a failed look", async () => {
  const running = await watchedChannel([...BASE, prow(400, 100, "/bin/zsh -c npm start")]);
  try {
    const pending = askFromGate(running.gate);
    assert.deepEqual(JSON.parse(await pending), { allow: false });
    assert.equal(running.events.at(-1).by, "other_step");
  } finally {
    running.opened.close();
  }
  const failed = await watchedChannel(BASE);
  failed.setRows(null);
  try {
    assert.deepEqual(JSON.parse(await askFromGate(failed.gate)), { allow: false });
    assert.equal(failed.events.at(-1).by, "other_step");
  } finally {
    failed.opened.close();
  }
});

test("O: a question before any hello (no baseline) is No (other_step); a second hello never moves the baseline", async () => {
  const none = await watchedChannel(BASE, { hello: false });
  try {
    assert.deepEqual(JSON.parse(await askFromGate(none.gate)), { allow: false });
    assert.equal(none.events.at(-1).by, "other_step");
  } finally {
    none.opened.close();
  }
  const twice = await watchedChannel(BASE);
  try {
    twice.setRows([...BASE, prow(900, 100, "sleep 7")]); // a command runs, then a restarted gate says hello again
    await talk(twice.gate.socket, [{ token: twice.gate.token, kind: "hello", pid: 200 }]);
    assert.deepEqual(JSON.parse(await askFromGate(twice.gate)), { allow: false });
    assert.equal(twice.events.at(-1).by, "other_step");
  } finally {
    twice.opened.close();
  }
});

test("O: a command that is a bare program (no shell above it) is seen too", async () => {
  const bare = await watchedChannel(BASE);
  try {
    bare.setRows([...BASE, prow(950, 100, "sleep 4")]);
    assert.deepEqual(JSON.parse(await askFromGate(bare.gate)), { allow: false });
    assert.equal(bare.events.at(-1).by, "other_step");
  } finally {
    bare.opened.close();
  }
});

test("6: a new child while the question is open (seen by the 250 ms look) makes it No", async () => {
  const { gate, events, opened, setRows } = await watchedChannel(BASE);
  try {
    const pending = askFromGate(gate);
    await sleep(80);
    setRows([...BASE, prow(500, 100, "sleep 1")]);
    assert.deepEqual(JSON.parse(await pending), { allow: false });
    assert.equal(events.at(-1).by, "other_step");
    assert.equal(opened.desk.answer({ type: "answer", id: events[0].id, allow: true }), false, "a late answer does nothing");
  } finally {
    opened.close();
  }
});

test("6: the last look right before a Yes: a child that appeared since the last look turns the Yes into No", async () => {
  const { gate, events, opened, setRows } = await watchedChannel(BASE, { everyMs: 60000 }); // no timer look in between
  try {
    const pending = askFromGate(gate);
    await sleep(80);
    setRows([...BASE, prow(500, 100, "sleep 1")]);
    assert.equal(await opened.answer({ type: "answer", id: events[0].id, allow: true }), false);
    assert.deepEqual(JSON.parse(await pending), { allow: false });
    assert.equal(events.at(-1).by, "other_step");
  } finally {
    opened.close();
  }
});

test("6: the gate and its driver are not new children, and a question about a note or without the gate's pid is not watched", async () => {
  const { gate, events, opened, setRows } = await watchedChannel(BASE);
  try {
    const pending = askFromGate(gate);
    await sleep(60);
    setRows([...BASE, prow(202, 201, "helper of the driver")]);
    await sleep(80);
    assert.equal(events.filter((e) => e.type === "asked").length, 0, "below the gate: fine");
    opened.desk.answer({ type: "answer", id: events[0].id, allow: false });
    await pending;
  } finally {
    opened.close();
  }
});

// ---- 6: programs started under a terminal ----------------------------------------------------------------------------------
test("6: a program started under a terminal app during an OpenClaw task is reported at the end and NOT ended", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "aost-"));
  const { mkdir } = await import("node:fs/promises");
  const macos = path.join(work, "Terminal.app", "Contents", "MacOS");
  await mkdir(macos, { recursive: true });
  const go = path.join(work, "go");
  // a fake terminal app: idle, and when the file "go" appears it starts a child program (sleep) and writes its pid down
  await writeFile(path.join(macos, "Terminal"), `#!${process.execPath}\nconst fs=require("fs");const {spawn}=require("child_process");\nconst t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(go)})){clearInterval(t);const c=spawn("sleep",["30"],{stdio:"ignore"});fs.writeFileSync(${JSON.stringify(path.join(work, "child.pid"))},String(c.pid));}},50);\n`);
  await chmod(path.join(macos, "Terminal"), 0o755);
  const fakeOpenclaw = path.join(work, "openclaw");
  await writeFile(fakeOpenclaw, `#!${process.execPath}\nconst fs=require("fs");process.stdin.resume();\nsetTimeout(()=>fs.writeFileSync(${JSON.stringify(go)},"1"),1300);\nsetTimeout(()=>process.exit(0),3600);\n`);
  await chmod(fakeOpenclaw, 0o755);
  const terminal = spawn(path.join(macos, "Terminal"), [], { stdio: "ignore" });
  const job = { eventWord: "0123456789abcdef0123456789abcdef", openclawPath: fakeOpenclaw, args: [], prompt: "P", cwd: work, budgetSeconds: 30, terminals: true };
  const child = spawn(process.execPath, [RUNNER], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH } });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const closed = new Promise((resolve) => child.once("close", resolve));
  let sleepPid = 0;
  try {
    child.stdin.write(`${JSON.stringify(job)}\n`);
    assert.equal(await closed, 0);
    sleepPid = Number(await (await import("node:fs/promises")).readFile(path.join(work, "child.pid"), "utf8"));
    const line = stderr.split("\n").find((l) => l.includes("terminalUsed"));
    assert.ok(line, `an event line was written: ${stderr}`);
    const event = askEventFromLine(line, WORD);
    assert.equal(event.data.terminalUsed, "Terminal");
    assert.match(event.data.program, /^sleep 30/);
    process.kill(sleepPid, 0); // throws if it was ended
  } finally {
    child.kill("SIGKILL");
    terminal.kill("SIGKILL");
    if (sleepPid) try { process.kill(sleepPid, "SIGKILL"); } catch { /* already gone */ }
    await rm(work, { recursive: true, force: true });
  }
});

// ---- 8: Stop is quick for the OpenClaw runner too -----------------------------------------------------------------------
test("8: a Stop (SIGTERM) while a question is open ends the runner in under half a second, and the open question ends as stopped", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "aoss-"));
  const fakeOpenclaw = path.join(work, "openclaw");
  // The question must come from a real program below OpenClaw that said hello, as the gate does. A made-up pid is refused at the first look at the
  // processes ("other_step"), and on a fast computer that look is over before the Stop.
  const gatePidFile = path.join(work, "gate.pid");
  await writeFile(fakeOpenclaw, `#!${process.execPath}
const gate = require("node:child_process").spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
require("node:fs").writeFileSync(${JSON.stringify(gatePidFile)}, String(gate.pid));
process.stdin.resume();setInterval(()=>{},1000);
`);
  await chmod(fakeOpenclaw, 0o755);
  const gdir = path.join(os.tmpdir(), `aosg-s${process.pid}${Math.random().toString(36).slice(2, 6)}`);
  const gate = { dir: gdir, socket: path.join(gdir, "g.sock"), token: "S".repeat(32) };
  const job = { eventWord: "0123456789abcdef0123456789abcdef", openclawPath: fakeOpenclaw, args: [], prompt: "P", cwd: work, budgetSeconds: 60, gate, terminals: true };
  const child = spawn(process.execPath, [RUNNER], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH } });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    child.stdin.write(`${JSON.stringify(job)}\n`);
    for (let i = 0; i < 200 && !existsSync(gate.socket); i += 1) await sleep(10);
    let pid = 0;
    for (let i = 0; i < 200 && !pid; i += 1) {
      pid = Number(await readFile(gatePidFile, "utf8").catch(() => 0));
      if (!pid) await sleep(10);
    }
    await talk(gate.socket, [{ token: gate.token, kind: "hello", pid }]);
    const pending = talk(gate.socket, [{ token: gate.token, kind: "app", app: "Claude", group: "other", text: "t", pid }]).catch(() => "closed");
    for (let i = 0; i < 200 && !stderr.includes('"ask"'); i += 1) await sleep(10);
    assert.match(stderr, /"type":"ask"/, "the question is open");
    await sleep(600); // more than one look at the processes: the question stays open by itself
    assert.doesNotMatch(stderr, /"type":"asked"/, "only the Stop ends it");
    const before = performance.now();
    child.kill("SIGTERM");
    await closed;
    const took = performance.now() - before;
    assert.ok(took < 500, `Stop took ${took.toFixed(0)} ms`);
    assert.match(stderr, /"by":"stopped"/);
    await pending;
  } finally {
    child.kill("SIGKILL");
    await rm(work, { recursive: true, force: true });
  }
});
