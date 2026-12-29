// A Hermes task that runs with its own settings (ignore_user_config) is answered with 4001 "unsupported_projection" for process.list and
// process.stop. The turn itself can still be idle. Fake gateway only; nothing real is started.
import assert from "node:assert/strict";
import test from "./helpers/posix-test.js";
import { connectGateway, interruptHermesSession, interruptSession, listProcesses } from "../server/runtime/agents/hermes-gateway.js";
import { FAKE_SECRET, makeFakeHermes, newTempDir, removeDir, startFakeGateway } from "./helpers/fake-gateway.js";

async function withGateway(script, fn) {
  const dir = await newTempDir();
  const hermesPath = await makeFakeHermes(`${dir}/bin`);
  const server = await startFakeGateway(script);
  const env = { ...process.env, FAKE_GATEWAY_URL: server.url };
  const gw = await connectGateway({ hermesPath, env });
  try {
    await fn({ gw, server, hermesPath, env });
  } finally {
    gw.close();
    await server.close();
    await removeDir(dir);
  }
}

test("fake gateway: the secret is only a test value", () => assert.ok(FAKE_SECRET.length > 10));

test("listProcesses: 4001 unsupported_projection is told apart; another code or another message is not", async () => {
  await withGateway({ processList: "unsupported" }, async ({ gw }) => {
    assert.deepEqual(await listProcesses(gw, "sess1"), { ok: false, running: [], why: "code 4001", unsupported: true });
  });
  await withGateway({ processList: "unsupported-other" }, async ({ gw }) => {
    const answer = await listProcesses(gw, "sess1");
    assert.equal(answer.ok, false);
    assert.equal(answer.unsupported, undefined, "the message must be exactly unsupported_projection");
  });
});

test("interruptSession with processes: an idle turn and 4001 on process.stop -> idle, programsUnsupported, not ended", async () => {
  await withGateway({ processStop: "unsupported" }, async ({ gw, server }) => {
    server.state.running = false;
    assert.deepEqual(await interruptSession(gw, "sess1", { processes: true }), { interrupted: false, ended: false, idle: true, programsUnsupported: true });
  });
  await withGateway({ processList: "unsupported" }, async ({ gw, server }) => {
    server.state.running = false;
    server.state.processes.push({ command: "x", status: "running" });
    const result = await interruptSession(gw, "sess1", { processes: true });
    assert.equal(result.programsUnsupported, true, "process.list with 4001 is the same");
    assert.equal(result.ended, false);
  });
});

test("interruptSession with processes: every other error stays 'not ended' with no programsUnsupported", async () => {
  await withGateway({ processStop: "unsupported-other" }, async ({ gw, server }) => {
    server.state.running = false;
    assert.deepEqual(await interruptSession(gw, "sess1", { processes: true }), { interrupted: false, ended: false });
  });
  await withGateway({ processStop: "missing" }, async ({ gw, server }) => {
    server.state.running = false;
    assert.deepEqual(await interruptSession(gw, "sess1", { processes: true }), { interrupted: false, ended: false });
  });
});

test("interruptSession: a turn that does not end is never 'idle', even when process.stop would say 4001; plain sessions are unchanged", async () => {
  await withGateway({ processStop: "unsupported", interruptTakesMs: 5000 }, async ({ gw, server }) => {
    server.state.running = true;
    const result = await interruptSession(gw, "sess1", { processes: true, waitMs: 400 });
    assert.equal(result.ended, false);
    assert.equal(result.idle, undefined);
    assert.equal(result.programsUnsupported, undefined);
  });
  await withGateway({}, async ({ gw, server }) => {
    server.state.running = false;
    assert.deepEqual(await interruptSession(gw, "sess1", { processes: true }), { interrupted: false, ended: true });
    assert.deepEqual(await interruptSession(gw, "sess1"), { interrupted: false, ended: true });
  });
});

test("interruptHermesSession passes idle and programsUnsupported on", async () => {
  await withGateway({ processStop: "unsupported" }, async ({ server, hermesPath, env }) => {
    server.state.running = false;
    assert.deepEqual(await interruptHermesSession({ hermesPath, env, sessionId: "sess1", timeoutMs: 4000, processes: true }), { ended: false, idle: true, programsUnsupported: true });
  });
  await withGateway({}, async ({ server, hermesPath, env }) => {
    server.state.running = false;
    assert.deepEqual(await interruptHermesSession({ hermesPath, env, sessionId: "sess1", timeoutMs: 4000, processes: true }), { ended: true });
  });
});

// ---- the line the runner writes for a program that is still running ----------------------------------------------------------
import hermes from "../server/runtime/agents/hermes.js";

let planOnce;
const parseWith = async (object) => {
  planOnce ||= await hermes.buildTaskRun({ taskId: "t", task: "x", access: "full", apps: [], detected: { path: "/h" }, runDir: "/tmp" });
  return planOnce.parseLine(JSON.stringify(object), "stdout");
};

test("parseLine: a programs line carries pid, start and wrapper on, and only when they are well formed", async () => {
  const start = "Mon Dec 28 10:05:03 2026";
  const [event] = await parseWith({ type: "programs", checked: true, command: "sleep 71", pid: 4242, start });
  assert.deepEqual(event.data, { leftover: "sleep 71", pid: 4242, start });
  const [wrapped] = await parseWith({ type: "programs", checked: true, command: "/bin/zsh -lic set +m; __hermes_exit_file=x", pid: 4241, start, wrapper: true });
  assert.deepEqual(wrapped.data, { leftover: "/bin/zsh -lic set +m; __hermes_exit_file=x", pid: 4241, start, wrapper: true });
  assert.ok(!wrapped.text.includes("__hermes"), "the wrapper line is never worded");
  for (const bad of [{ pid: 1, start }, { pid: "7", start }, { pid: 1.5, start }, { pid: 5, start: "x".repeat(41) }, { pid: 5, start: 7 }, { pid: 5 }, { start }]) {
    const [odd] = await parseWith({ type: "programs", checked: true, command: "x", ...bad });
    assert.deepEqual(odd.data, { leftover: "x" }, JSON.stringify(bad));
  }
  const [old] = await parseWith({ type: "programs", checked: true, command: "npm run dev" });
  assert.deepEqual(old.data, { leftover: "npm run dev" }, "a line of the old version still reads the same");
  assert.equal((await parseWith({ type: "programs", checked: false, why: "ambiguous" }))[0].data.why, "ambiguous");
});
