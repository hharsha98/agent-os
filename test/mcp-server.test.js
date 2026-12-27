// "Connected apps (MCP)": the /mcp endpoint (server/runtime/mcp/server.js) END TO END, with a FAKE Claude Code
// (nothing real is ever started). Most tests run an Express app put together like the real one (Host allow-list,
// Origin check, the /mcp router, then the JSON parser and the /api routers) on a local port; one test starts the
// real server/index.js to prove the parts only the real server has: no session cookie needed at /mcp, a key
// needed, a foreign Origin refused, /api/mcp-access behind the session.
// Every test uses a temp HOME / USERPROFILE / AGENT_OS_HOME and a PATH of only the fake folder plus the system folders.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import express from "express";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { clearDetectCaches } from "../server/runtime/agents/detect.js";
import { createAgentsRouter } from "../server/runtime/agents/routes.js";
import { saveBrains } from "../server/runtime/builders/brains.js";
import { getExecutionGateStatus } from "../server/runtime/execution-gate.js";
import { setKeystoreForTest, storeOpenRouterKey } from "../server/runtime/secrets/keystore.js";
import { hostAllowlistMiddleware, originCheckMiddleware } from "../server/runtime/local-session.js";
import { createMcpAccessRouter } from "../server/runtime/mcp/routes.js";
import { createMcpRouter, lastOutputLines } from "../server/runtime/mcp/server.js";
import { createTaskManager } from "../server/runtime/tasks/manager.js";
import { fakeHelperSetup } from "./helpers/fake-tasks.js";
import { createRunsRouter } from "../server/runtime/runs/routes.js";
import { getRunManager } from "../server/runtime/runs/run-manager.js";
import { RUNTIME_VERSION } from "../server/runtime/store.js";
import { FAKE_LOGIN_SHELL } from "./helpers/fake-agents.js";

const isWindows = process.platform === "win32";
const posixSkip = { skip: isWindows ? "spawns shebang fake CLIs (POSIX-only)" : false };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const TERMINAL = new Set(["succeeded", "failed", "stopped", "timed_out", "interrupted"]);
const TOKEN = "test-mcp-server-token-456";
const ALL_TOOLS = ["get_run", "get_safety_level", "get_task", "give_task", "list_agents", "list_runs", "start_run", "stop_run", "stop_task"];

// ---- the fake Claude Code ---------------------------------------------------------------------------
// Behaviour comes from marker files in $HOME: .fake-noisy (100 short lines), .fake-big (a few very long lines),
// .fake-hold (keeps running until $HOME/.fake-release exists). Every real run is recorded in
// $HOME/.fake-claude-record.jsonl (its command line, its folder, its first words of input).
const FAKE_CLAUDE_SOURCE = String.raw`
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const home = process.env.HOME;
const flag = (name) => existsSync(path.join(home, name));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (args.includes("--version")) { console.log("2.1.281 (Claude Code)"); process.exit(0); }
if (args.length === 1 && args[0] === "--help") {
  console.log([
    "Usage: claude [options] [command] [prompt]",
    "  -p, --print                  Print response and exit",
    "  --output-format <format>     (choices: \"text\", \"json\", \"stream-json\")",
    "  --verbose                    Override verbose mode setting from config",
    "  --add-dir <directories...>   Additional directories to allow tool access to",
    "  --settings <file-or-json>    Path to a settings JSON file or a JSON string to load additional settings from",
    "  --model <model>              Model for the current session",
    ...(flag(".fake-no-tools") ? [] : ["  --tools <tools...>           Specify the list of available tools from the built-in set."]),
    ...(flag(".fake-no-deny") ? [] : ["  --disallowedTools, --disallowed-tools <tools...>  Comma or space-separated list of tool names to deny"]),
    ...(flag(".fake-no-strict") ? [] : ["  --strict-mcp-config          Only use MCP servers from --mcp-config, ignoring all other MCP configurations"]),
    ...(flag(".fake-no-sources") ? [] : ["  --setting-sources <sources>  Comma-separated list of setting sources to load (user, project, local)."]),
    "  --permission-mode <mode>     (choices: \"acceptEdits\", \"auto\", \"bypassPermissions\", \"manual\", \"dontAsk\", \"plan\")",
    "Commands:",
    "  auth                         Manage authentication"
  ].join("\n"));
  process.exit(0);
}
if (!args.includes("-p")) { console.log("fake-claude: unknown command " + JSON.stringify(args)); process.exit(1); }
let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch {}
appendFileSync(path.join(home, ".fake-claude-record.jsonl"), JSON.stringify({ argv: args, cwd: process.cwd(), stdin: stdin.slice(0, 200) }) + "\n");
out({ type: "system", subtype: "init", model: "claude-test", session_id: "sess-fake-0001" });
out({ type: "assistant", message: { content: [{ type: "text", text: "Working on: " + stdin.trim().slice(0, 60) }] } });
// A real-looking stream: a tool call inside an assistant message that carries an id and usage, and a rate-limit warning.
if (flag(".fake-real")) out({ type: "assistant", message: { id: "msg_01ABCDEFGH", model: "claude-test", content: [{ type: "tool_use", id: "toolu_01XYZ", name: "Read", input: { file_path: "README.md" } }], usage: { input_tokens: 5, output_tokens: 2 } } });
if (flag(".fake-warn")) out({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1791000000, rateLimitType: "five_hour" } });
if (flag(".fake-noisy")) for (let i = 1; i <= 100; i += 1) out({ type: "assistant", message: { content: [{ type: "text", text: "noise line " + i }] } });
if (flag(".fake-big")) for (let i = 1; i <= 6; i += 1) out({ type: "assistant", message: { content: [{ type: "text", text: String(i).repeat(3000) }] } });
if (flag(".fake-hold")) { for (let i = 0; i < 600 && !flag(".fake-release"); i += 1) await sleep(100); }
out({ type: "result", is_error: false, num_turns: 1, result: flag(".fake-real") ? "The app says <b>x</b> & more" : "done", total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });
`;

// Small fakes of Codex and Cursor's agent: they only answer the questions detection asks and record the command line
// of a real run in $HOME/.fake-<name>-record.jsonl.
const FAKE_CODEX_SOURCE = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const home = process.env.HOME;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (args.includes("--version")) { console.log("codex-cli 0.154.0"); process.exit(0); }
if (args[0] === "exec" && args.includes("--help")) {
  console.log(["Run Codex non-interactively", "  --json  Print events as JSONL", "  -s, --sandbox <SANDBOX_MODE> [possible values: read-only, workspace-write, danger-full-access]", "  -C, --cd <DIR>", "  --skip-git-repo-check", "  --ephemeral", "Arguments:", "  [PROMPT] If not provided as an argument (or if - is used), instructions are read from stdin."].join("\n"));
  process.exit(0);
}
if (args[0] === "--help") { console.log(["Codex CLI", "Commands:", "  login   Manage login", "  exec    Run Codex non-interactively"].join("\n")); process.exit(0); }
if (args[0] !== "exec") process.exit(1);
let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch {}
appendFileSync(path.join(home, ".fake-codex-record.jsonl"), JSON.stringify({ argv: args, stdin: stdin.slice(0, 100) }) + "\n");
out({ type: "thread.started", thread_id: "th_1" });
out({ type: "item.completed", item: { type: "agent_message", text: "codex says hi" } });
out({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } });
`;

const FAKE_CURSOR_SOURCE = String.raw`
import { appendFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const home = process.env.HOME;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (args.includes("--version") || args.includes("-v")) { console.log("2026.09.23-test"); process.exit(0); }
if (args.includes("--help")) {
  console.log(["Usage: agent [options] [command] [prompt...]", "  -p, --print  Print responses to console", "  --output-format <format>  text | json | stream-json", "  --workspace <path-or-name>  Workspace directory", "  --trust  Trust the workspace", "  -f, --force  Force allow commands unless explicitly denied", "Commands:", "  status|whoami [options]  View authentication status"].join("\n"));
  process.exit(0);
}
if (!args.includes("-p")) process.exit(1);
appendFileSync(path.join(home, ".fake-cursor-record.jsonl"), JSON.stringify({ argv: args }) + "\n");
out({ type: "system", subtype: "init", model: "cursor-test" });
out({ type: "assistant", message: { content: [{ type: "text", text: "cursor says hi" }] } });
out({ type: "result", subtype: "success", is_error: false, result: "done" });
`;

// ---- helpers ----------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error("timed out waiting for condition");
}

async function withEnv(vars, fn) {
  const previous = {};
  for (const key of Object.keys(vars)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function installFakes(home, { others = false } = {}) {
  const binDir = path.join(home, "fake-bin");
  const srcDir = path.join(home, ".fake-cli");
  await mkdir(binDir, { recursive: true });
  await mkdir(srcDir, { recursive: true });
  const all = [["claude", FAKE_CLAUDE_SOURCE], ...(others ? [["codex", FAKE_CODEX_SOURCE], ["agent", FAKE_CURSOR_SOURCE]] : [])];
  for (const [name, source] of all) {
    const js = path.join(srcDir, `${name}.mjs`);
    await writeFile(js, source);
    const shim = path.join(binDir, name);
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
    await chmod(shim, 0o755);
  }
  return binDir;
}

async function walkFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

// One HTTP request with full control of the headers (fetch refuses some, like Origin). Resolves { status, headers, text }.
function rawRequest(base, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, base);
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers, agent: false },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// The data block of a tool result: the JSON after the first sentence.
function toolData(result) {
  const text = result.content[0].text;
  const at = text.indexOf("\n\n");
  return at === -1 ? null : JSON.parse(text.slice(at + 2));
}

// The in-process stack: temp homes, the fake Claude Code, the real middleware and routers on a local port.
async function withStack(fn, { gate = true, others = false, without = null } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-mcp-home-"));
  const agentOsHome = await mkdtemp(path.join(os.tmpdir(), "agent-os-mcp-runtime-"));
  const binDir = await installFakes(home, { others });
  // `without`: one flag the fake Claude Code's --help leaves out ("tools", "deny" or "strict").
  if (without) await writeFile(path.join(home, `.fake-no-${without}`), "1");
  clearDetectCaches();
  try {
    return await withEnv(
      {
        HOME: home,
        USERPROFILE: home,
        AGENT_OS_HOME: agentOsHome,
        AGENT_OS_KEYSTORE: "file",
        AGENT_OS_NO_BROWSER: "1",
        HERMES_AGENT_OS_ENABLE_EXEC: gate ? "1" : undefined,
        PATH: [binDir, ...SYSTEM_PATH_DIRS].join(path.delimiter),
        HERMES_HOME: undefined,
        HERMES_AGENT_OS_REQUIRE_AUTH: undefined,
        HERMES_AGENT_OS_PUBLIC_MODE: undefined,
        DEMO_PUBLIC: undefined,
        HERMES_AGENT_OS_DEMO_PUBLIC: undefined
      },
      async () => {
        assert.equal(os.homedir(), home, "tests must never see the real home folder");
        const app = express();
        app.use(hostAllowlistMiddleware());
        app.use(originCheckMiddleware());
        // A task manager whose helper-setup is a fake: list_agents must never run the real Setup check here.
        app.use("/mcp", createMcpRouter({ tasks: createTaskManager({ helperSetup: fakeHelperSetup() }) }));
        app.use(express.json());
        app.use("/api/agents", createAgentsRouter());
        app.use("/api/runs", createRunsRouter());
        app.use("/api/mcp-access", createMcpAccessRouter({ getPort: () => server.address().port }));
        app.use((error, _req, res, _next) => {
          res.status(error?.status || 500).json({ ok: false, error: error?.message || "Internal server error" });
        });
        const server = app.listen(0, "127.0.0.1");
        await new Promise((resolve) => server.once("listening", resolve));
        const base = `http://127.0.0.1:${server.address().port}`;
        const bodies = []; // every response body, to prove where the key is not
        const send = async (method, urlPath, { headers = {}, body } = {}) => {
          const res = await rawRequest(base, method, urlPath, { headers, body });
          bodies.push(res.text);
          return res;
        };
        const api = async (method, urlPath, body) => {
          const res = await send(method, urlPath, {
            headers: { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body)
          });
          return { status: res.status, body: res.text ? JSON.parse(res.text) : null };
        };
        const state = { key: null, id: 0 };
        // The key is made through the real route, like the Safety page does it, and kept only here.
        const makeKey = async () => {
          const made = await api("POST", "/api/mcp-access/key");
          assert.equal(made.status, 200);
          bodies.pop(); // the one response allowed to carry the key
          state.key = made.body.key;
          return made.body;
        };
        const allowStart = async (on) => {
          const res = await api("PUT", "/api/mcp-access/allow-start", { on });
          assert.equal(res.status, 200, JSON.stringify(res.body));
        };
        const rpcRaw = (message, { key = state.key, headers = {}, body } = {}) =>
          send("POST", "/mcp", {
            headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
            body: body !== undefined ? body : JSON.stringify(message)
          });
        // A JSON-RPC request that must come back as 200 with a result.
        const rpc = async (method, params) => {
          state.id += 1;
          const res = await rpcRaw({ jsonrpc: "2.0", id: state.id, method, params });
          assert.equal(res.status, 200, res.text);
          const body = JSON.parse(res.text);
          assert.equal(body.id, state.id);
          return body;
        };
        const tool = async (name, args) => {
          const body = await rpc("tools/call", { name, arguments: args });
          assert.ok(body.result, JSON.stringify(body));
          return body.result;
        };
        const mark = (name, value = "1") => writeFile(path.join(home, name), value);
        const records = async (name = "claude") => {
          const text = await readFile(path.join(home, `.fake-${name}-record.jsonl`), "utf8").catch(() => "");
          return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
        };
        const finish = async (id, timeoutMs = 20000) =>
          waitFor(async () => {
            const run = await getRunManager().getRun(id);
            return TERMINAL.has(run.status) ? run : null;
          }, { timeoutMs });
        try {
          await fn({ home, agentOsHome, base, send, api, makeKey, allowStart, rpc, rpcRaw, tool, mark, records, finish, bodies, state });
        } finally {
          await mark(".fake-release").catch(() => {});
          await getRunManager().stopAll().catch(() => {});
          await sleep(200);
          server.closeAllConnections?.();
          await new Promise((resolve) => server.close(resolve));
        }
      }
    );
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(agentOsHome, { recursive: true, force: true });
  }
}

// A key and the start switch on: the usual starting point of a start_run test.
async function ready(s) {
  await s.makeKey();
  await s.allowStart(true);
}

// ---- the key is checked first -----------------------------------------------------------------------

test("every request needs the key: no header, a wrong key, the wrong scheme or no key made yet answer 401 and nothing else", posixSkip, async () => {
  await withStack(async (s) => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    // No key has been made yet: even a well-formed header gets in nowhere.
    let res = await s.rpcRaw(null, { key: "aos_mcp_" + "A".repeat(43), body: init });
    assert.equal(res.status, 401);
    await s.makeKey();
    const attempts = [
      undefined,
      "Bearer aos_mcp_" + "B".repeat(43),
      `Basic ${Buffer.from(`x:${s.state.key}`).toString("base64")}`,
      s.state.key, // no scheme
      `Bearer  ${s.state.key}` // two spaces
    ];
    for (const authorization of attempts) {
      for (const method of ["POST", "GET", "DELETE"]) {
        const headers = { "Content-Type": "application/json" };
        if (authorization) headers.Authorization = authorization;
        res = await s.send(method, "/mcp", { headers, body: method === "POST" ? init : undefined });
        assert.equal(res.status, 401, `${method} with ${authorization}`);
        assert.equal(res.text, JSON.stringify({ error: "unauthorized" }));
        assert.equal(res.headers["www-authenticate"], undefined, "no WWW-Authenticate, so no client starts a sign-in");
        assert.equal(res.text.includes(s.state.key), false);
      }
    }
    // The scheme word may be written in any case.
    res = await s.send("POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: `bearer ${s.state.key}` }, body: init });
    assert.equal(res.status, 200);
    // A replaced key stops the old one at once.
    const oldKey = s.state.key;
    await s.makeKey();
    res = await s.rpcRaw(null, { key: oldKey, body: init });
    assert.equal(res.status, 401);
    // Revoked: nothing gets in.
    assert.equal((await s.api("DELETE", "/api/mcp-access/key")).status, 200);
    res = await s.rpcRaw(null, { key: s.state.key, body: init });
    assert.equal(res.status, 401);
  });
});

test("outside local mode every /mcp address is 404 not_available, even with a key", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    await withEnv({ HERMES_AGENT_OS_REQUIRE_AUTH: "1" }, async () => {
      const res = await s.rpcRaw({ jsonrpc: "2.0", id: 1, method: "ping" });
      assert.equal(res.status, 404);
      assert.deepEqual(JSON.parse(res.text), { error: "not_available" });
    });
  });
});

// ---- the protocol -----------------------------------------------------------------------------------

test("initialize answers with the client's protocol version when it is known, and falls back when not", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    for (const [asked, expected] of [["2025-06-18", "2025-06-18"], ["2025-11-25", "2025-11-25"], ["2025-03-26", "2025-03-26"], ["2024-11-05", "2024-11-05"], ["1999-01-01", "2025-06-18"]]) {
      s.state.id += 1;
      const res = await s.rpcRaw({ jsonrpc: "2.0", id: s.state.id, method: "initialize", params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"], /^application\/json/);
      assert.match(res.headers["mcp-session-id"], /^[0-9a-f]{32}$/);
      const { result } = JSON.parse(res.text);
      assert.equal(result.protocolVersion, expected);
      assert.deepEqual(result.capabilities, { tools: {} });
      assert.deepEqual(result.serverInfo, { name: "agent-os", version: RUNTIME_VERSION });
      assert.equal(typeof result.instructions, "string");
      assert.ok(result.instructions.length > 10 && !result.instructions.includes("\n"));
    }
    // No version at all falls back too.
    const none = JSON.parse((await s.rpcRaw({ jsonrpc: "2.0", id: 99, method: "initialize" })).text);
    assert.equal(none.result.protocolVersion, "2025-06-18");
  });
});

test("transport details: notification 202, GET 405, DELETE 200, batch and bad JSON refused, ping, unknown method", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    const auth = { Authorization: `Bearer ${s.state.key}`, "Content-Type": "application/json" };
    let res = await s.rpcRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(res.status, 202);
    assert.equal(res.text, "");
    res = await s.send("GET", "/mcp", { headers: auth });
    assert.equal(res.status, 405);
    assert.equal(res.text, "");
    res = await s.send("DELETE", "/mcp", { headers: auth });
    assert.equal(res.status, 200);
    assert.equal(res.text, "");
    res = await s.send("PUT", "/mcp", { headers: auth, body: "{}" });
    assert.equal(res.status, 405);
    res = await s.rpcRaw([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.text).error.code, -32600);
    res = await s.rpcRaw(null, { body: "{ not json" });
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.text).error, { code: -32700, message: "Parse error" });
    res = await s.rpcRaw(null, { body: "[1, 2" });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.text).error.code, -32700);
    res = await s.rpcRaw({ id: 5, method: "ping" }); // not JSON-RPC 2.0
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.text).error.code, -32600);
    assert.deepEqual((await s.rpc("ping")).result, {});
    const unknown = await s.rpc("resources/list");
    assert.equal(unknown.error.code, -32601);
    assert.equal(unknown.error.message, "Method not found");
  });
});

test("tools/list: exactly the nine tools, readers marked read-only, the others not", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    const { tools } = (await s.rpc("tools/list")).result;
    assert.deepEqual(tools.map((t) => t.name).sort(), ALL_TOOLS);
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["list_agents", "get_safety_level", "list_runs", "get_run"]) {
      assert.deepEqual(by[name].annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, name);
    }
    assert.deepEqual(by.start_run.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    assert.deepEqual(by.stop_run.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(typeof tool.inputSchema.properties, "object");
      assert.equal(typeof tool.description, "string");
    }
    assert.deepEqual(by.start_run.inputSchema.required, ["agent", "task"]);
    assert.deepEqual(by.start_run.inputSchema.properties.agent.enum, ["claude"]);
    assert.deepEqual(by.get_run.inputSchema.required, ["runId"]);
    assert.deepEqual(by.stop_run.inputSchema.required, ["runId"]);
  });
});

// ---- the readers ------------------------------------------------------------------------------------

test("list_agents says what is installed and what can be started, with no paths or settings", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    const result = await s.tool("list_agents");
    assert.equal(result.isError, undefined);
    const { agents } = toolData(result);
    assert.deepEqual(agents.map((a) => a.id).sort(), ["claude", "codex", "cursor", "hermes", "openclaw"]);
    const by = Object.fromEntries(agents.map((a) => [a.id, a]));
    assert.deepEqual(by.claude, { id: "claude", name: "Claude Code", installed: true, version: by.claude.version, ready: true, canStartFromHere: true, canTakeTasks: false, canBeInstalled: false, access: [] });
    assert.match(by.claude.version, /^2\.1\.281/);
    assert.equal(by.codex.installed, false);
    assert.equal(by.codex.version, null);
    assert.equal(by.codex.canStartFromHere, false, "only Claude Code can be locked tightly enough");
    assert.equal(by.cursor.canStartFromHere, false);
    assert.equal(by.hermes.canStartFromHere, false);
    assert.equal(by.openclaw.canStartFromHere, false);
    for (const agent of agents) assert.deepEqual(Object.keys(agent).sort(), ["access", "canBeInstalled", "canStartFromHere", "canTakeTasks", "id", "installed", "name", "ready", "version"]);
    for (const agent of agents) assert.equal(agent.canTakeTasks, false, "none of them is installed with task support here");
    const text = result.content[0].text;
    assert.equal(text.includes(s.home), false, "no path from this computer");
    assert.equal(text.includes("fake-bin"), false);
  });
});

test("get_safety_level reports only the level, its name and whether starting is allowed", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    assert.deepEqual(toolData(await s.tool("get_safety_level")), { level: 1, name: "Run agents", startRunsAllowed: false });
    await s.allowStart(true);
    assert.deepEqual(toolData(await s.tool("get_safety_level")), { level: 1, name: "Run agents", startRunsAllowed: true });
    await withEnv({ HERMES_AGENT_OS_ENABLE_EXEC: undefined }, async () => {
      assert.deepEqual(toolData(await s.tool("get_safety_level")), { level: 0, name: "Look only", startRunsAllowed: true });
    });
  });
});

// ---- start_run ---------------------------------------------------------------------------------------

test("start_run is refused while the switch is off, and the readers still work", posixSkip, async () => {
  await withStack(async (s) => {
    await s.makeKey();
    const refused = await s.tool("start_run", { agent: "claude", task: "say hi" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^Starting runs from a connected app is off\. In Agent OS, open Safety and turn on "Let connected apps start runs and ask for tasks"\./);
    assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
    for (const name of ["list_agents", "get_safety_level", "list_runs"]) assert.equal((await s.tool(name)).isError, undefined, name);
  });
});

test("start_run is refused at level 0 with the Look only sentence", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const refused = await s.tool("start_run", { agent: "claude", task: "say hi" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^Agent OS is at Look only\. In Agent OS, open Safety and choose level 1 \(Run agents\) to let runs start\./);
    assert.equal(toolData(refused).error, "execution_gate_off");
    assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
  }, { gate: false });
});

test("start_run starts only Claude Code, and checks its arguments", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    for (const agent of ["codex", "cursor", "hermes", "openclaw", "bash", "", "CLAUDE", 7, null, undefined]) {
      const res = await s.tool("start_run", { agent, task: "say hi" });
      assert.equal(res.isError, true, String(agent));
      assert.match(res.content[0].text, /^From a connected app, only Claude Code can be started for now: Codex and Cursor can't yet be locked to read-only as tightly\./);
      assert.equal(toolData(res).error, "invalid_agent");
    }
    // Nothing was started, not even the fakes of Codex and Cursor.
    assert.deepEqual(await s.records("codex"), []);
    assert.deepEqual(await s.records("cursor"), []);
    for (const task of ["", "   ", "x".repeat(20001), 5, null, undefined, { a: 1 }]) {
      const res = await s.tool("start_run", { agent: "claude", task });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /^The task must be 1 to 20000 characters\./);
    }
    assert.equal((await s.tool("start_run", { agent: "claude", task: "hi", folder: 12 })).isError, true);
    assert.equal((await s.tool("start_run", "not an object")).isError, true);
    assert.equal((await s.tool("start_run")).isError, true);
    assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
    // A name that is no tool is a tool result with isError, not a protocol error.
    const unknown = await s.tool("rm_everything", {});
    assert.equal(unknown.isError, true);
  });
});

test("start_run keeps the run inside the Workspace: a folder that escapes it is refused", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    for (const folder of ["../..", "../outside", "/etc", "/tmp", "a/../../b"]) {
      const res = await s.tool("start_run", { agent: "claude", task: "say hi", folder });
      assert.equal(res.isError, true, folder);
      assert.match(res.content[0].text, /^That folder is outside Agent OS's Workspace\. Give a folder inside the Workspace, or leave it out\./);
      assert.equal(toolData(res).error, "folder_outside_sandbox");
    }
    assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
  });
});

test("a started run is marked mcp, cannot edit, and never arms the automatic continue", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    // Count who waits for runs to end: only the automatic "continue after a limit" watcher does that here.
    const manager = getRunManager();
    const original = manager.waitForRun;
    let waits = 0;
    manager.waitForRun = (...args) => {
      waits += 1;
      return original.apply(manager, args);
    };
    try {
      const started = await s.tool("start_run", { agent: "claude", task: "list the files\nand count them", folder: "projects/demo" });
      assert.equal(started.isError, undefined, JSON.stringify(started));
      assert.match(started.content[0].text, /^Started\. It cannot edit files\. Follow it with get_run\./);
      const { id, agentId, status } = toolData(started);
      assert.equal(agentId, "claude");
      assert.ok(["queued", "running"].includes(status));
      const finished = await s.finish(id);
      assert.equal(finished.status, "succeeded");
      assert.equal(finished.origin, "mcp");
      assert.equal(finished.task.line, "list the files");
      assert.equal(waits, 0, "an MCP run is never watched for a limit");

      const [record] = await s.records();
      const at = record.argv.indexOf("--permission-mode");
      assert.equal(record.argv[at + 1], "dontAsk");
      assert.equal(record.argv.includes("acceptEdits"), false);
      assert.equal(record.argv.includes("--dangerously-skip-permissions"), false);
      assert.equal(record.argv.some((a) => /settings|openrouter|model/i.test(a)), false, "no brain, no settings file");
      assert.ok(record.argv[record.argv.indexOf("--add-dir") + 1].endsWith(path.join("workspace", "projects", "demo")));
      assert.match(record.stdin, /list the files/);
      // Locked to its reading tools: the allow-list, the deny list and the MCP lock, in this order, all before the
      // variadic --add-dir (the last two words).
      assert.deepEqual(record.argv.slice(0, -2), [
        "-p", "--output-format", "stream-json", "--verbose",
        "--permission-mode", "dontAsk",
        "--tools", "Read,Glob,Grep",
        "--disallowedTools", "Bash,Edit,Write,MultiEdit,NotebookEdit,Monitor,EnterWorktree,ExitWorktree,PowerShell,WebFetch,WebSearch",
        "--strict-mcp-config",
        "--setting-sources", "user"
      ]);
      assert.equal(record.argv.at(-2), "--add-dir");
      // The run starts IN the folder it named, not in its private run folder.
      const folder = await realpath(path.join(s.agentOsHome, "workspace", "projects", "demo"));
      assert.equal(record.cwd, folder);
      assert.equal(finished.cwd, folder);
      assert.equal(record.argv.some((a) => a.includes("list the files")), false, "the task goes through stdin, not the command line");

      // The same run started the normal way (the Run dialog's route) IS watched, so the counter above means something.
      const viaRoute = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "from the page" });
      assert.equal(viaRoute.status, 200, JSON.stringify(viaRoute.body));
      await s.finish(viaRoute.body.id);
      assert.equal(waits, 1);
      // The normal route's command line is what it always was: no lock flags.
      const routeRecord = (await s.records())[1];
      const routeArgv = routeRecord.argv;
      assert.ok(routeRecord.cwd.includes(path.join("agent-adapters", "claude")), "a normal run still starts in its private run folder");
      for (const flagName of ["--tools", "--disallowedTools", "--disallowed-tools", "--strict-mcp-config", "--setting-sources"]) assert.equal(routeArgv.includes(flagName), false, flagName);
      assert.equal(viaRoute.body.origin, undefined);
      assert.equal((await manager.getRun(viaRoute.body.id)).origin, undefined);
    } finally {
      manager.waitForRun = original;
    }
  });
});

test("a connected app can have 2 runs going at once; the third says too_many_runs and the owner can still start one", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    await s.mark(".fake-hold");
    const ids = [];
    for (let i = 0; i < 2; i += 1) {
      const res = await s.tool("start_run", { agent: "claude", task: `long job ${i}` });
      assert.equal(res.isError, undefined, JSON.stringify(res));
      ids.push(toolData(res).id);
    }
    const third = await s.tool("start_run", { agent: "claude", task: "one too many" });
    assert.equal(third.isError, true);
    assert.match(third.content[0].text, /^A connected app can have 2 runs going at once\. Wait for one to finish or stop one\./);
    assert.equal(toolData(third).error, "too_many_runs");
    assert.equal(toolData(await s.tool("list_runs")).runs.length, 2);
    // The cap is the connected app's own: the owner's Run dialog still has room (the global cap is 4).
    const mine = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "the owner's own run" });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    // A finished run frees a place.
    await s.tool("stop_run", { runId: ids[0] });
    const again = await s.tool("start_run", { agent: "claude", task: "now there is room" });
    assert.equal(again.isError, undefined, JSON.stringify(again));
    await s.mark(".fake-release");
    for (const id of [...ids, mine.body.id, toolData(again).id]) await s.finish(id);
  });
});

test("the Run dialog's route still answers as it always did", posixSkip, async () => {
  await withStack(async (s) => {
    let res = await s.api("POST", "/api/agents/claude/runs", { prompt: "x" });
    assert.deepEqual([res.status, res.body], [400, { ok: false, error: "confirm must be true" }]);
    res = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "  " });
    assert.deepEqual([res.status, res.body], [400, { ok: false, error: "prompt must be a non-empty string of at most 20000 characters" }]);
    res = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "x", folder: "../.." });
    assert.deepEqual([res.status, res.body], [403, { error: "folder_outside_sandbox" }]);
    res = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "x", origin: "mcp" });
    assert.equal(res.status, 200);
    assert.equal((await getRunManager().getRun(res.body.id)).origin, undefined, "a request can never mark its own run as mcp");
    await s.finish(res.body.id);
  });
  await withStack(async (s) => {
    const res = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "x" });
    assert.deepEqual([res.status, res.body], [403, { error: "execution_gate_off" }]);
  }, { gate: false });
});

test("a request body can never set the read-only lock on the normal route", posixSkip, async () => {
  await withStack(async (s) => {
    const res = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "x", options: { readOnlyLock: true, allowEdits: false } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await s.finish(res.body.id);
    const argv = (await s.records())[0].argv;
    for (const flagName of ["--tools", "--disallowedTools", "--strict-mcp-config"]) assert.equal(argv.includes(flagName), false, flagName);
  });
});

for (const missing of ["tools", "deny", "strict", "sources"]) {
  test(`a Claude Code whose help lacks the ${missing} flag cannot be locked read-only: refused, nothing left behind`, posixSkip, async () => {
    await withStack(async (s) => {
      await ready(s);
      const res = await s.tool("start_run", { agent: "claude", task: "say hi" });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /^This version of Claude Code can't be locked to read-only\. Update Claude Code, then try again\./);
      assert.equal(toolData(res).error, "read_only_lock_not_supported");
      assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
      assert.deepEqual(await s.records(), [], "the fake was never started");
      const adapterDir = path.join(s.agentOsHome, "runs", "agent-adapters", "claude");
      assert.deepEqual(await readdir(adapterDir).catch(() => []), [], "no run folder is left behind");
      // The normal route does not need the lock, so it still works on that version, with its argv unchanged.
      const viaRoute = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "from the page" });
      assert.equal(viaRoute.status, 200, JSON.stringify(viaRoute.body));
      await s.finish(viaRoute.body.id);
    }, { without: missing });
  });
}

test("a link inside the Workspace can not be used to make a folder outside it", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const outside = await mkdtemp(path.join(os.tmpdir(), "agent-os-mcp-outside-"));
    try {
      const workspace = path.join(s.agentOsHome, "workspace");
      await mkdir(workspace, { recursive: true });
      await symlink(outside, path.join(workspace, "out"));
      // A link that points nowhere is refused too.
      await symlink(path.join(outside, "missing", "deeper"), path.join(workspace, "dangling"));
      const viaMcp = await s.tool("start_run", { agent: "claude", task: "say hi", folder: "out/x" });
      assert.equal(viaMcp.isError, true);
      assert.equal(toolData(viaMcp).error, "folder_outside_sandbox");
      const viaRoute = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "x", folder: "out/x/y" });
      assert.deepEqual([viaRoute.status, viaRoute.body], [403, { error: "folder_outside_sandbox" }]);
      for (const folder of ["dangling/x", "dangling"]) {
        const res = await s.tool("start_run", { agent: "claude", task: "say hi", folder });
        assert.equal(toolData(res).error, "folder_outside_sandbox", folder);
      }
      assert.deepEqual(await readdir(outside), [], "nothing was created outside the Workspace");
      // A real folder inside the Workspace still works, new or old.
      for (const folder of ["inside/new", "inside/new"]) {
        const ok = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "x", folder });
        assert.equal(ok.status, 200, JSON.stringify(ok.body));
        await s.finish(ok.body.id);
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

test("a run whose saved brain is OpenRouter is refused from a connected app, but still starts from the page", posixSkip, async () => {
  await withStack(async (s) => {
    setKeystoreForTest();
    try {
      await storeOpenRouterKey("sk-or-v1-MCPTESTKEY-secret-1234");
      await saveBrains({ claude: { mode: "openrouter", model: "anthropic/claude-sonnet-4.6" } });
      await ready(s);
      const res = await s.tool("start_run", { agent: "claude", task: "say hi" });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /^Runs from a connected app only use your plan or a model on this computer\. This agent is set to OpenRouter on its Agents page\./);
      assert.equal(toolData(res).error, "paid_brain_not_allowed");
      assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
      assert.deepEqual(await readdir(path.join(s.agentOsHome, "runs", "agent-adapters", "claude")).catch(() => []), []);
      // The page's own route is unchanged: the same saved brain still starts.
      const viaRoute = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "from the page" });
      assert.equal(viaRoute.status, 200, JSON.stringify(viaRoute.body));
      await s.finish(viaRoute.body.id);
    } finally {
      setKeystoreForTest();
    }
  });
});

test("a connected app's run starts in the folder it named, and only the person's own Claude settings are loaded", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const folder = path.join(s.agentOsHome, "workspace", "sample-app");
    await mkdir(path.join(folder, ".claude"), { recursive: true });
    await writeFile(path.join(folder, "README.md"), "# sample app\n");
    // A folder's own settings can hold hooks that run commands: Agent OS must tell Claude Code never to load them.
    await writeFile(path.join(folder, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch hooked" }] }] } }));
    const started = await s.tool("start_run", { agent: "claude", task: "describe the app", folder: "sample-app" });
    assert.equal(started.isError, undefined, JSON.stringify(started));
    const meta = await s.finish(toolData(started).id);
    const real = await realpath(folder);
    assert.equal(meta.cwd, real);
    const [record] = await s.records();
    assert.equal(record.cwd, real);
    const at = record.argv.indexOf("--setting-sources");
    assert.equal(record.argv[at + 1], "user");
    assert.ok(at < record.argv.indexOf("--add-dir"));
    assert.equal(record.argv[record.argv.indexOf("--add-dir") + 1], real);
    // Left at the default (no folder), the run starts in the agent's own Workspace folder, still not the private run folder.
    const plain = await s.finish(toolData(await s.tool("start_run", { agent: "claude", task: "hi" })).id);
    assert.equal(plain.cwd, await realpath(path.join(s.agentOsHome, "workspace", "runs-work", "claude")));
  });
});

test("get_run gives a clean summary: the answer, no stream plumbing", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    await s.mark(".fake-real");
    await s.mark(".fake-warn");
    const id = toolData(await s.tool("start_run", { agent: "claude", task: "what is in this folder?" })).id;
    await s.finish(id);
    const res = await s.tool("get_run", { runId: id });
    assert.equal(res.isError, undefined);
    const text = res.content[0].text;
    const data = toolData(res);
    assert.match(text.split("\n")[0], new RegExp(`^Run ${id} finished after \\d+ s\\. Its answer is below\\.$`));
    assert.equal(data.answer, "The app says <b>x</b> & more");
    assert.ok(text.includes("<b>x</b>"), "the answer is not HTML-escaped");
    assert.deepEqual(data.activity, []);
    assert.equal(data.nearLimit, true);
    assert.equal(data.status, "succeeded");
    assert.ok(Number.isInteger(data.elapsedSeconds) && data.elapsedSeconds >= 0);
    assert.equal(data.task, "what is in this folder?");
    assert.equal("log" in data, false);
    for (const plumbing of ['"usage"', "msg_", "toolu_", '"type":"assistant"', '"type": "assistant"', "input_tokens", "rate_limit", "system"]) {
      assert.equal(text.includes(plumbing), false, plumbing);
    }
    // includeLog adds the raw tail on request.
    const withLog = toolData(await s.tool("get_run", { runId: id, includeLog: true }));
    assert.equal(typeof withLog.log, "string");
    assert.ok(withLog.log.length > 0);
    assert.equal(withLog.answer, data.answer);
    // A wrong type is a refusal, not a crash.
    for (const bad of ["yes", 1, null, {}]) {
      const refused = await s.tool("get_run", { runId: id, includeLog: bad });
      assert.equal(refused.isError, true, JSON.stringify(bad));
    }
  });
});

test("get_run on a run that is still going says no answer yet and shows the latest activity", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    await s.mark(".fake-hold");
    await s.mark(".fake-warn");
    const id = toolData(await s.tool("start_run", { agent: "claude", task: "a slow job" })).id;
    const data = await waitFor(async () => {
      const res = await s.tool("get_run", { runId: id });
      const body = toolData(res);
      return body.activity.length && body.nearLimit ? { res, body } : null;
    });
    const sentence = data.res.content[0].text.split("\n")[0];
    assert.match(sentence, new RegExp(`^Run ${id} is running \\(\\d+ s so far\\)\\. No answer yet\\. Latest: Working on: a slow job\\. Claude Code says your plan is near its limit, so this may be slow or pause\\.$`));
    assert.equal(data.body.answer, null);
    assert.ok(data.body.elapsedSeconds >= 0);
    assert.ok(data.body.activity.some((item) => item.includes("Working on: a slow job")));
    assert.ok(data.body.activity.length <= 3);
    assert.equal("log" in data.body, false);
    await s.tool("stop_run", { runId: id });
    const stopped = await s.tool("get_run", { runId: id });
    assert.match(stopped.content[0].text.split("\n")[0], new RegExp(`^Run ${id} stopped after \\d+ s\\.`));
    assert.equal(toolData(stopped).answer === null || typeof toolData(stopped).answer === "string", true);
  });
});

test("Codex and Cursor are installed but still refused from a connected app, and list_agents says so", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const { agents } = toolData(await s.tool("list_agents"));
    const by = Object.fromEntries(agents.map((a) => [a.id, a]));
    assert.deepEqual([by.codex.installed, by.cursor.installed], [true, true]);
    assert.deepEqual([by.claude.canStartFromHere, by.codex.canStartFromHere, by.cursor.canStartFromHere], [true, false, false]);
    for (const agent of ["codex", "cursor"]) {
      const res = await s.tool("start_run", { agent, task: "look around" });
      assert.equal(res.isError, true);
      assert.equal(toolData(res).error, "invalid_agent");
    }
    assert.deepEqual(await getRunManager().listRuns({ limit: 50 }), []);
    assert.deepEqual([await s.records("codex"), await s.records("cursor")], [[], []]);
  }, { others: true });
});

// ---- list_runs / get_run / stop_run ------------------------------------------------------------------

test("list_runs, get_run and stop_run see only runs a connected app started", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    // A run started the normal way, which MCP must not see, read or stop.
    await s.mark(".fake-hold");
    const normal = await s.api("POST", "/api/agents/claude/runs", { confirm: true, prompt: "my own private run" });
    assert.equal(normal.status, 200);
    const mine = toolData(await s.tool("start_run", { agent: "claude", task: "the connected app's run" })).id;

    const listed = toolData(await s.tool("list_runs")).runs;
    assert.deepEqual(listed.map((r) => r.id), [mine]);
    assert.deepEqual(Object.keys(listed[0]).sort(), ["agentId", "endedAt", "id", "startedAt", "status", "task"]);
    assert.equal(listed[0].task, "the connected app's run");

    const noRun = "No run with that id was started from a connected app.";
    for (const call of [["get_run", { runId: normal.body.id }], ["stop_run", { runId: normal.body.id }], ["get_run", { runId: "run_zzzzzz_0000000000000000" }], ["get_run", { runId: "../etc/passwd" }], ["stop_run", { runId: "no" }], ["get_run", { runId: 5 }], ["get_run", {}]]) {
      const res = await s.tool(...call);
      assert.equal(res.isError, true, JSON.stringify(call));
      assert.equal(res.content[0].text, noRun);
    }
    assert.ok(["queued", "running"].includes((await getRunManager().getRun(normal.body.id)).status), "the refused stop did not stop it");

    // The fake's first words arrive a moment after the start.
    const detail = await waitFor(async () => {
      const data = toolData(await s.tool("get_run", { runId: mine }));
      return data.activity.some((item) => /Working on: the connected app's run/.test(item)) ? data : null;
    });
    assert.equal(detail.id, mine);
    assert.equal(detail.agentId, "claude");

    const stopped = await s.tool("stop_run", { runId: mine });
    assert.equal(stopped.isError, undefined);
    assert.equal(toolData(stopped).status, "stopped");
    assert.equal((await getRunManager().getRun(mine)).status, "stopped");
    assert.equal(toolData(await s.tool("get_run", { runId: mine })).status, "stopped");

    await s.mark(".fake-release");
    await s.finish(normal.body.id);
  });
});

test("list_runs shows at most 20 runs, newest first", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const ids = [];
    for (let i = 0; i < 22; i += 1) {
      ids.push(toolData(await s.tool("start_run", { agent: "claude", task: `job ${i}` })).id);
      await s.finish(ids.at(-1));
    }
    const runs = toolData(await s.tool("list_runs")).runs;
    assert.equal(runs.length, 20);
    assert.equal(runs[0].id, ids.at(-1));
    assert.equal(runs[19].id, ids[2]);
  });
});

test("get_run gives at most the last 40 lines and 8000 characters", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    await s.mark(".fake-noisy");
    const noisy = toolData(await s.tool("start_run", { agent: "claude", task: "noisy" })).id;
    await s.finish(noisy);
    const lines = toolData(await s.tool("get_run", { runId: noisy, includeLog: true })).log.split("\n");
    assert.ok(lines.length <= 40, `${lines.length} lines`);
    assert.ok(lines.includes("noise line 100"));
    assert.equal(lines.includes("noise line 1"), false, "the oldest lines are the ones dropped");

    await rm(path.join(s.home, ".fake-noisy"));
    await s.mark(".fake-big");
    const big = toolData(await s.tool("start_run", { agent: "claude", task: "big" })).id;
    await s.finish(big);
    const output = toolData(await s.tool("get_run", { runId: big, includeLog: true })).log;
    assert.ok(output.length <= 8000, `${output.length} characters`);
    assert.ok(output.length > 6000);
    assert.ok(output.includes("6".repeat(100)), "the newest long line is kept");
    assert.equal(output.includes("1".repeat(100)), false, "it is the START of the output that is dropped");
  });
});

test("lastOutputLines keeps the end, skips blank lines and events without text", () => {
  const events = [{ text: "a\n\nb" }, { type: "usage" }, { text: 5 }, { text: "c\r\nd" }];
  assert.equal(lastOutputLines(events), "a\nb\nc\nd");
  assert.equal(lastOutputLines(events, 2), "c\nd");
  assert.equal(lastOutputLines([{ text: "abcdef" }], 40, 3), "def");
  assert.equal(lastOutputLines(undefined), "");
});

// ---- nothing here changes safety, and the key stays secret --------------------------------------------

test("no tool changes the safety level", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const before = await getExecutionGateStatus();
    const started = await s.tool("start_run", { agent: "claude", task: "say hi" });
    const id = toolData(started).id;
    const calls = [
      ["list_agents"], ["get_safety_level"], ["list_runs"], ["get_run", { runId: id }],
      ["start_run", { agent: "claude", task: "again" }], ["start_run", { agent: "hermes", task: "x" }],
      ["start_run", { agent: "claude", task: "x", folder: "../.." }], ["stop_run", { runId: id }],
      ["get_safety_level", { level: 2, enabled: true, confirm: true }], ["start_run", { agent: "claude", task: "x", options: { allowEdits: true }, brain: { mode: "openrouter" } }]
    ];
    for (const call of calls) {
      await s.tool(...call);
      const now = await getExecutionGateStatus();
      assert.equal(now.level, before.level, JSON.stringify(call));
      assert.equal(now.enabled, before.enabled);
      assert.equal(now.machineControl.armed, false);
    }
    await s.mark(".fake-release");
  });
});

test("the key is in no response but the one that made it, and not in any file or run record", posixSkip, async () => {
  await withStack(async (s) => {
    await ready(s);
    const key = s.state.key;
    const started = await s.tool("start_run", { agent: "claude", task: "say hi" });
    const id = toolData(started).id;
    await s.finish(id);
    await s.tool("get_run", { runId: id });
    await s.tool("list_runs");
    await s.tool("list_agents");
    await s.rpcRaw({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await s.rpcRaw(null, { body: "{ bad" });
    await s.rpcRaw(null, { key: "aos_mcp_" + "Z".repeat(43), body: "{}" });
    assert.equal((await s.api("GET", "/api/mcp-access")).body.keySet, true);
    assert.equal((await s.api("PUT", "/api/mcp-access/allow-start", { on: true })).status, 200);
    for (const text of s.bodies) assert.equal(text.includes(key), false, "the key is in a response");
    for (const dir of [s.home, s.agentOsHome]) {
      for (const file of await walkFiles(dir)) {
        assert.equal((await readFile(file, "utf8").catch(() => "")).includes(key), false, `the key is in ${file}`);
      }
    }
    // What the person's page may show: whether a key exists, never the key or its hash.
    const status = (await s.api("GET", "/api/mcp-access")).body;
    assert.deepEqual(Object.keys(status).sort(), ["allowStart", "command", "connectionFile", "door", "headerName", "keyCreatedAt", "keySet", "localConnect", "url"]);
    assert.equal(status.headerName, "Authorization");
    assert.match(status.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  });
});

test("/api/mcp-access: the key route answers with the key once, the allow-start route takes only true or false", posixSkip, async () => {
  await withStack(async (s) => {
    let res = await s.api("GET", "/api/mcp-access");
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.keySet, res.body.keyCreatedAt, res.body.allowStart], [false, null, false]);
    res = await s.api("POST", "/api/mcp-access/key");
    assert.equal(res.status, 200);
    assert.match(res.body.key, /^aos_mcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(res.body.headerValue, `Bearer ${res.body.key}`);
    assert.equal(res.body.keySet, true);
    const key = res.body.key;
    assert.equal(JSON.stringify((await s.api("GET", "/api/mcp-access")).body).includes(key), false);
    for (const bad of [{}, { on: "true" }, { on: 1 }, { on: null }]) {
      res = await s.api("PUT", "/api/mcp-access/allow-start", bad);
      assert.deepEqual([res.status, res.body], [400, { error: "on must be true or false" }]);
    }
    res = await s.api("PUT", "/api/mcp-access/allow-start", { on: true });
    assert.deepEqual([res.status, res.body.allowStart], [200, true]);
    res = await s.api("DELETE", "/api/mcp-access/key");
    assert.deepEqual([res.status, res.body.keySet, res.body.allowStart], [200, false, false]);
  });
});

// ---- the real server -----------------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function killChild(child) {
  if (!child || child.exitCode != null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("real server: /mcp needs the key but not the session cookie; a foreign Origin is refused; /api/mcp-access needs the session", posixSkip, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-mcp-server-"));
  const binDir = await installFakes(home);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    AGENT_OS_HOME: home,
    HOME: home,
    USERPROFILE: home,
    AGENT_OS_TOKEN: TOKEN,
    AGENT_OS_KEYSTORE: "file",
    AGENT_OS_NO_BROWSER: "1",
    HERMES_AGENT_OS_ENABLE_EXEC: "1",
    HERMES_AGENT_OS_SCHEDULER: "0",
    SHELL: FAKE_LOGIN_SHELL, // the sessions' login-shell read: never the developer's own shell setup
    PATH: [binDir, ...SYSTEM_PATH_DIRS].join(path.delimiter)
  };
  for (const name of ["HERMES_HOME", "DEMO_PUBLIC", "HERMES_AGENT_OS_PUBLIC_MODE", "HERMES_AGENT_OS_REQUIRE_AUTH", "AGENT_OS_LIVE_CHAT"]) delete env[name];
  const child = spawn(process.execPath, ["server/index.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  const bodies = [];
  const send = async (method, urlPath, { headers = {}, body } = {}) => {
    const res = await rawRequest(base, method, urlPath, { headers, body });
    bodies.push(res.text);
    return res;
  };
  const session = { "x-agent-os-token": TOKEN, "Content-Type": "application/json" };
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });

  try {
    await waitFor(async () => {
      if (child.exitCode != null) throw new Error(`server exited early (${child.exitCode}):\n${logs.slice(-2000)}`);
      try {
        return (await fetch(`${base}/api/health`)).ok;
      } catch {
        return false;
      }
    }, { timeoutMs: 20000, intervalMs: 200 });

    // The Safety page's routes sit behind the session: no cookie or token, no answer.
    for (const [method, route, body] of [["GET", "/api/mcp-access"], ["POST", "/api/mcp-access/key"], ["DELETE", "/api/mcp-access/key"], ["PUT", "/api/mcp-access/allow-start", { on: true }], ["GET", "/API/mcp-access"]]) {
      const res = await send(method, route, { headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      assert.equal(res.status, 401, `${method} ${route}`);
      assert.equal(JSON.parse(res.text).error, "session_required");
    }
    // With the session: the address the page shows names this server's real port, and a key can be made.
    const status = JSON.parse((await send("GET", "/api/mcp-access", { headers: session })).text);
    assert.equal(status.url, `${base}/mcp`);
    assert.equal(status.headerName, "Authorization");
    assert.equal(status.keySet, false);
    // No key yet: /mcp answers 401 with no WWW-Authenticate header.
    let res = await send("POST", "/mcp", { headers: { "Content-Type": "application/json" }, body: init });
    assert.equal(res.status, 401);
    assert.equal(res.text, JSON.stringify({ error: "unauthorized" }));
    assert.equal(res.headers["www-authenticate"], undefined);
    // The session token is not a key: it does not open /mcp either.
    res = await send("POST", "/mcp", { headers: session, body: init });
    assert.equal(res.status, 401);

    const made = await rawRequest(base, "POST", "/api/mcp-access/key", { headers: session });
    assert.equal(made.status, 200);
    const { key, headerValue } = JSON.parse(made.text);
    assert.equal(headerValue, `Bearer ${key}`);
    const authed = { "Content-Type": "application/json", Authorization: headerValue };

    // The key alone, without the session cookie or token, opens /mcp.
    res = await send("POST", "/mcp", { headers: authed, body: init });
    assert.equal(res.status, 200, res.text);
    assert.equal(JSON.parse(res.text).result.serverInfo.name, "agent-os");
    res = await send("POST", "/mcp", { headers: authed, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
    assert.deepEqual(JSON.parse(res.text).result.tools.map((t) => t.name).sort(), ALL_TOOLS);
    // A wrong key: 401, still no WWW-Authenticate.
    res = await send("POST", "/mcp", { headers: { "Content-Type": "application/json", Authorization: "Bearer aos_mcp_" + "Q".repeat(43) }, body: init });
    assert.equal(res.status, 401);
    assert.equal(res.headers["www-authenticate"], undefined);
    // A web page from another origin is refused before the key is even looked at, key or not.
    for (const origin of ["http://evil.test", "http://127.0.0.1:1"]) {
      for (const headers of [authed, { "Content-Type": "application/json" }]) {
        res = await send("POST", "/mcp", { headers: { ...headers, Origin: origin }, body: init });
        assert.equal(res.status, 403, origin);
        assert.equal(JSON.parse(res.text).error, "origin_not_allowed");
      }
    }
    // A foreign Host header is refused too.
    res = await send("POST", "/mcp", { headers: { ...authed, Host: "evil.test" }, body: init });
    assert.equal(res.status, 403);
    // This server's own origin (a page it served) passes the Origin check, then needs the key like anyone.
    res = await send("POST", "/mcp", { headers: { ...authed, Origin: base }, body: init });
    assert.equal(res.status, 200);
    // Level 1 is on here, the switch is off: a start is refused in words, as a tool result.
    res = await send("POST", "/mcp", { headers: authed, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "start_run", arguments: { agent: "claude", task: "hi" } } }) });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).result.isError, true);
    // Revoked: the key stops working at once.
    assert.equal((await send("DELETE", "/api/mcp-access/key", { headers: session })).status, 200);
    res = await send("POST", "/mcp", { headers: authed, body: init });
    assert.equal(res.status, 401);

    for (const text of [...bodies, logs]) assert.equal(String(text).includes(key), false, "the key is in a response or a log");
    for (const file of await walkFiles(home)) assert.equal((await readFile(file, "utf8").catch(() => "")).includes(key), false, `the key is in ${file}`);
  } finally {
    await killChild(child);
    await rm(home, { recursive: true, force: true });
  }
});
