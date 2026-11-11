// "Connected apps (MCP)": a small Model Context Protocol server at /mcp, so another app on this computer
// (LoopBay, or any MCP client that can send one header) can look at the agents and start read-only runs.
//
// This is the second, deliberately narrow exception to the rule in server/runtime/runs/routes.js ("there is
// no route that starts a run from a request"). What keeps it narrow:
//   - local mode only (404 everywhere else), and server/index.js mounts it AFTER the Host allow-list and the
//     Origin check, so a web page from another origin never gets here;
//   - every request, whatever its method, first needs "Authorization: Bearer <key>", where the key is the one
//     the person made on the Safety page (only its hash is stored; see ../mcp-access.js). No key, or a wrong
//     one, answers 401 and nothing else. There is no WWW-Authenticate header on purpose: a client that sees
//     one may start an OAuth sign-in this server does not have;
//   - six tools only. Four read. start_run needs the person's switch ("Let connected apps start runs") AND the
//     execution gate at level 1 or higher, starts only Claude Code (locked to its reading tools, see
//     agents/claude.js), never uses an OpenRouter brain, never continues by itself, and at most 2 such runs
//     go at once. stop_run only stops runs started from a connected app;
//   - runs started here are marked origin "mcp" and are the only runs these tools can list, read or stop;
//   - no tool changes the safety level, arms machine control, opens a terminal, touches Hermes or OpenClaw,
//     installs anything, or returns a key, a token or a file outside the run records.
// The server is stateless: it keeps nothing between requests (the session id it hands out is not checked).
// It never writes a log line, and it never repeats the Authorization header back.
import crypto from "node:crypto";
import express from "express";
import { ADAPTERS } from "../agents/index.js";
import { startAgentRun } from "../agents/routes.js";
import { getExecutionGateStatus } from "../execution-gate.js";
import { isLocalMode } from "../local-session.js";
import { getMcpAccessStatus, verifyMcpKey } from "../mcp-access.js";
import { getRunManager } from "../runs/run-manager.js";
import { bearerToken } from "../sessions/hooks.js";
import { RUNTIME_VERSION } from "../store.js";

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const FALLBACK_PROTOCOL = "2025-06-18";
const INSTRUCTIONS =
  "Agent OS runs AI coding agents on this computer; through it you can see them and the runs started from a connected app, and start read-only Claude Code runs.";

const RUN_ID_PATTERN = /^[a-z0-9_-]{6,64}$/;
// Only Claude Code can be locked tightly enough to read-only (see agents/claude.js): Cursor still obeys its own and the
// project's allow-lists, and Codex's read-only sandbox can still read and print any file the person can.
const STARTABLE = ["claude"];
// One connected app may have this many runs going at once; the global cap of 4 (run manager) still applies on top.
const MAX_MCP_ACTIVE = 2;
const LEVEL_NAMES = ["Look only", "Run agents", "Machine control"];
const LIST_LIMIT = 20;
const OUTPUT_LINES = 40;
const OUTPUT_CHARS = 8000;
const MAX_PROMPT_LENGTH = 20000;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: "list_agents",
    description: "List the coding agents Agent OS knows about and whether each is installed. Only Claude Code can be started from a connected app.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY
  },
  {
    name: "get_safety_level",
    description: "Say how much Agent OS lets agents do right now (Look only, Run agents or Machine control) and whether connected apps may start runs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY
  },
  {
    name: "list_runs",
    description: "List the runs started from a connected app, newest first (at most 20).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY
  },
  {
    name: "get_run",
    description:
      "Show one run started from a connected app: its status, how long it has run and, once it is finished, the agent's answer. Set includeLog to true to also get the last 40 lines of its raw output.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "The run's id, as given by start_run or list_runs." },
        includeLog: { type: "boolean", description: "Also return the last 40 lines of the raw output. Default false." }
      },
      required: ["runId"],
      additionalProperties: false
    },
    annotations: READ_ONLY
  },
  {
    name: "start_run",
    description:
      "Start a read-only Claude Code run on a task. It can only read files (Read, Glob, Grep) and cannot edit files, run commands or use the web. Needs the person's switch in Agent OS and the safety level Run agents.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: STARTABLE, description: "Which agent to run." },
        task: { type: "string", description: "What the agent should do, 1 to 20000 characters." },
        folder: { type: "string", description: "Optional folder inside the Agent OS Workspace. Leave it out to use the default." }
      },
      required: ["agent", "task"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  },
  {
    name: "stop_run",
    description: "Stop a run started from a connected app.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string", description: "The run's id." } },
      required: ["runId"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }
];

// ---- tool results -------------------------------------------------------------------------------

// A short plain sentence, then the data as JSON, so a chat model can read both.
function toolResult(sentence, data, isError = false) {
  const text = data === undefined ? sentence : `${sentence}\n\n${JSON.stringify(data, null, 2)}`;
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function refusal(sentence, code) {
  return toolResult(sentence, code ? { error: code } : undefined, true);
}

function isMcpRun(meta) {
  return Boolean(meta) && meta.origin === "mcp";
}

function runSummary(meta) {
  return {
    id: meta.id,
    agentId: meta.agentId,
    status: meta.status,
    task: meta.task?.line || "",
    startedAt: meta.startedAt || null,
    endedAt: meta.endedAt || null
  };
}

// The last lines of what the run printed. These are the stored events, which the run manager already
// redacted as they arrived; only events that carry text count, and a long event counts as its lines.
export function lastOutputLines(events, maxLines = OUTPUT_LINES, maxChars = OUTPUT_CHARS) {
  const lines = [];
  for (const event of events || []) {
    if (typeof event?.text !== "string") continue;
    for (const line of event.text.split(/\r?\n/)) {
      if (line.trim()) lines.push(line);
    }
  }
  const text = lines.slice(-maxLines).join("\n");
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

const NO_SUCH_RUN = "No run with that id was started from a connected app.";

async function ownRun(manager, runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) return null;
  const meta = await manager.getRun(runId);
  return isMcpRun(meta) ? meta : null;
}

// ---- the six tools ------------------------------------------------------------------------------

async function listAgents() {
  const agents = await Promise.all(
    Object.values(ADAPTERS).map(async (adapter) => {
      const detected = await adapter.detect();
      const installed = detected?.installed === true;
      return {
        id: adapter.id,
        name: adapter.label,
        installed,
        version: typeof detected?.version === "string" && detected.version ? detected.version : null,
        // Installed is all this can tell without running the agent; sign-in is only found out when a run starts.
        ready: installed,
        canStartFromHere: STARTABLE.includes(adapter.id)
      };
    })
  );
  return toolResult("Agents on this computer. Only those marked canStartFromHere can be started from a connected app.", { agents });
}

async function getSafetyLevel() {
  const gate = await getExecutionGateStatus();
  const level = gate.level === 1 || gate.level === 2 ? gate.level : 0;
  const access = await getMcpAccessStatus();
  return toolResult(`Agent OS is at level ${level}: ${LEVEL_NAMES[level]}.`, {
    level,
    name: LEVEL_NAMES[level],
    startRunsAllowed: access.allowStart
  });
}

async function listRuns(manager) {
  const all = await manager.listRuns({ limit: 1000 });
  const runs = all.filter(isMcpRun).slice(0, LIST_LIMIT).map(runSummary);
  return toolResult(runs.length ? "Runs started from a connected app, newest first." : "No runs have been started from a connected app yet.", { runs });
}

function cut(text, max) {
  const clean = String(text).trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function elapsedSeconds(meta) {
  const start = Date.parse(meta.startedAt || meta.createdAt || "");
  if (Number.isNaN(start)) return 0;
  const end = meta.endedAt ? Date.parse(meta.endedAt) : Date.now();
  return Math.max(0, Math.floor(((Number.isNaN(end) ? Date.now() : end) - start) / 1000));
}

// A run's answer: what Claude Code's final "result" says, or (if it ended without one) the text it wrote along the
// way. Never the raw line, setup, usage or system events: those are the agent's plumbing, not an answer.
function answerOf(events) {
  const results = events.filter((event) => event?.type === "result" && typeof event.text === "string" && event.text.trim());
  const text = results.length
    ? results[results.length - 1].text
    : events
        .filter((event) => event?.type === "text" && typeof event.text === "string" && event.text.trim())
        .map((event) => event.text)
        .join("\n\n");
  if (!text.trim()) return null;
  return text.length > OUTPUT_CHARS ? text.slice(text.length - OUTPUT_CHARS) : text;
}

async function getRun(manager, args) {
  if (args.includeLog !== undefined && typeof args.includeLog !== "boolean") {
    return refusal("includeLog must be true or false.", "invalid_include_log");
  }
  const meta = await ownRun(manager, args.runId);
  if (!meta) return refusal(NO_SUCH_RUN);
  const events = await manager.readEvents(meta.id, 0);
  const active = meta.status === "queued" || meta.status === "running";
  const seconds = elapsedSeconds(meta);
  const answer = active ? null : answerOf(events);
  const activity = active
    ? events
        .filter((event) => (event?.type === "tool" || event?.type === "text") && typeof event.text === "string" && event.text.trim())
        .slice(-3)
        .map((event) => cut(event.text, 200))
    : [];
  const error = meta.error ? String(meta.error).slice(0, 300) : "";
  const run = {
    ...runSummary(meta),
    elapsedSeconds: seconds,
    answer,
    activity,
    ...(meta.nearLimit === true ? { nearLimit: true } : {}),
    ...(meta.limit ? { limit: meta.limit } : {}),
    ...(meta.exitCode !== null && meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
    ...(error ? { error } : {}),
    ...(args.includeLog === true ? { log: lastOutputLines(events) } : {})
  };
  let sentence;
  if (active) {
    sentence =
      `Run ${meta.id} is running (${seconds} s so far). No answer yet.` +
      (activity.length ? ` Latest: ${cut(activity[activity.length - 1].replace(/\s+/g, " "), 120)}.` : "") +
      (meta.nearLimit === true ? " Claude Code says your plan is near its limit, so this may be slow or pause." : "");
  } else if (meta.status === "succeeded") {
    sentence = answer === null ? `Run ${meta.id} finished after ${seconds} s without an answer.` : `Run ${meta.id} finished after ${seconds} s. Its answer is below.`;
  } else {
    sentence = `Run ${meta.id} ${meta.status} after ${seconds} s.${error ? ` ${error.replace(/\s+/g, " ")}` : ""}`;
  }
  return toolResult(sentence, run);
}

// What a refused start says, in words the person can act on.
function startRefusal(result) {
  if (result.error === "execution_gate_off") {
    return refusal("Agent OS is at Look only. In Agent OS, open Safety and choose level 1 (Run agents) to let runs start.", "execution_gate_off");
  }
  if (result.error === "folder_outside_sandbox") {
    return refusal("That folder is outside Agent OS's Workspace. Give a folder inside the Workspace, or leave it out.", "folder_outside_sandbox");
  }
  if (result.error === "too_many_runs") {
    return refusal("Agent OS already has 4 runs going. Wait for one to finish or stop one.", "too_many_runs");
  }
  if (typeof result.error === "string" && result.error.startsWith("prompt must be")) {
    return refusal("The task must be 1 to 20000 characters.", "invalid_task");
  }
  return refusal(result.message || result.error || "Agent OS could not start that run.", result.error || "refused");
}

async function startRun(manager, args) {
  const access = await getMcpAccessStatus();
  if (!access.allowStart) {
    return refusal('Starting runs from a connected app is off. In Agent OS, open Safety and turn on "Let connected apps start runs".', "start_not_allowed");
  }
  if (typeof args.agent !== "string" || !STARTABLE.includes(args.agent)) {
    return refusal("From a connected app, only Claude Code can be started for now: Codex and Cursor can't yet be locked to read-only as tightly.", "invalid_agent");
  }
  if (typeof args.task !== "string" || !args.task.trim() || args.task.length > MAX_PROMPT_LENGTH) {
    return refusal("The task must be 1 to 20000 characters.", "invalid_task");
  }
  if (args.folder !== undefined && typeof args.folder !== "string") {
    return refusal("The folder must be text, a folder inside the Agent OS Workspace.", "invalid_folder");
  }
  // A connected app gets its own, smaller share of the run cap, so it can never use up all four places.
  const going = (await manager.listRuns({ limit: 1000 })).filter((run) => isMcpRun(run) && (run.status === "queued" || run.status === "running"));
  if (going.length >= MAX_MCP_ACTIVE) {
    return refusal("A connected app can have 2 runs going at once. Wait for one to finish or stop one.", "too_many_runs");
  }
  // Never a brain choice from the request, never edits, never an automatic continue: there is no option for any of them.
  const result = await startAgentRun({
    adapter: ADAPTERS[args.agent],
    prompt: args.task,
    folder: args.folder,
    options: { allowEdits: false, readOnlyLock: true },
    brainChoice: undefined,
    origin: "mcp",
    autoContinue: false,
    allowPaidBrain: false
  });
  if (!result.ok) return startRefusal(result);
  return toolResult("Started. It cannot edit files. Follow it with get_run.", {
    id: result.run.id,
    agentId: result.run.agentId,
    status: result.run.status
  });
}

async function stopRun(manager, args) {
  const meta = await ownRun(manager, args.runId);
  if (!meta) return refusal(NO_SUCH_RUN);
  const stopped = await manager.stopRun(meta.id);
  return toolResult(`Run ${meta.id} is ${stopped?.status || meta.status}.`, { id: meta.id, status: stopped?.status || meta.status });
}

async function callTool(manager, name, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  try {
    switch (name) {
      case "list_agents":
        return await listAgents();
      case "get_safety_level":
        return await getSafetyLevel();
      case "list_runs":
        return await listRuns(manager);
      case "get_run":
        return await getRun(manager, args);
      case "start_run":
        return await startRun(manager, args);
      case "stop_run":
        return await stopRun(manager, args);
      default:
        return refusal("There is no tool with that name.", "unknown_tool");
    }
  } catch {
    // A refusal is a normal answer; this is a surprise. Say so without repeating anything the error carried.
    return refusal("Agent OS could not do that just now. Try again, and check the Agent OS window if it keeps happening.", "internal_error");
  }
}

// ---- JSON-RPC -----------------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleRequest(message, manager, res) {
  const { id, method } = message;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (method === "initialize") {
    const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    res.set("mcp-session-id", crypto.randomBytes(16).toString("hex"));
    res.json(
      rpcResult(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : FALLBACK_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "agent-os", version: RUNTIME_VERSION },
        instructions: INSTRUCTIONS
      })
    );
    return;
  }
  if (method === "ping") {
    res.json(rpcResult(id, {}));
    return;
  }
  if (method === "tools/list") {
    res.json(rpcResult(id, { tools: TOOLS }));
    return;
  }
  if (method === "tools/call") {
    res.json(rpcResult(id, await callTool(manager, params.name, params.arguments)));
    return;
  }
  res.json(rpcError(id, -32601, "Method not found"));
}

export function createMcpRouter({ manager } = {}) {
  const router = express.Router();
  // Read when a request arrives, so a test (or a restart of the run manager) is always followed.
  const runs = () => manager || getRunManager();

  // 1. Outside local mode this address does not exist.
  router.use((_req, res, next) => {
    if (!isLocalMode()) {
      res.status(404).json({ error: "not_available" });
      return;
    }
    res.set("Cache-Control", "no-store");
    next();
  });

  // 2. The key, before anything else and for every method. The header is only ever read here, never echoed or logged.
  router.use(async (req, res, next) => {
    try {
      const token = bearerToken(req.get("authorization"));
      if (token && (await verifyMcpKey(token))) {
        next();
        return;
      }
      res.status(401).json({ error: "unauthorized" });
    } catch (error) {
      next(error);
    }
  });

  // 3. The transport. This server never streams, so GET has nothing to offer; DELETE ends a session that was never kept.
  router.get("/", (_req, res) => {
    res.set("Allow", "POST, DELETE").status(405).end();
  });
  router.delete("/", (_req, res) => {
    res.status(200).end();
  });

  // `type: () => true`: a client that forgets the JSON content type still gets a parse error, not a silent empty body.
  router.post("/", express.json({ limit: "1mb", strict: false, type: () => true }), async (req, res, next) => {
    try {
      const message = req.body;
      if (Array.isArray(message)) {
        res.status(400).json(rpcError(null, -32600, "Batches are not supported. Send one message at a time."));
        return;
      }
      if (!message || typeof message !== "object") {
        res.status(400).json(rpcError(null, -32600, "Invalid Request"));
        return;
      }
      // No id: a notification (or a reply from the client). Nothing to answer.
      if (message.id === undefined) {
        res.status(202).end();
        return;
      }
      if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        res.status(400).json(rpcError(null, -32600, "Invalid Request"));
        return;
      }
      await handleRequest(message, runs(), res);
    } catch (error) {
      next(error);
    }
  });

  router.all("/", (_req, res) => {
    res.set("Allow", "POST, DELETE").status(405).end();
  });

  // Body-parser refusals and anything unexpected, as JSON-RPC errors that say nothing about the request itself.
  router.use((error, _req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error?.type === "entity.parse.failed") {
      res.status(400).json(rpcError(null, -32700, "Parse error"));
      return;
    }
    if (error?.type === "entity.too.large") {
      res.status(400).json(rpcError(null, -32600, "That message is too large."));
      return;
    }
    res.status(500).json(rpcError(null, -32603, "Internal error"));
  });

  return router;
}
