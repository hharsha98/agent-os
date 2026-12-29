// "Programs on this Mac": the local command (server/runtime/mcp/stdio.mjs), run as a real child process the way another
// app would start it, against a REAL /mcp router and a REAL connection file (server/runtime/mcp/connection-file.js) in this
// process. The task manager is a stand-in (nothing real is started, nothing is opened). Every test has its own temp
// AGENT_OS_HOME. The open command is a fake script and only ever called under NODE_ENV=test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import express from "express";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bundleMcpStdio, PLUGIN_COPY } from "../scripts/build-mcp-stdio.mjs";
import { hostAllowlistMiddleware, originCheckMiddleware } from "../server/runtime/local-session.js";
import { createConnectionFile, newLocalKey } from "../server/runtime/mcp/connection-file.js";
import { createMcpRouter } from "../server/runtime/mcp/server.js";
import {
  APP_BUNDLE_ID,
  CALL_LIMIT_MS,
  CONNECTION_FILE_NAME,
  createBridge,
  createLineReader,
  notOpenText,
  parseArgs,
  portOfUrl,
  readConnection,
  resolveHome
} from "../server/runtime/mcp/stdio.mjs";
import { META_CAPABILITIES, META_CLIENT, META_VERSION, MODERN_VERSION } from "../server/runtime/mcp/protocol.js";
import { STDIO_TOOLS, TOOLS, localConnectName } from "../server/runtime/mcp/tool-definitions.js";
import { setLocalKeyHash, setMcpLocalConnect } from "../server/runtime/mcp-access.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STDIO_FILE = path.join(root, "server", "runtime", "mcp", "stdio.mjs");
const isWindows = process.platform === "win32";
const posixSkip = { skip: isWindows ? "POSIX file modes and shell scripts" : false };
const macSkip = { skip: process.platform === "darwin" ? false : "the app is opened on macOS only" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NAME = localConnectName(process.platform);
const NOT_OPEN = "Agent OS is not open, so nothing was started. Tell the person, and offer to open it with open_agent_os. Open it only if they agree.";
const NOT_OPEN_MISSING = `${NOT_OPEN} If it is open, turn on "${NAME}" under Safety, Connected apps.`;

// ---- a home, an app and a stand-in for the task manager -------------------------------------------------------------

async function withHome(fn) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-os-stdio-")));
  const names = ["AGENT_OS_HOME", "HERMES_AGENT_OS_REQUIRE_AUTH", "HERMES_AGENT_OS_PUBLIC_MODE", "DEMO_PUBLIC", "HERMES_AGENT_OS_DEMO_PUBLIC"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.AGENT_OS_HOME = home;
  try {
    return await fn(home);
  } finally {
    setLocalKeyHash(null);
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

function view(id, state = "waiting_for_yes") {
  return { id, state, agent: "hermes", access: "talk", apps: [], task: "say hi", elapsedSeconds: 0, expiresAt: null, activity: [], answer: null, toolsUsed: [], note: "" };
}

// Never starts anything. Records what it was asked. waitForChange waits until released, aborted, or `autoMs` has passed.
function stubTasks({ autoMs = null } = {}) {
  const api = {
    asks: [],
    waits: [],
    aborted: [],
    stops: [],
    gates: new Map(),
    release(id) {
      api.gates.get(id)?.();
    },
    async ask(input) {
      api.asks.push(input);
      return { ok: true, task: view("task_stub_00000001") };
    },
    async get(id) {
      return view(id);
    },
    waitForChange(id, { seconds, signal } = {}) {
      api.waits.push({ id, seconds });
      return new Promise((resolve) => {
        const done = (state) => resolve(view(id, state));
        api.gates.set(id, () => done("done"));
        if (autoMs !== null) setTimeout(() => done("done"), autoMs);
        signal?.addEventListener("abort", () => {
          api.aborted.push(id);
          done("working");
        });
      });
    },
    async stop(id) {
      api.stops.push(id);
      return view(id, "cancelled");
    }
  };
  return api;
}

const stubRuns = { listRuns: async () => [], getRun: async () => null };

// A real /mcp router on a local port, behind the same Host and Origin checks, plus the real connection-file manager.
async function startApp(home, { tasks = stubTasks() } = {}) {
  const app = express();
  app.use(hostAllowlistMiddleware());
  app.use(originCheckMiddleware());
  app.use("/mcp", createMcpRouter({ manager: stubRuns, tasks }));
  let server = null;
  const file = createConnectionFile({ getPort: () => server?.address().port });
  const control = {
    tasks,
    home,
    get port() {
      return server?.address().port;
    },
    async start() {
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      await setMcpLocalConnect(true);
      await file.sync();
    },
    // "The app was quit": the connection is cut mid-request and the file goes.
    async stop() {
      await file.remove();
      server?.closeAllConnections?.();
      await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
      server = null;
    },
    // The connections die, the file stays (a crash).
    async crash() {
      server?.closeAllConnections?.();
      await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
      server = null;
    },
    sync: () => file.sync()
  };
  await control.start();
  return control;
}

// ---- the program as another app starts it ---------------------------------------------------------------------------------

function cleanEnv(extra = {}) {
  const env = { ...process.env, NODE_ENV: "test", ...extra };
  for (const name of ["AGENT_OS_HOME", "HERMES_AGENT_OS_HOME", "AGENT_OS_OPEN_COMMAND", "AGENT_OS_OPEN_WAIT_MS"]) if (extra[name] === undefined) delete env[name];
  return env;
}

function startStdio({ args = [], env = {}, script = STDIO_FILE } = {}) {
  const child = spawn(process.execPath, [script, ...args], { env: cleanEnv(env), stdio: ["pipe", "pipe", "pipe"] });
  const out = { raw: "", lines: [], parsed: [], stderr: "", waiters: [] };
  let exitCode = undefined;
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => { exitCode = code; resolve({ code, signal }); }));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out.raw += chunk;
    let at;
    while ((at = out.raw.indexOf("\n")) !== -1) {
      const line = out.raw.slice(0, at);
      out.raw = out.raw.slice(at + 1);
      out.lines.push(line);
      let message = null;
      try {
        message = JSON.parse(line);
      } catch {
        message = { __notJson: line.slice(0, 80) };
      }
      out.parsed.push(message);
      for (const waiter of [...out.waiters]) if (waiter.test(message)) waiter.resolve(message);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { out.stderr += chunk; });
  child.stdin.on("error", () => {});
  const api = {
    child,
    out,
    exited,
    exitCode: () => exitCode,
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    sendRaw(text) {
      child.stdin.write(text);
    },
    // The first message (already seen or still to come) that passes `test`.
    until(test, timeoutMs = 10000) {
      const seen = out.parsed.find(test);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const waiter = { test, resolve: (message) => { clearTimeout(timer); out.waiters.splice(out.waiters.indexOf(waiter), 1); resolve(message); } };
        const timer = setTimeout(() => {
          out.waiters.splice(out.waiters.indexOf(waiter), 1);
          reject(new Error(`no answer in ${timeoutMs} ms; got ${JSON.stringify(out.parsed).slice(0, 600)}; stderr ${out.stderr.slice(0, 300)}`));
        }, timeoutMs);
        out.waiters.push(waiter);
      });
    },
    answer: (id, timeoutMs) => api.until((message) => message.id === id, timeoutMs),
    async call(id, method, params) {
      api.send({ jsonrpc: "2.0", id, method, params });
      return api.answer(id);
    },
    async end() {
      child.stdin.end();
      return exited;
    },
    async kill() {
      if (exitCode === undefined) child.kill("SIGKILL");
      await exited;
    }
  };
  return api;
}

async function withStdio(options, fn) {
  const program = startStdio(options);
  try {
    return await fn(program);
  } finally {
    await program.kill();
  }
}

const modernMeta = (clientName) => ({
  [META_VERSION]: MODERN_VERSION,
  [META_CAPABILITIES]: {},
  ...(clientName ? { [META_CLIENT]: { name: clientName, version: "1" } } : {})
});
const modernCall = (name, args = {}, clientName) => ({ name, arguments: args, _meta: modernMeta(clientName) });
const textOf = (result) => result.content[0].text;
const LEGACY_INIT = (name = "claude-code") => ({ protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } });

// ---- the handshakes ----------------------------------------------------------------------------------------------------------

// Waits until `count` calls really are inside the app (up to 10 s). A fixed time was too short on a busy computer.
async function callsInApp(app, count) {
  for (let i = 0; i < 400 && app.tasks.waits.length < count; i += 1) await sleep(25);
}

test("the legacy handshake works with the app closed: initialize, initialized, tools/list, ping", posixSkip, async () => {
  await withHome(async (home) => {
    await withStdio({ args: ["--home", home] }, async (program) => {
      const init = await program.call(1, "initialize", LEGACY_INIT());
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "agent-os");
      assert.deepEqual(init.result.capabilities, { tools: {} });
      assert.match(init.result.instructions, /Agent OS runs AI agents/);
      assert.equal(init.result.resultType, undefined);
      program.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const list = await program.call(2, "tools/list");
      assert.deepEqual(list.result.tools.map((tool) => tool.name).sort(), [...TOOLS.map((tool) => tool.name), "open_agent_os"].sort());
      assert.equal(list.result.resultType, undefined, "an older client gets the older shape");
      assert.deepEqual(await program.call(3, "ping"), { jsonrpc: "2.0", id: 3, result: {} });
      // Nothing was written for the notification.
      assert.equal(program.out.parsed.length, 3);
    });
  });
});

test("the modern handshake works with the app closed: server/discover and tools/list with _meta", posixSkip, async () => {
  await withHome(async (home) => {
    await withStdio({ args: ["--home", home] }, async (program) => {
      const found = await program.call(1, "server/discover", { _meta: modernMeta() });
      assert.equal(found.result.resultType, "complete");
      assert.ok(found.result.supportedVersions.includes(MODERN_VERSION));
      assert.equal(found.result._meta["io.modelcontextprotocol/serverInfo"].name, "agent-os");
      const list = await program.call(2, "tools/list", { _meta: modernMeta() });
      assert.equal(list.result.resultType, "complete");
      assert.equal(list.result.tools.length, TOOLS.length + 1);
      // A modern request that leaves out what it must carry is refused in the protocol's own words.
      const bad = await program.call(3, "tools/list", { _meta: { [META_VERSION]: MODERN_VERSION } });
      assert.equal(bad.error.code, -32602);
      const wrong = await program.call(4, "tools/list", { _meta: { [META_VERSION]: "2099-01-01", [META_CAPABILITIES]: {} } });
      assert.equal(wrong.error.code, -32022);
    });
  });
});

test("a second initialize, an unknown method and a stray reply do not hurt it", posixSkip, async () => {
  await withHome(async (home) => {
    await withStdio({ args: ["--home", home] }, async (program) => {
      const one = await program.call(1, "initialize", LEGACY_INIT());
      const two = await program.call(2, "initialize", LEGACY_INIT("codex-tui"));
      assert.equal(one.result.serverInfo.name, two.result.serverInfo.name);
      assert.equal((await program.call(3, "resources/list")).error.code, -32601);
      program.send({ jsonrpc: "2.0", id: 99, result: {} }); // a reply to something it never asked
      assert.deepEqual(await program.call(4, "ping"), { jsonrpc: "2.0", id: 4, result: {} });
      assert.equal(program.exitCode(), undefined, "still running");
    });
  });
});

test("tools/list is the same with the app open and closed, and is the server's tools plus open_agent_os", posixSkip, async () => {
  await withHome(async (home) => {
    const closed = await withStdio({ args: ["--home", home] }, (program) => program.call(1, "tools/list"));
    const app = await startApp(home);
    try {
      const open = await withStdio({ args: ["--home", home] }, (program) => program.call(1, "tools/list"));
      assert.deepEqual(open.result, closed.result);
    } finally {
      await app.stop();
    }
    assert.deepEqual(closed.result.tools, STDIO_TOOLS);
    // The server's own list does not carry the extra tool: it cannot open anything.
    assert.equal(TOOLS.some((tool) => tool.name === "open_agent_os"), false);
    const open = closed.result.tools.find((tool) => tool.name === "open_agent_os");
    assert.deepEqual(open.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  });
});

// ---- when the app is closed -----------------------------------------------------------------------------------------------

test("app closed: a tool call is a normal result with one sentence, for both kinds of client", posixSkip, async () => {
  await withHome(async (home) => {
    await withStdio({ args: ["--home", home] }, async (program) => {
      await program.call(1, "initialize", LEGACY_INIT());
      const legacy = await program.call(2, "tools/call", { name: "give_task", arguments: { agent: "hermes", task: "hi", access: "talk" } });
      assert.equal(legacy.result.isError, true);
      assert.equal(textOf(legacy.result), NOT_OPEN_MISSING);
      assert.equal(legacy.result.resultType, undefined);
      const modern = await program.call(3, "tools/call", modernCall("get_task", { taskId: "task_abcdefghij" }));
      assert.equal(modern.result.isError, true);
      assert.equal(textOf(modern.result), NOT_OPEN_MISSING);
      assert.equal(modern.result.resultType, "complete");
      // Not an error of the protocol itself.
      assert.equal(legacy.error, undefined);
      assert.equal(modern.error, undefined);
    });
  });
});

test("a file with nobody listening, a wrong key, and a connection cut mid-request all say the same short sentence", posixSkip, async () => {
  await withHome(async (home) => {
    const call = (program, id) => program.call(id, "tools/call", { name: "list_runs", arguments: {} });
    // 1. The app crashed: the file is still there, nobody answers.
    const app = await startApp(home);
    await app.crash();
    await withStdio({ args: ["--home", home] }, async (program) => {
      const reply = await call(program, 1);
      assert.equal(textOf(reply.result), NOT_OPEN, "no 'turn on' hint: the file exists");
      assert.equal(reply.result.isError, true);
    });
    // 2. The app answers but this key is not (or no longer) its key.
    const second = await startApp(home);
    const file = JSON.parse(await readFile(path.join(home, CONNECTION_FILE_NAME), "utf8"));
    await writeFile(path.join(home, CONNECTION_FILE_NAME), JSON.stringify({ ...file, key: newLocalKey() }), { mode: 0o600 });
    await withStdio({ args: ["--home", home] }, async (program) => {
      assert.equal(textOf((await call(program, 1)).result), NOT_OPEN);
    });
    // 3. The app is quit while a call waits.
    await second.stop();
    const third = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        program.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_task", arguments: { taskId: "task_abcdefghij", waitSeconds: 30 } } });
        await callsInApp(third, 1);
        assert.equal(third.tasks.waits.length, 1, "the call reached the app");
        await third.crash();
        const reply = await program.answer(5);
        assert.equal(reply.result.isError, true);
        assert.equal(textOf(reply.result), NOT_OPEN);
      });
    } finally {
      await third.stop();
    }
  });
});

test("the program opens nothing and starts nothing by itself: only open_agent_os may open the app", posixSkip, async () => {
  await withHome(async (home) => {
    const record = path.join(home, "open-record.txt");
    const fake = path.join(home, "fake-open.sh");
    await writeFile(fake, `#!/bin/sh\necho "$@" >> "${record}"\n`, { mode: 0o755 });
    await withStdio({ args: ["--home", home], env: { AGENT_OS_OPEN_COMMAND: fake } }, async (program) => {
      await program.call(1, "initialize", LEGACY_INIT());
      await program.call(2, "tools/list");
      await program.call(3, "ping");
      for (const [id, name] of [[4, "list_runs"], [5, "give_task"], [6, "get_task"], [7, "stop_task"], [8, "start_run"]]) {
        const reply = await program.call(id, "tools/call", { name, arguments: {} });
        assert.equal(reply.result.isError, true, name);
      }
      await sleep(200);
    });
    assert.equal(await stat(record).then(() => true, () => false), false, "the open command was never called");
  });
});

// ---- the app open ----------------------------------------------------------------------------------------------------------------

test("app open: a modern and a legacy caller get the app's answer, each in its own shape", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        await program.call(1, "initialize", LEGACY_INIT());
        const legacy = await program.call(2, "tools/call", { name: "list_runs", arguments: {} });
        assert.match(textOf(legacy.result), /No runs have been started from a connected app yet/);
        assert.equal(legacy.result.resultType, undefined);
        assert.equal(legacy.result._meta, undefined);
        const modern = await program.call(3, "tools/call", modernCall("list_runs"));
        assert.match(textOf(modern.result), /No runs have been started/);
        assert.equal(modern.result.resultType, "complete");
        // An unknown tool: a normal refusal for the older kind, a protocol error for the modern one.
        const unknownLegacy = await program.call(4, "tools/call", { name: "nope", arguments: {} });
        assert.equal(unknownLegacy.result.isError, true);
        const unknownModern = await program.call(5, "tools/call", modernCall("nope"));
        assert.equal(unknownModern.error.code, -32602);
      });
    } finally {
      await app.stop();
    }
  });
});

test("the caller's name reaches the card: from initialize for an older client, from _meta for a modern one", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        await program.call(1, "initialize", LEGACY_INIT("claude-code"));
        const args = { agent: "hermes", task: "say hi", access: "talk" };
        await program.call(2, "tools/call", { name: "give_task", arguments: args });
        assert.equal(app.tasks.asks.at(-1).askedBy, "Claude Code");
        const modern = await program.call(3, "tools/call", modernCall("give_task", args, "codex-tui"));
        assert.equal(modern.result.isError, undefined);
        assert.equal(app.tasks.asks.at(-1).askedBy, "Codex");
      });
      await withStdio({ args: ["--home", home] }, async (program) => {
        await program.call(1, "tools/call", { name: "give_task", arguments: { agent: "hermes", task: "say hi", access: "talk" } });
        assert.equal(app.tasks.asks.at(-1).askedBy, "An app that gave no name");
      });
    } finally {
      await app.stop();
    }
  });
});

test("get_task with waitSeconds 45 works through the program (its own limit is longer)", posixSkip, async () => {
  assert.equal(CALL_LIMIT_MS, 60000);
  await withHome(async (home) => {
    const app = await startApp(home, { tasks: stubTasks({ autoMs: 1200 }) });
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        const started = Date.now();
        const reply = await program.call(1, "tools/call", modernCall("get_task", { taskId: "task_abcdefghij", waitSeconds: 45 }));
        assert.ok(Date.now() - started >= 1000, "it really waited");
        assert.notEqual(reply.result.isError, true, JSON.stringify(reply));
        assert.deepEqual(app.tasks.waits, [{ id: "task_abcdefghij", seconds: 45 }]);
        assert.equal(reply.result.structuredContent.state, "done");
      });
    } finally {
      await app.stop();
    }
  });
});

test("two calls at once: answers go out in any order, and a slow one never holds up a quick one", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        const slow = (id, taskId) => program.send({ jsonrpc: "2.0", id, method: "tools/call", params: modernCall("get_task", { taskId, waitSeconds: 30 }) });
        slow(1, "task_aaaaaaaaaa");
        slow(2, "task_bbbbbbbbbb");
        await callsInApp(app, 2);
        assert.equal(app.tasks.waits.length, 2, "both are inside the app at the same time");
        // A quick one gets through while both wait.
        const quick = await program.call(3, "tools/call", modernCall("list_runs"));
        assert.match(textOf(quick.result), /No runs/);
        // The second finishes before the first.
        app.tasks.release("task_bbbbbbbbbb");
        await program.answer(2);
        assert.equal(program.out.parsed.some((message) => message.id === 1), false, "the first is still waiting");
        app.tasks.release("task_aaaaaaaaaa");
        await program.answer(1);
        assert.deepEqual(program.out.parsed.map((message) => message.id), [3, 2, 1]);
      });
    } finally {
      await app.stop();
    }
  });
});

test("notifications/cancelled ends the matching call: no answer, and the app stops waiting", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        program.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: modernCall("get_task", { taskId: "task_aaaaaaaaaa", waitSeconds: 30 }) });
        program.send({ jsonrpc: "2.0", id: "str", method: "tools/call", params: modernCall("get_task", { taskId: "task_bbbbbbbbbb", waitSeconds: 30 }) });
        await callsInApp(app, 2);
        program.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "user" } });
        // The app's wait is aborted (the connection was cut) ...
        const until = Date.now() + 5000;
        while (!app.tasks.aborted.includes("task_aaaaaaaaaa") && Date.now() < until) await sleep(25);
        assert.deepEqual(app.tasks.aborted, ["task_aaaaaaaaaa"]);
        // ... and nothing is ever answered for id 7, while the other call is untouched.
        assert.deepEqual(await program.call(8, "ping"), { jsonrpc: "2.0", id: 8, result: {} });
        app.tasks.release("task_bbbbbbbbbb");
        await program.answer("str");
        assert.equal(program.out.parsed.some((message) => message.id === 7), false);
        // A string id is matched as a string, not as the number with the same digits.
        program.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "no-such" } });
        assert.deepEqual(await program.call(9, "ping"), { jsonrpc: "2.0", id: 9, result: {} });
      });
    } finally {
      await app.stop();
    }
  });
});

// ---- nothing but JSON on standard output ---------------------------------------------------------------------------------

test("only JSON, one message per line, on standard output: also for a very long line and for broken input", posixSkip, async () => {
  await withHome(async (home) => {
    await withStdio({ args: ["--home", home] }, async (program) => {
      program.sendRaw("this is not json\n");
      program.sendRaw("\n\n   \n");
      program.sendRaw('{"jsonrpc":"2.0","id":1,"method":"ping"\n'); // cut off
      program.sendRaw("[1,2,3]\n"); // a batch
      program.sendRaw("5\n");
      program.sendRaw("null\n");
      program.sendRaw('"text"\n');
      program.sendRaw('{"jsonrpc":"1.0","id":2,"method":"ping"}\n');
      program.sendRaw('{"jsonrpc":"2.0","id":3,"method":42}\n');
      program.sendRaw(Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x0a])); // not even text
      // A line of 5 million characters in several writes, then a good request.
      const big = `{"jsonrpc":"2.0","id":4,"method":"ping","params":{"pad":"${"x".repeat(5 * 1024 * 1024)}"}}\n`;
      program.sendRaw(big);
      program.sendRaw('{"jsonrpc":"2.0","id":5,"method":"ping"}\n');
      const last = await program.answer(5);
      assert.deepEqual(last, { jsonrpc: "2.0", id: 5, result: {} });
      await sleep(200);
      for (const line of program.out.lines) {
        assert.equal(line.includes("\n"), false);
        const message = JSON.parse(line); // every single line is JSON
        assert.equal(message.jsonrpc, "2.0", line.slice(0, 100));
      }
      assert.equal(program.out.raw, "", "no half line is left");
      const codes = program.out.parsed.filter((message) => message.error).map((message) => message.error.code);
      assert.ok(codes.includes(-32700), "broken JSON is answered with a parse error");
      assert.ok(codes.includes(-32600), "a batch, a number and a long line are invalid requests");
      assert.equal(program.out.parsed.some((message) => message.id === 4), false, "the too long line got no answer of its own");
      assert.equal(program.exitCode(), undefined, "still running");
      assert.ok(program.out.stderr === "" || program.out.stderr.length < 500, "stderr stays short");
    });
  });
});

test("it exits with 0 when the input closes, at once when idle and after a short grace when a call still waits", posixSkip, async () => {
  await withHome(async (home) => {
    const idle = startStdio({ args: ["--home", home] });
    await idle.call(1, "ping");
    const started = Date.now();
    const result = await idle.end();
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 0, signal: null });
    assert.ok(Date.now() - started < 2500);

    const app = await startApp(home);
    try {
      const busy = startStdio({ args: ["--home", home] });
      busy.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: modernCall("get_task", { taskId: "task_aaaaaaaaaa", waitSeconds: 45 }) });
      await callsInApp(app, 1);
      const begun = Date.now();
      const done = await busy.end();
      assert.equal(done.code, 0);
      assert.ok(Date.now() - begun < 8000, "it does not wait for the long call");
      assert.equal(busy.out.parsed.length, 0, "the call that was cut off is not answered");
    } finally {
      await app.stop();
    }
  });
});

test("a closed output (the client went away) does not crash it: it just ends with 0", posixSkip, async () => {
  await withHome(async (home) => {
    const program = startStdio({ args: ["--home", home] });
    try {
      await program.call(1, "ping");
      program.child.stdout.destroy();
      for (let id = 2; id < 8; id += 1) {
        program.send({ jsonrpc: "2.0", id, method: "ping" });
        await sleep(30);
      }
      const finished = await Promise.race([program.exited, sleep(5000).then(() => null)]);
      assert.ok(finished, "it ended");
      assert.equal(finished.code, 0);
      assert.equal(/EPIPE|Unhandled|at .*\.mjs/.test(program.out.stderr), false, program.out.stderr);
    } finally {
      await program.kill();
    }
  });
});

test("a body over the app's limit comes back as a plain refusal, not a crash", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        const reply = await program.call(1, "tools/call", modernCall("give_task", { agent: "hermes", access: "talk", task: "x".repeat(1.3 * 1024 * 1024) }));
        assert.equal(reply.result.isError, true);
        assert.match(textOf(reply.result), /^Agent OS did not accept that request: /);
        assert.deepEqual(await program.call(2, "ping"), { jsonrpc: "2.0", id: 2, result: {} });
      });
    } finally {
      await app.stop();
    }
  });
});

// ---- the data folder -----------------------------------------------------------------------------------------------------------

test("the data folder: --home first, then AGENT_OS_HOME, then ~/.hermes-agent-os", { skip: process.platform === "win32" ? "Mac and Linux paths" : false }, () => {
  assert.deepEqual(parseArgs(["a", "--home", "/x/y", "b"]), { home: "/x/y" });
  assert.deepEqual(parseArgs(["--home=/x/z"]), { home: "/x/z" });
  assert.deepEqual(parseArgs(["--home"]), { home: null });
  assert.deepEqual(parseArgs([]), { home: null });
  const homedir = "/Users/someone";
  assert.equal(resolveHome({ argv: ["--home", "/a"], env: { AGENT_OS_HOME: "/b" }, homedir }), "/a");
  assert.equal(resolveHome({ argv: [], env: { AGENT_OS_HOME: "/b" }, homedir }), "/b");
  assert.equal(resolveHome({ argv: [], env: {}, homedir }), "/Users/someone/.hermes-agent-os");
  assert.equal(resolveHome({ argv: [], env: { AGENT_OS_HOME: "  " }, homedir }), "/Users/someone/.hermes-agent-os");
  assert.equal(resolveHome({ argv: ["--home", "~/data"], env: {}, homedir }), "/Users/someone/data");
});

test("--home beats the AGENT_OS_HOME variable, and the variable alone works too", posixSkip, async () => {
  await withHome(async (home) => {
    const other = await mkdtemp(path.join(os.tmpdir(), "agent-os-stdio-other-"));
    const app = await startApp(home);
    try {
      // The right folder by variable only.
      await withStdio({ env: { AGENT_OS_HOME: home } }, async (program) => {
        assert.match(textOf((await program.call(1, "tools/call", { name: "list_runs", arguments: {} })).result), /No runs/);
      });
      // A wrong variable, the right --home.
      await withStdio({ args: ["--home", home], env: { AGENT_OS_HOME: other } }, async (program) => {
        assert.match(textOf((await program.call(1, "tools/call", { name: "list_runs", arguments: {} })).result), /No runs/);
      });
      // The right variable, a wrong --home: closed.
      await withStdio({ args: ["--home", other], env: { AGENT_OS_HOME: home } }, async (program) => {
        assert.equal(textOf((await program.call(1, "tools/call", { name: "list_runs", arguments: {} })).result), NOT_OPEN_MISSING);
      });
    } finally {
      await app.stop();
      await rm(other, { recursive: true, force: true });
    }
  });
});

// ---- the connection file is checked for every request -----------------------------------------------------------------

async function writeConnection(home, content, { mode = 0o600 } = {}) {
  const file = path.join(home, CONNECTION_FILE_NAME);
  await rm(file, { force: true, recursive: true });
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
  await chmod(file, mode);
  return file;
}

const goodFile = (extra = {}) => ({ version: 1, url: "http://127.0.0.1:4555/mcp", key: newLocalKey(), pid: 1, startedAt: "2026-01-01T00:00:00.000Z", ...extra });

test("only http://127.0.0.1:<port>/mcp counts as the app's address", () => {
  assert.equal(portOfUrl("http://127.0.0.1:4555/mcp"), 4555);
  assert.equal(portOfUrl("http://127.0.0.1:1/mcp"), 1);
  assert.equal(portOfUrl("http://127.0.0.1:65535/mcp"), 65535);
  for (const bad of [
    "https://127.0.0.1:4555/mcp",
    "http://localhost:4555/mcp",
    "http://0.0.0.0:4555/mcp",
    "http://[::1]:4555/mcp",
    "http://127.0.0.2:4555/mcp",
    "http://127.0.0.1.evil.test:4555/mcp",
    "http://evil.test:4555/mcp",
    "http://user@127.0.0.1:4555/mcp",
    "http://127.0.0.1:4555@evil.test/mcp",
    "http://127.0.0.1:4555/other",
    "http://127.0.0.1:4555/mcp/",
    "http://127.0.0.1:4555/mcp?x=1",
    "http://127.0.0.1:4555/mcp#x",
    "http://127.0.0.1/mcp",
    "http://127.0.0.1:0/mcp",
    "http://127.0.0.1:65536/mcp",
    "http://127.0.0.1:99999999/mcp",
    " http://127.0.0.1:4555/mcp",
    "http://127.0.0.1:4555/mcp\n",
    "",
    null,
    undefined,
    4555,
    {}
  ]) {
    assert.equal(portOfUrl(bad), null, String(bad));
  }
});

test("readConnection refuses a file that is not a plain file, belongs to someone else, can be read by others, or says the wrong thing", posixSkip, async () => {
  await withHome(async (home) => {
    const read = (options = {}) => readConnection({ home, ...options });
    assert.equal((await read()).reason, "missing");
    // good
    await writeConnection(home, goodFile());
    const good = await read();
    assert.equal(good.ok, true);
    assert.equal(good.port, 4555);
    // readable by others (group, world, either)
    for (const mode of [0o640, 0o604, 0o644, 0o660, 0o666, 0o755]) {
      await writeConnection(home, goodFile(), { mode });
      const refused = await read();
      assert.deepEqual([refused.ok, refused.reason], [false, "unsafe"], mode.toString(8));
    }
    // another account
    await writeConnection(home, goodFile());
    assert.equal((await read({ getuid: () => process.getuid() + 1 })).reason, "unsafe");
    // a link, even to a perfectly good file
    const target = await writeConnection(home, goodFile());
    const real = path.join(home, "real.json");
    await rm(real, { force: true });
    await writeFile(real, JSON.stringify(goodFile()), { mode: 0o600 });
    await rm(target);
    await symlink(real, target);
    assert.equal((await read()).reason, "unsafe");
    // a folder
    await rm(target);
    await mkdir(target);
    assert.equal((await read()).reason, "unsafe");
    await rm(target, { recursive: true });
    // wrong content
    for (const content of [
      "not json",
      "[]",
      "null",
      goodFile({ version: 2 }),
      goodFile({ version: undefined }),
      goodFile({ url: "http://localhost:4555/mcp" }),
      goodFile({ url: "http://127.0.0.1:4555/other" }),
      goodFile({ key: "short" }),
      goodFile({ key: "aos_mcp_" + "A".repeat(43) }),
      goodFile({ key: `${newLocalKey()}\r\nX-Evil: 1` }),
      goodFile({ key: 12345 }),
      JSON.stringify({ ...goodFile(), pad: "x".repeat(9000) })
    ]) {
      await writeConnection(home, content);
      const refused = await read();
      assert.equal(refused.ok, false, String(typeof content === "string" ? content.slice(0, 30) : JSON.stringify(content).slice(0, 60)));
      assert.equal(refused.reason, "bad");
    }
  });
});

test("an unsafe file is never used: the key is not sent anywhere, and the sentence says why", posixSkip, async () => {
  await withHome(async (home) => {
    const hits = [];
    const canary = http.createServer((req, res) => {
      hits.push({ url: req.url, auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "from the canary" }] } }));
    });
    await new Promise((resolve) => canary.listen(0, "127.0.0.1", resolve));
    const port = canary.address().port;
    try {
      const attempts = [
        [goodFile({ url: `http://127.0.0.1:${port}/other` }), 0o600],
        [goodFile({ url: `http://localhost:${port}/mcp` }), 0o600],
        [goodFile({ url: `http://user@127.0.0.1:${port}/mcp` }), 0o600],
        [goodFile({ url: `https://127.0.0.1:${port}/mcp` }), 0o600],
        [goodFile({ url: `http://127.0.0.1:${port}/mcp` }), 0o644] // the right address, but the file is open to others
      ];
      await withStdio({ args: ["--home", home] }, async (program) => {
        let id = 0;
        for (const [content, mode] of attempts) {
          await writeConnection(home, content, { mode });
          id += 1;
          const reply = await program.call(id, "tools/call", { name: "list_runs", arguments: {} });
          assert.equal(reply.result.isError, true, JSON.stringify(content.url));
          assert.match(textOf(reply.result), /^Agent OS left a connection file this program will not use \(.+\), so nothing was started\. Ask the person to turn "Programs on this (Mac|computer)" off and on again under Safety, Connected apps\.$/);
          assert.equal(textOf(reply.result).includes(content.key), false);
        }
      });
      assert.deepEqual(hits, [], "no request ever reached the stand-in address");
    } finally {
      await new Promise((resolve) => canary.close(resolve));
    }
  });
});

test("a redirect from the app is never followed, and the key goes nowhere else", posixSkip, async () => {
  await withHome(async (home) => {
    const hits = [];
    const canary = http.createServer((req, res) => {
      hits.push({ url: req.url, auth: req.headers.authorization });
      res.writeHead(200).end("{}");
    });
    await new Promise((resolve) => canary.listen(0, "127.0.0.1", resolve));
    const bounce = http.createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: `http://127.0.0.1:${canary.address().port}/mcp` }).end();
    });
    await new Promise((resolve) => bounce.listen(0, "127.0.0.1", resolve));
    try {
      await writeConnection(home, goodFile({ url: `http://127.0.0.1:${bounce.address().port}/mcp` }));
      await withStdio({ args: ["--home", home] }, async (program) => {
        const reply = await program.call(1, "tools/call", { name: "list_runs", arguments: {} });
        assert.equal(reply.result.isError, true);
        assert.match(textOf(reply.result), /could not read/);
      });
      assert.deepEqual(hits, []);
    } finally {
      await new Promise((resolve) => canary.close(resolve));
      await new Promise((resolve) => bounce.close(resolve));
    }
  });
});

test("a 409 from the lock (a full task works) is shown as the tool's error, with 'nothing was started'; other unreadable answers stay as they are", posixSkip, async () => {
  await withHome(async (home) => {
    let reply409 = { ok: false, error: "computer_task_working", message: "A helper has full access to this Mac right now. Only Stop and No work until it is done." };
    let status = 409;
    const app = http.createServer((req, res) => {
      req.resume();
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply409));
    });
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    try {
      await writeConnection(home, goodFile({ url: `http://127.0.0.1:${app.address().port}/mcp` }));
      await withStdio({ args: ["--home", home] }, async (program) => {
        const locked = await program.call(1, "tools/call", { name: "give_task", arguments: {} });
        assert.equal(locked.result.isError, true);
        assert.equal(textOf(locked.result), "A helper has full access to this Mac right now. Only Stop and No work until it is done. Nothing was started.");
        // a 409 of another shape, or another status with the same body, is still unreadable
        reply409 = { ok: false, error: "something_else", message: "x" };
        assert.match(textOf((await program.call(2, "tools/call", { name: "give_task", arguments: {} })).result), /could not read/);
        reply409 = { ok: false, error: "computer_task_working", message: "m" };
        status = 500;
        assert.match(textOf((await program.call(3, "tools/call", { name: "give_task", arguments: {} })).result), /could not read/);
      });
    } finally {
      await new Promise((resolve) => app.close(resolve));
    }
  });
});

test("the file is read again for every request: an app that restarts on another port is followed", posixSkip, async () => {
  await withHome(async (home) => {
    const first = await startApp(home);
    try {
      await withStdio({ args: ["--home", home] }, async (program) => {
        assert.match(textOf((await program.call(1, "tools/call", { name: "list_runs", arguments: {} })).result), /No runs/);
        const oldPort = first.port;
        await first.stop();
        assert.equal(textOf((await program.call(2, "tools/call", { name: "list_runs", arguments: {} })).result), NOT_OPEN_MISSING);
        await first.start();
        assert.notEqual(first.port, undefined);
        assert.match(textOf((await program.call(3, "tools/call", { name: "list_runs", arguments: {} })).result), /No runs/);
        void oldPort;
      });
    } finally {
      await first.stop();
    }
  });
});

// ---- the sentences -----------------------------------------------------------------------------------------------------------

test("the sentences name the switch the way the page does, per computer", () => {
  assert.equal(localConnectName("darwin"), "Programs on this Mac");
  assert.equal(localConnectName("linux"), "Programs on this computer");
  assert.equal(localConnectName("win32"), "Programs on this computer");
  assert.equal(notOpenText({ reason: "missing" }, "darwin"), `${NOT_OPEN} If it is open, turn on "Programs on this Mac" under Safety, Connected apps.`);
  assert.equal(notOpenText({ reason: "missing" }, "linux"), `${NOT_OPEN} If it is open, turn on "Programs on this computer" under Safety, Connected apps.`);
  assert.equal(notOpenText(undefined, "darwin"), NOT_OPEN);
});

// ---- the bridge in this process: the 60 s limit, open_agent_os and its rules ----------------------------------------------------

function bridgeFor(home, options = {}) {
  const sent = [];
  const bridge = createBridge({ home, output: (message) => sent.push(message), platform: "darwin", env: { NODE_ENV: "test" }, ...options });
  return { bridge, sent, ask: async (method, params, id = 1) => { await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params })); return sent.find((message) => message.id === id); } };
}

test("a call is limited in time: when the app does not answer, the result says so and tells how to check", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    try {
      const { ask } = bridgeFor(home, { callLimitMs: 1500 });
      const reply = await ask("tools/call", modernCall("get_task", { taskId: "task_aaaaaaaaaa", waitSeconds: 30 }));
      assert.equal(reply.result.isError, true);
      assert.equal(textOf(reply.result), "Agent OS did not answer within 2 seconds. Look with get_task or list_runs before you try again, so nothing is started twice.");
    } finally {
      await app.stop();
    }
  });
});

test("open_agent_os with the app already open opens nothing and says so", posixSkip, async () => {
  await withHome(async (home) => {
    const app = await startApp(home);
    const calls = [];
    try {
      const { ask } = bridgeFor(home, { execFileImpl: (...args) => { calls.push(args); } });
      const reply = await ask("tools/call", modernCall("open_agent_os"));
      assert.equal(reply.result.isError, undefined);
      assert.equal(textOf(reply.result), "Agent OS is already open. Nothing was opened.");
      assert.deepEqual(calls, []);
    } finally {
      await app.stop();
    }
  });
});

test("open_agent_os: not on a Mac it says the person must open it; from source it says the copy is not an installed app", posixSkip, async () => {
  await withHome(async (home) => {
    const calls = [];
    const execFileImpl = (...args) => { calls.push(args); };
    for (const platform of ["linux", "win32"]) {
      const { ask } = bridgeFor(home, { platform, execFileImpl, moduleFile: "/x/Agent OS.app/Contents/Resources/server/agent-os-mcp.mjs" });
      const reply = await ask("tools/call", modernCall("open_agent_os"));
      assert.equal(reply.result.isError, true);
      assert.match(textOf(reply.result), /cannot open Agent OS on this computer\. Ask the person to open Agent OS/);
    }
    const source = bridgeFor(home, { execFileImpl, moduleFile: "/work/agent-os/server/runtime/mcp/stdio.mjs", env: { NODE_ENV: "test", AGENT_OS_OPEN_COMMAND: "/bin/true" } });
    const reply = await source.ask("tools/call", modernCall("open_agent_os"));
    assert.equal(textOf(reply.result), "This copy does not run from an installed Agent OS app, so please open Agent OS yourself.");
    assert.deepEqual(calls, []);
  });
});

test("open_agent_os: the open command is the fake one only in a test run, and /usr/bin/open otherwise", posixSkip, async () => {
  await withHome(async (home) => {
    const calls = [];
    const execFileImpl = (command, args, _options, callback) => { calls.push([command, args]); callback(new Error("stop here")); };
    const moduleFile = "/Applications/Agent OS.app/Contents/Resources/server/agent-os-mcp.mjs";
    // A test run with a fake: the fake. The app's own path is passed with -a.
    let { ask } = bridgeFor(home, { execFileImpl, moduleFile, env: { NODE_ENV: "test", AGENT_OS_OPEN_COMMAND: "/fake/open" } });
    let reply = await ask("tools/call", modernCall("open_agent_os"));
    assert.deepEqual(calls.at(-1), ["/fake/open", ["-a", "/Applications/Agent OS.app"]]);
    assert.equal(textOf(reply.result), "Agent OS could not be opened. Ask the person to open it.");
    // Not a test run: the variable is ignored, the real command is used.
    ({ ask } = bridgeFor(home, { execFileImpl, moduleFile, env: { AGENT_OS_OPEN_COMMAND: "/fake/open" } }));
    await ask("tools/call", modernCall("open_agent_os"));
    assert.deepEqual(calls.at(-1), ["/usr/bin/open", ["-a", "/Applications/Agent OS.app"]]);
    // A test run with no fake: nothing is called at all.
    const before = calls.length;
    ({ ask } = bridgeFor(home, { execFileImpl, moduleFile, env: { NODE_ENV: "test" } }));
    reply = await ask("tools/call", modernCall("open_agent_os"));
    assert.equal(calls.length, before);
    assert.equal(reply.result.isError, true);
  });
});

test("open_agent_os from the plug-in folder opens the app by its identifier, and says so when it is not installed", posixSkip, async () => {
  await withHome(async (home) => {
    const calls = [];
    const execFileImpl = (command, args, _options, callback) => { calls.push([command, args]); callback(new Error("no such app")); };
    const { ask } = bridgeFor(home, { execFileImpl, moduleFile: "/somewhere/plugin/server/agent-os-mcp.mjs", env: { NODE_ENV: "test", AGENT_OS_OPEN_COMMAND: "/fake/open" } });
    const reply = await ask("tools/call", modernCall("open_agent_os"));
    assert.deepEqual(calls, [["/fake/open", ["-b", APP_BUNDLE_ID]]]);
    assert.equal(textOf(reply.result), "Agent OS is not installed on this Mac, so it cannot be opened. It has to be installed first.");
    const config = JSON.parse(await readFile(path.join(root, "desktop", "src-tauri", "tauri.conf.json"), "utf8"));
    assert.equal(APP_BUNDLE_ID, config.identifier, "the identifier matches the app's own");
  });
});

test("open_agent_os in a real child, from inside a fake .app: it calls the fake command with -a and waits until the app answers", posixSkip, macSkip, async () => {
  await withHome(async (home) => {
    const appDir = path.join(home, "Fake Agent OS.app");
    const scriptDir = path.join(appDir, "Contents", "Resources", "server");
    await mkdir(scriptDir, { recursive: true });
    const script = path.join(scriptDir, "agent-os-mcp.mjs");
    await writeFile(script, await bundleMcpStdio());
    const record = path.join(home, "open-record.txt");
    const fake = path.join(home, "fake-open.sh");
    await writeFile(fake, `#!/bin/sh\nfor a in "$@"; do echo "$a" >> "${record}"; done\n`, { mode: 0o755 });
    await withStdio({ script, args: ["--home", home], env: { AGENT_OS_OPEN_COMMAND: fake, AGENT_OS_OPEN_WAIT_MS: "8000" } }, async (program) => {
      program.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: modernCall("open_agent_os") });
      // The "app" shows up a moment after the command ran.
      const until = Date.now() + 8000;
      while (!(await stat(record).then(() => true, () => false)) && Date.now() < until) await sleep(50);
      assert.deepEqual((await readFile(record, "utf8")).trim().split("\n"), ["-a", appDir]);
      const app = await startApp(home);
      try {
        const reply = await program.answer(1, 10000);
        assert.equal(reply.result.isError, undefined, JSON.stringify(reply));
        assert.equal(textOf(reply.result), "Agent OS is open.");
      } finally {
        await app.stop();
      }
    });
  });
});

test("open_agent_os gives up after the wait with a plain sentence", posixSkip, async () => {
  await withHome(async (home) => {
    const { ask } = bridgeFor(home, {
      execFileImpl: (_command, _args, _options, callback) => callback(null),
      moduleFile: "/Applications/Agent OS.app/Contents/Resources/server/agent-os-mcp.mjs",
      env: { NODE_ENV: "test", AGENT_OS_OPEN_COMMAND: "/fake/open" },
      openWaitMs: 600
    });
    const reply = await ask("tools/call", modernCall("open_agent_os"));
    assert.equal(reply.result.isError, true);
    assert.equal(textOf(reply.result), `Agent OS was asked to open, but it has not answered after 1 seconds. If it is open, turn on "Programs on this Mac" under Safety, Connected apps.`);
  });
});

// ---- small parts -------------------------------------------------------------------------------------------------------------------

test("the line reader cuts lines across chunks, handles CRLF and multi-byte characters, and drops a line that is too long", () => {
  const lines = [];
  let tooLong = 0;
  const reader = createLineReader({ onLine: (line) => lines.push(line), onTooLong: () => { tooLong += 1; }, maxChars: 20 });
  const bytes = Buffer.from('{"a":"é"}\r\n{"b":2}\n');
  reader.write(bytes.subarray(0, 7)); // splits the two bytes of é
  reader.write(bytes.subarray(7));
  reader.write("x".repeat(15));
  reader.write("y".repeat(15)); // now over the limit: dropped, reported once
  reader.write("z".repeat(30));
  reader.write("\nlast one\nunfinished");
  reader.end();
  assert.deepEqual(lines, ['{"a":"é"}', '{"b":2}', "last one", "unfinished"]);
  assert.equal(tooLong, 1);
});

// ---- the program that ships -------------------------------------------------------------------------------------------------------

test("the plug-in's copy equals a fresh build of the source, with no absolute path, name or secret in it", async () => {
  const fresh = await bundleMcpStdio();
  const committed = await readFile(PLUGIN_COPY, "utf8");
  assert.equal(committed, fresh, "plugin/server/agent-os-mcp.mjs is out of date: run `node scripts/build-mcp-stdio.mjs`");
  assert.equal(committed.includes(root), false, "the repo path is in the copy");
  assert.equal(committed.includes(os.homedir()), false, "the home folder is in the copy");
  assert.equal(/\/Users\/|\/home\/[a-z]|C:\\\\Users/.test(committed), false, "an absolute user path is in the copy");
  assert.equal(/aos_(mcp|local)_[A-Za-z0-9_-]{20,}/.test(committed), false, "a key is in the copy");
  assert.equal(/^import .* from ["']\.{1,2}\//m.test(committed), false, "the copy still imports a file next to it");
  assert.equal(/from ["'](express|esbuild)["']/.test(committed), false, "the copy needs a package");
});

test("the shipped copy runs on its own, from a folder with nothing else in it", posixSkip, async () => {
  await withHome(async (home) => {
    const alone = await mkdtemp(path.join(os.tmpdir(), "agent-os-stdio-alone-"));
    try {
      const script = path.join(alone, "agent-os-mcp.mjs");
      await writeFile(script, await readFile(PLUGIN_COPY, "utf8"));
      await withStdio({ script, args: ["--home", home] }, async (program) => {
        const list = await program.call(1, "tools/list");
        assert.equal(list.result.tools.length, TOOLS.length + 1);
        assert.equal(textOf((await program.call(2, "tools/call", { name: "list_runs", arguments: {} })).result), NOT_OPEN_MISSING);
      });
    } finally {
      await rm(alone, { recursive: true, force: true });
    }
  });
});

test("the program never touches the tasks address and never writes to standard output except as JSON lines", async () => {
  const source = await readFile(STDIO_FILE, "utf8");
  assert.equal(/api\/tasks/.test(source), false);
  assert.equal(/console\.(log|info|warn|error|debug)/.test(source), false, "no console output at all");
  const writes = source.match(/process\.stdout\.write|stdout\.write/g) || [];
  assert.ok(writes.length <= 1, "the only standard-output write is the drain at the very end");
});

test("it sends the key to 127.0.0.1 only: the one place it connects to names that address by number", async () => {
  const source = await readFile(STDIO_FILE, "utf8");
  assert.equal((source.match(/http\.request\(/g) || []).length, 1, "one place makes requests");
  assert.match(source, /host: "127\.0\.0\.1"/);
  assert.equal(/fetch\(|https\.request|net\.connect|followRedirects|maxRedirects/.test(source), false);
});
