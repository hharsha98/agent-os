// The small Hermes gateway client: reading the attach answer, refusing addresses that are not on this computer, never
// letting the single-use credential out, and a Stop that survives a stale generation.
import assert from "node:assert/strict";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { attachArgs, connectGateway, interruptHermesSession, interruptSession, parseAttach, workState } from "../server/runtime/agents/hermes-gateway.js";
import { FAKE_SECRET, makeFakeHermes, newTempDir, readLog, removeDir, startFakeGateway } from "./helpers/fake-gateway.js";

test("attachArgs: json always, start and timeout only when asked", () => {
  assert.deepEqual(attachArgs(), ["gateway", "attach", "--json"]);
  assert.deepEqual(attachArgs({ start: true, timeoutSeconds: 4.2 }), ["gateway", "attach", "--json", "--start", "--timeout", "5"]);
});

test("parseAttach: reads both field spellings and ignores notice lines", () => {
  const good = { url: "ws://127.0.0.1:9/api/ws", protocols: ["a.b"] };
  assert.deepEqual(parseAttach(JSON.stringify(good)), good);
  assert.deepEqual(parseAttach(`notice\n${JSON.stringify({ ws_url: "ws://localhost:9/x", subprotocols: ["p"] })}\n`), {
    url: "ws://localhost:9/x",
    protocols: ["p"]
  });
  assert.equal(parseAttach(JSON.stringify({ url: "ws://[::1]:9/x", protocols: "single" })).protocols[0], "single");
});

test("parseAttach: refuses an address that is not on this computer, and anything it cannot read", () => {
  for (const url of ["wss://127.0.0.1:9/x", "ws://example.com/x", "ws://192.168.1.4:9/x", "http://127.0.0.1/x", "nonsense"]) {
    assert.throws(() => parseAttach(JSON.stringify({ url, protocols: [FAKE_SECRET] })), (error) => {
      assert.ok(!error.message.includes(FAKE_SECRET), "the credential is never in an error");
      return true;
    });
  }
  assert.throws(() => parseAttach("not json at all"));
  assert.throws(() => parseAttach(JSON.stringify({ url: "ws://127.0.0.1:9/x", protocols: [] })));
});

async function setup(script) {
  const dir = await newTempDir();
  const hermes = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const log = path.join(dir, "log.jsonl");
  const env = { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: log };
  return { dir, hermes, gateway, log, env, cleanup: async () => (await gateway.close(), await removeDir(dir)) };
}

test("connectGateway: attaches with --start, signs in with the credential, calls and events work", async () => {
  const s = await setup();
  try {
    const gw = await connectGateway({ hermesPath: s.hermes, env: s.env, start: true, timeoutMs: 5000 });
    const described = await gw.rpc("runtime.describe", {});
    assert.ok(described.session_create.parameters.includes("toolsets"));
    const events = [];
    gw.onEvent((event) => events.push(event));
    s.gateway.emit("message.interim", { text: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(events[0].type, "message.interim");
    await assert.rejects(gw.rpc("nope", {}), (error) => {
      assert.equal(error.code, -32601);
      assert.ok(!error.message.includes(FAKE_SECRET));
      return true;
    });
    gw.close();
    await gw.closed;
    const log = await readLog(s.log);
    assert.ok(log.some((args) => args.includes("--start") && args.includes("--json")));
  } finally {
    await s.cleanup();
  }
});

test("connectGateway: the older field names work, a remote address and a failed attach never leak the credential", async () => {
  const s = await setup();
  try {
    const gw = await connectGateway({ hermesPath: s.hermes, env: { ...s.env, FAKE_ATTACH_MODE: "old" }, timeoutMs: 5000 });
    gw.close();
    for (const mode of ["remote", "fail"]) {
      await assert.rejects(connectGateway({ hermesPath: s.hermes, env: { ...s.env, FAKE_ATTACH_MODE: mode }, timeoutMs: 5000 }), (error) => {
        assert.ok(!String(error.message).includes(FAKE_SECRET), mode);
        assert.ok(!JSON.stringify(error).includes(FAKE_SECRET), mode);
        return true;
      });
    }
  } finally {
    await s.cleanup();
  }
});

test("connectGateway: without a global WebSocket it says what is needed", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  delete globalThis.WebSocket;
  try {
    await assert.rejects(connectGateway({ hermesPath: "/nope", env: {} }), /This needs Node 22 or newer\./);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
  }
});

test("interruptSession: resumes first and retries on stale_generation with the new number", async () => {
  const s = await setup({ staleOnce: true });
  try {
    s.gateway.state.running = true;
    const gw = await connectGateway({ hermesPath: s.hermes, env: s.env, timeoutMs: 5000 });
    const result = await interruptSession(gw, "sess1", { waitMs: 2000 });
    assert.deepEqual(result, { interrupted: true, ended: true });
    const interrupts = s.gateway.callsOf("session.interrupt");
    assert.equal(interrupts.length, 2, "one stale, one good");
    assert.equal(interrupts[0].params.execution_generation, 1);
    assert.equal(interrupts[1].params.execution_generation, 2);
    gw.close();
  } finally {
    await s.cleanup();
  }
});

test("interruptSession: an idle session is not interrupted, and a slow stop is waited for", async () => {
  const s = await setup({ interruptTakesMs: 500 });
  try {
    const gw = await connectGateway({ hermesPath: s.hermes, env: s.env, timeoutMs: 5000 });
    assert.deepEqual(await interruptSession(gw, "sess1"), { interrupted: false, ended: true });
    assert.equal(s.gateway.callsOf("session.interrupt").length, 0);
    s.gateway.state.running = true;
    const started = Date.now();
    assert.deepEqual(await interruptSession(gw, "sess1", { waitMs: 3000 }), { interrupted: true, ended: true });
    assert.ok(Date.now() - started >= 400, "it waited until the work had ended");
    s.gateway.state.running = true;
    s.gateway.state.running = true;
    const stuck = await startFakeGateway({ interruptTakesMs: 60_000 });
    stuck.state.running = true;
    const env2 = { ...s.env, FAKE_GATEWAY_URL: stuck.url };
    const gw2 = await connectGateway({ hermesPath: s.hermes, env: env2, timeoutMs: 5000 });
    assert.deepEqual(await interruptSession(gw2, "sess1", { waitMs: 500 }), { interrupted: true, ended: false });
    gw2.close();
    await stuck.close();
    gw.close();
  } finally {
    await s.cleanup();
  }
});

// Real Hermes has `running` and `pending`, no execution_state. Agent OS once read that missing field as "ended": it sent no
// interrupt, said "Hermes confirmed the work has ended", and Hermes pressed on in the app for ten more seconds.
test("workState: only a clear running:false with nothing waiting is idle", () => {
  assert.equal(workState({ running: true, pending: [] }), "running");
  assert.equal(workState({ running: false, pending: [] }), "idle");
  assert.equal(workState({ running: false, pending: [{ status: "queued" }] }), "queued");
  for (const odd of [undefined, null, {}, { execution_state: "ready" }, { running: null }, { running: "false" }]) assert.equal(workState(odd), "unknown");
});

test("interruptSession: an answer that does not say whether Hermes works is never taken as ended", async () => {
  const s = await setup({ resumeSaysNothing: true });
  try {
    s.gateway.state.running = true;
    const gw = await connectGateway({ hermesPath: s.hermes, env: s.env, timeoutMs: 5000 });
    assert.deepEqual(await interruptSession(gw, "sess1", { waitMs: 600 }), { interrupted: true, ended: false });
    assert.equal(s.gateway.callsOf("session.interrupt").length, 1, "the interrupt is sent all the same, once");
    gw.close();
  } finally {
    await s.cleanup();
  }
});

test("interruptSession: text that still waits is not 'ended'; it is interrupted as soon as it begins", async () => {
  const s = await setup();
  try {
    s.gateway.state.pending = [{ status: "queued" }];
    const gw = await connectGateway({ hermesPath: s.hermes, env: s.env, timeoutMs: 5000 });
    setTimeout(() => Object.assign(s.gateway.state, { pending: [], running: true }), 500);
    assert.deepEqual(await interruptSession(gw, "sess1", { waitMs: 4000 }), { interrupted: true, ended: true });
    assert.equal(s.gateway.callsOf("session.interrupt").length, 1);
    gw.close();
  } finally {
    await s.cleanup();
  }
});

test("interruptHermesSession: interrupts through a fresh connection, and never throws", async () => {
  const s = await setup();
  try {
    s.gateway.state.running = true;
    assert.deepEqual(await interruptHermesSession({ hermesPath: s.hermes, env: s.env, sessionId: "sess1" }), { ended: true });
    assert.equal(s.gateway.callsOf("session.interrupt").length, 1);
    const bad = await interruptHermesSession({ hermesPath: path.join(s.dir, "missing"), env: s.env, sessionId: "x", timeoutMs: 1500 });
    assert.equal(bad.ended, false);
    assert.equal(typeof bad.error, "string");
    assert.ok(!bad.error.includes(FAKE_SECRET));
  } finally {
    await s.cleanup();
  }
});
