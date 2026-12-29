// Both halves joined, with nothing faked in between: the REAL task manager, the REAL run manager, the REAL runner program
// (openclaw-task-runner.mjs / hermes-task-runner.mjs) and, for OpenClaw, the REAL screen gate. Only the outside is fake:
// a fake `openclaw` that starts the gate exactly as the config override says (like OpenClaw does), a fake screen driver that
// speaks MCP and writes down every call it gets, and a fake Hermes gateway. Nothing real is started.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "node:test";
import { test } from "./helpers/posix-test.js";
import hermes from "../server/runtime/agents/hermes.js";
import openclaw from "../server/runtime/agents/openclaw.js";
import { createRunManager } from "../server/runtime/runs/run-manager.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { makeFakeHermes, startFakeGateway } from "./helpers/fake-gateway.js";
import { makeTaskStack, sleep, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

// An adapter that can only do what a test gives it: it never looks for, or starts, a real helper.
const plainAdapter = (id, label, extra = {}) => ({
  id,
  label,
  detect: async () => ({ installed: true, path: `/fake/${id}`, version: "1", features: {} }),
  taskSupport: () => ({ ok: true }),
  buildTaskRun: async () => {
    throw new Error("not used in this test");
  },
  ...extra
});

const FULL = (agent) => ({ agent, task: "Open some apps", access: "full", askedBy: "Claude Code" });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readLines = async (file) => {
  try {
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

// The fake screen program: MCP over stdio, the real answers of the real one (version 0.82.1) in their real shape. Every tools/call it
// gets is appended to calls.log; its own pid goes to driver.pid.
function driverSource(dir) {
  return `
const fs = require("fs");
fs.writeFileSync(${JSON.stringify(path.join(dir, "driver.pid"))}, String(process.pid));
let buf = "";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  for (let n = buf.indexOf("\\n"); n >= 0; n = buf.indexOf("\\n")) {
    const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-driver", version: "0.82.1" } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "apps" }, { name: "computer" }, { name: "browser" }, { name: "recording" }] } });
    else if (m.method === "tools/call") {
      fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.log"))}, JSON.stringify({ name: m.params.name, arguments: m.params.arguments }) + "\\n");
      const a = m.params.arguments || {};
      const text = typeof a.launch === "string" ? "Selected " + a.launch + " (pid " + process.pid + "). Observe it with computer({})." : "ok";
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text }], isError: false } });
    } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
});
setInterval(() => {}, 1000);
`;
}

// The fake `openclaw`: takes the screen server from --config-override and starts it like OpenClaw does, then makes the calls of ops.json
// one after the other (writing every answer to replies.log). "hold" keeps it alive afterwards. It never closes the gate's input itself:
// when it ends, that is the operating system's doing.
function openclawSource(dir) {
  return `#!${process.execPath}
const fs = require("fs"), path = require("path"), { spawn } = require("child_process");
const dir = ${JSON.stringify(dir)};
const { ops, hold } = JSON.parse(fs.readFileSync(path.join(dir, "ops.json"), "utf8"));
const cfg = JSON.parse(process.argv[process.argv.indexOf("--config-override") + 1]);
const screen = cfg.mcp.servers.screen;
process.stdin.resume();
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  const gate = spawn(screen.command, screen.args, { env: { ...process.env, ...screen.env }, stdio: ["pipe", "pipe", "inherit"] });
  fs.writeFileSync(path.join(dir, "gate.pid"), String(gate.pid));
  let buf = ""; const waiting = new Map();
  gate.stdout.setEncoding("utf8");
  gate.stdout.on("data", (c) => { buf += c; for (let n = buf.indexOf("\\n"); n >= 0; n = buf.indexOf("\\n")) { const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1); waiting.get(m.id)?.(m); } });
  const rpc = (id, method, params) => new Promise((resolve) => { waiting.set(id, resolve); gate.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); });
  (async () => {
    await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    let id = 10;
    for (const op of ops) {
      const reply = await rpc(++id, "tools/call", { name: op.tool || "apps", arguments: op.arguments });
      fs.appendFileSync(path.join(dir, "replies.log"), JSON.stringify({ isError: reply.result?.isError === true, text: reply.result?.content?.[0]?.text || "" }) + "\\n");
    }
    if (hold) { fs.writeFileSync(path.join(dir, "holding"), "1"); setInterval(() => {}, 1000); return; }
    process.stdout.write(JSON.stringify({ ok: true, status: "ok", final: "All done." }));
    process.exit(0);
  })();
});
`;
}

async function openclawParts(ops, hold = false) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aosi-"));
  await writeFile(path.join(dir, "driver.cjs"), driverSource(dir));
  await writeFile(path.join(dir, "driver"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "driver.cjs")}"\n`);
  await chmod(path.join(dir, "driver"), 0o755);
  await writeFile(path.join(dir, "ops.json"), JSON.stringify({ ops, hold }));
  await writeFile(path.join(dir, "openclaw"), openclawSource(dir));
  await chmod(path.join(dir, "openclaw"), 0o755);
  const detected = { installed: true, path: path.join(dir, "openclaw"), version: "2026.12.22", features: { agentExec: true, messageFile: true, cwd: true, json: true, configOverride: true, timeout: true } };
  const adapter = {
    ...plainAdapter("openclaw", "OpenClaw"),
    detect: async () => detected,
    taskSupport: () => ({ ok: true, screen: true }),
    fullHasScreen: () => true,
    buildTaskRun: (args) => openclaw.buildTaskRun({ ...args, detected, screenDriver: { command: path.join(dir, "driver"), version: "0.82.1" } })
  };
  return { dir, adapter, calls: () => readLines(path.join(dir, "calls.log")), replies: () => readLines(path.join(dir, "replies.log")), pid: (name) => Number(existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : 0) };
}

async function withStack(adapters, fn, overrides = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "aosi-home-"));
  const previous = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  const runManager = createRunManager();
  const s = await makeTaskStack({ runManager, adapters, fullHasScreen: () => true, ...overrides });
  s.realRuns = runManager;
  try {
    return await fn(s);
  } finally {
    for (const run of await runManager.listRuns?.().catch(() => []) || []) await runManager.stopRun(run.id).catch(() => {});
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    await rm(home, { recursive: true, force: true });
    await rm(s.dir, { recursive: true, force: true });
  }
}

async function start(s, agent) {
  const { task } = await s.manager.ask(FULL(agent));
  assert.equal((await s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint })).ok, true);
  return task.id;
}
const openQuestion = (s, id) => until(async () => (await s.manager.get(id)).stepQuestion, { timeoutMs: 20000 });

test("11 OpenClaw: a question shows in the task view; Yes reaches the gate and the driver gets the call; No: the driver never gets it", async () => {
  const parts = await openclawParts([{ arguments: { launch: "Terminal" } }, { arguments: { launch: "iTerm" } }]);
  try {
    await withStack({ hermes: plainAdapter("hermes", "Hermes Agent"), openclaw: parts.adapter }, async (s) => {
      const id = await start(s, "openclaw");
      const first = await openQuestion(s, id);
      assert.equal(first.kind, "app");
      assert.equal(first.app, "Terminal");
      assert.equal(first.group, "terminal");
      assert.equal((await s.manager.answerStep(id, { questionId: first.id, allow: true })).ok, true);
      const second = await until(async () => {
        const q = (await s.manager.get(id)).stepQuestion;
        return q && q.id !== first.id ? q : null;
      }, { timeoutMs: 20000 });
      assert.equal(second.app, "iTerm");
      assert.equal((await s.manager.answerStep(id, { questionId: second.id, allow: false })).ok, true);
      const done = await until(async () => {
        const v = await s.manager.get(id);
        return v.state !== "working" ? v : null;
      }, { timeoutMs: 20000 });
      assert.equal(done.state, "done");
      assert.deepEqual((await parts.calls()).map((c) => c.arguments), [{ launch: "Terminal" }], "the driver got the Yes and never the No");
      const replies = await parts.replies();
      assert.match(replies[0].text, /^Selected Terminal \(pid \d+\)/);
      assert.equal(replies[1].isError, true);
      assert.match(done.note, /1 step was not allowed/);
    });
  } finally {
    await rm(parts.dir, { recursive: true, force: true });
  }
});

test("11 Hermes: a question shows in the task view; Yes: the gateway gets 'once'; No: it gets 'deny'", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aosi-h-"));
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway({
    onSubmit: async ({ emit }) => {
      emit("tool.start", { tool_name: "terminal", args: { command: "rm -rf build" }, tool_call_id: "c1" });
      emit("approval.request", { prompt_id: "p1", command: "rm -rf build" });
      for (let i = 0; i < 400 && gateway.callsOf("approval.respond").length < 1; i += 1) await sleep(25);
      await sleep(150);
      emit("tool.complete", { tool_name: "terminal", tool_call_id: "c1", result: "ok", is_error: false });
      emit("tool.start", { tool_name: "terminal", args: { command: "rm -rf dist" }, tool_call_id: "c2" });
      emit("approval.request", { prompt_id: "p2", command: "rm -rf dist" });
      for (let i = 0; i < 400 && gateway.callsOf("approval.respond").length < 2; i += 1) await sleep(25);
      emit("tool.complete", { tool_name: "terminal", tool_call_id: "c2", result: "no", is_error: false });
      emit("message.complete", { text: "Done.\nChecked: x\nNot checked: y", outcome: "completed", usage: { input: 1, output: 1, model: "m" } });
    }
  });
  const detected = { installed: true, path: hermesPath, version: "1", features: {} };
  const adapter = {
    ...plainAdapter("hermes", "Hermes Agent"),
    detect: async () => detected,
    interruptTask: hermes.interruptTask,
    buildTaskRun: async (args) => {
      const plan = await hermes.buildTaskRun({ ...args, detected });
      return { ...plan, env: { ...plan.env, FAKE_GATEWAY_URL: gateway.url } };
    }
  };
  try {
    await withStack({ hermes: adapter, openclaw: plainAdapter("openclaw", "OpenClaw") }, async (s) => {
      const id = await start(s, "hermes");
      const first = await openQuestion(s, id);
      assert.equal(first.kind, "command");
      assert.match(first.text, /rm -rf build/);
      assert.equal((await s.manager.answerStep(id, { questionId: first.id, allow: true })).ok, true);
      const second = await until(async () => {
        const q = (await s.manager.get(id)).stepQuestion;
        return q && q.id !== first.id ? q : null;
      }, { timeoutMs: 20000 });
      assert.match(second.text, /rm -rf dist/);
      assert.equal((await s.manager.answerStep(id, { questionId: second.id, allow: false })).ok, true);
      const done = await until(async () => {
        const v = await s.manager.get(id);
        return v.state !== "working" ? v : null;
      }, { timeoutMs: 20000 });
      assert.equal(done.state, "done");
      assert.deepEqual(gateway.callsOf("approval.respond").map((c) => c.params.choice), ["once", "deny"]);
    });
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- 7: the gate and its driver end ----------------------------------------------------------------------------------------
async function endedWith(parts, how) {
  await withStack({ hermes: plainAdapter("hermes", "Hermes Agent"), openclaw: parts.adapter }, async (s) => {
    const id = await start(s, "openclaw");
    // the helper has made its call (so the gate and the screen program run), and keeps working ("hold") or is about to end
    await until(async () => (await parts.replies()).length >= 1 && parts.pid("driver.pid") > 1, { timeoutMs: 20000 });
    const gatePid = parts.pid("gate.pid");
    const driverPid = parts.pid("driver.pid");
    assert.ok(gatePid > 1 && driverPid > 1, "both were started");
    if (how !== "end") assert.ok(alive(gatePid) && alive(driverPid), "both run while the helper works");
    if (how === "stop") await s.manager.stop(id, { byPerson: true });
    else if (how === "off") s.env.offs += 1; // app control was switched off while the task works
    await until(async () => (await s.manager.get(id)).state !== "working", { timeoutMs: 20000 });
    await until(() => !alive(gatePid) && !alive(driverPid), { timeoutMs: 8000 }).catch(() => {});
    assert.equal(alive(gatePid), false, "the gate has ended");
    assert.equal(alive(driverPid), false, "the screen program has ended");
  });
}

test("7: a Stop ends the gate and the screen program it started", async () => {
  const parts = await openclawParts([{ arguments: { launch: "Safari" } }], true);
  try {
    await endedWith(parts, "stop");
  } finally {
    await rm(parts.dir, { recursive: true, force: true });
  }
});

test("7: the end of the task ends the gate and the screen program", async () => {
  const parts = await openclawParts([{ arguments: { launch: "Safari" } }], false);
  try {
    await endedWith(parts, "end");
  } finally {
    await rm(parts.dir, { recursive: true, force: true });
  }
});

test("7: when app control is switched off the task is stopped and the gate and the screen program end", async () => {
  const parts = await openclawParts([{ arguments: { launch: "Safari" } }], true);
  try {
    await endedWith(parts, "off");
  } finally {
    await rm(parts.dir, { recursive: true, force: true });
  }
});
