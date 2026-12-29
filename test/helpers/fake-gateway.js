// A fake Hermes for the gateway tests: a `hermes` script that answers `gateway attach`, and a small gateway (a local
// `ws` server) that records every call it gets and plays the events a test scripts. Not a test file: the runner only
// runs test/*.test.js. Nothing here starts a real agent or touches a real Hermes folder.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";

export const FAKE_SECRET = "single-use-credential-for-tests-0123456789";

// The `hermes` script. FAKE_GATEWAY_URL says where the gateway is; every call is appended to FAKE_HERMES_LOG.
// FAKE_ATTACH_MODE: "ok" (default), "fail" (exits 1 and prints the credential on stderr), "remote" (a wss address),
// "old" (the older field names).
export async function makeFakeHermes(dir) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "hermes");
  const source = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_HERMES_LOG) fs.appendFileSync(process.env.FAKE_HERMES_LOG, JSON.stringify(args) + "\\n");
const secret = ${JSON.stringify(FAKE_SECRET)};
if (args[0] === "gateway" && args[1] === "attach" && args.includes("--help")) {
  console.log("usage: hermes gateway attach [--json] [--start] [--timeout N]");
} else if (args[0] === "gateway" && args[1] === "attach") {
  const mode = process.env.FAKE_ATTACH_MODE || "ok";
  const url = process.env.FAKE_GATEWAY_URL || "ws://127.0.0.1:1/api/ws";
  if (mode === "fail") { console.error("attach failed with " + secret); process.exit(1); }
  if (mode === "remote") console.log(JSON.stringify({ url: "wss://example.com/api/ws", protocols: [secret] }));
  else if (mode === "old") console.log(JSON.stringify({ ws_url: url, subprotocols: [secret] }));
  else console.log("some notice\\n" + JSON.stringify({ url, protocols: [secret] }));
} else if (args.includes("--help")) {
  console.log("usage: hermes chat --toolsets TOOLSETS --query-file X --oneshot -Q");
} else {
  console.log("fake hermes");
}
`;
  await writeFile(file, source);
  await chmod(file, 0o755);
  return file;
}

export function newTempDir(prefix = "agent-os-gw-") {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function readLog(file) {
  try {
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error("timed out waiting for condition");
}

const TOOLS_BY_TOOLSET = {
  todo: { other: ["tool_search", "tool_describe", "tool_call"] },
  web: { web: ["web_extract", "web_search"] },
  computer_use: { computer_use: ["computer_use"] }
};
// What Hermes reports for a full task (several tool groups at once).
export const FULL_TOOLS = {
  web: ["web_extract", "web_search"],
  file: ["patch", "read_file", "search_files", "write_file"],
  terminal: ["process_manage", "terminal"],
  code_execution: ["execute_code"],
  computer_use: ["computer_use"],
  vision: ["vision_analyze"],
  todo: ["todo_list"]
};

// A gateway on a free local port. `script` hooks:
//   describeParams        what runtime.describe lists (default: includes toolsets and ignore_rules)
//   info(toolset)         the info object session.create returns (default: the real shape)
//   onSubmit(ctx)         called after prompt.submit's reply is sent; ctx.emit(type, payload) plays an event
//   submitDelayMs         delay before prompt.submit is answered (createDelayMs: the same for session.create)
//   runtimeCheck          what setup.runtime_check answers: a function returning the result, or "silent" (never answers).
//                         Without it the method is "not found", as on an older Hermes.
//   closeError            session.close answers "method not found" (as on the real version)
//   processes             background commands the session owns: [{ session_id, command, status }]; process.list shows them,
//                         process.stop ends them (unless processStop is "fails" = they stay, or "missing" = Hermes lacks the call)
//   processList           "missing" -> process.list answers "method not found"; "unsupported" -> code 4001 "unsupported_projection" (a session
//                         that runs with its own settings); "unsupported-other" -> code 4001 with another message
//   processStop           the same three words for process.stop, and "fails"
//   processListFails      how many times process.list fails first (with Hermes's code 5010), then it answers
//   staleOnce             the first session.interrupt fails with stale_generation and the generation moves on
//   mcpStatus             what mcp.servers.status answers: a function returning the result. Without it the method is "not found".
//   createFails(params)   a function; when it returns a message, session.create answers that error (a refused tool group)
export async function startFakeGateway(script = {}) {
  const calls = [];
  const sockets = new Set();
  const state = { generation: 1, running: false, messages: [], staleLeft: script.staleOnce ? 1 : 0, toolset: "todo", processes: (script.processes || []).map((entry) => ({ ...entry })) };
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) => (protocols.has(FAKE_SECRET) ? FAKE_SECRET : false)
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `ws://127.0.0.1:${server.address().port}/api/ws`;

  const emit = (type, payload = {}, extra = {}) => {
    for (const socket of sockets) {
      if (socket.readyState !== 1) continue;
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "event",
          params: { type, session_id: "sess1", execution_generation: state.generation, payload, ...extra }
        })
      );
    }
  };

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", async (raw) => {
      const request = JSON.parse(raw.toString());
      const { id, method, params = {} } = request;
      calls.push({ method, params });
      const reply = (result) => socket.readyState === 1 && socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      const fail = (code, message, data) =>
        socket.readyState === 1 && socket.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }));
      switch (method) {
        case "runtime.describe":
          return reply({ session_create: { parameters: script.describeParams || ["toolsets", "ignore_rules", "cwd", "title", "run_budget"] } });
        case "setup.runtime_check":
          if (script.runtimeCheck === undefined) return fail(-32601, "Method not found");
          if (script.runtimeCheck === "silent") return undefined;
          return reply(script.runtimeCheck());
        case "mcp.servers.status":
          if (script.mcpStatus === undefined) return fail(-32601, "Method not found");
          return reply(script.mcpStatus());
        case "session.create": {
          if (script.createDelayMs) await sleep(script.createDelayMs);
          if (script.createFails?.(params)) return fail(4002, script.createFails(params));
          if (script.createSilent?.()) return undefined;
          state.toolset = params.toolsets?.[0] || "todo";
          const info = script.info
            ? script.info(state.toolset)
            : { tools: params.toolsets?.length > 1 ? FULL_TOOLS : TOOLS_BY_TOOLSET[state.toolset] || {}, mcp_servers: [], yolo: false, approval_mode: "manual", model: "test-model" };
          return reply({ stored_session_id: "sess1", execution_generation: state.generation, ...(info === undefined ? {} : { info }) });
        }
        case "session.info":
          return reply({ info: script.sessionInfo ? script.sessionInfo(state.toolset) : undefined });
        case "prompt.submit": {
          if (script.submitDelayMs) await sleep(script.submitDelayMs);
          state.running = true;
          reply({ admission_id: "adm1", status: "accepted" });
          if (script.onSubmit) setTimeout(() => script.onSubmit({ emit, state, calls, params }), 5);
          return undefined;
        }
        case "session.resume":
          return reply({
            execution_generation: state.generation,
            // The names real Hermes uses (seen 2026-12-27). It has no execution_state.
            ...(script.resumeSaysNothing ? {} : { running: state.running, pending: state.pending || [] }),
            messages: state.messages
          });
        case "session.interrupt":
          if (state.staleLeft > 0) {
            state.staleLeft -= 1;
            state.generation += 1;
            return fail(-32000, "interrupt refused", { code: "stale_generation" });
          }
          if (params.execution_generation !== state.generation) return fail(-32000, "stale_generation");
          if (script.interruptTakesMs) setTimeout(() => (state.running = false), script.interruptTakesMs);
          else state.running = false;
          return reply({ ok: true });
        case "process.list":
          if (script.processList === "missing") return fail(-32601, "Method not found");
          if (script.processList === "unsupported") return fail(4001, "unsupported_projection");
          if (script.processList === "unsupported-other") return fail(4001, "unsupported_projection_x");
          if (script.processListFails > 0) return (script.processListFails -= 1), fail(5010, "private detail /Users/someone");
          return reply({ processes: state.processes });
        case "process.stop":
          if (script.processStop === "missing") return fail(-32601, "Method not found");
          if (script.processStop === "unsupported") return fail(4001, "unsupported_projection");
          if (script.processStop === "unsupported-other") return fail(4001, "unsupported_projection_x");
          if (script.processStop !== "fails") for (const entry of state.processes) entry.status = "exited";
          return reply({ killed: state.processes.length, delegations: 0 });
        case "session.close":
          if (script.closeError !== false) return fail(-32601, "Method not found");
          return reply({ ok: true });
        case "approval.respond":
        case "clarify.respond":
          return reply({ ok: true });
        default:
          return fail(-32601, "Method not found");
      }
    });
  });

  return {
    url,
    calls,
    state,
    emit,
    callsOf: (method) => calls.filter((call) => call.method === method),
    dropConnections: () => {
      for (const socket of sockets) socket.terminate();
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

export async function removeDir(dir) {
  await rm(dir, { recursive: true, force: true });
}
