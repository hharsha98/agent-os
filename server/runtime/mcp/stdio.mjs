// The local command: a small program another app starts ("Programs on this Mac"). It speaks MCP on its standard input and
// output, one JSON message per line, and passes every tool call on to the open Agent OS app.
//
//   Claude Code:  claude mcp add --scope user agent-os -- '<node>' '<this file>'
//
// Rules this program keeps:
//   - NOTHING but JSON messages ever goes to standard output, one per line. Short plain notes go to standard error only.
//   - It needs no key from the person. It reads <data folder>/mcp-connection.json for EVERY request (the app may have been
//     restarted since), after checking that the file is a plain file of this account that nobody else can read, and that its
//     address is exactly http://127.0.0.1:<port>/mcp. The key from that file is sent to that address and to nowhere else:
//     it connects to 127.0.0.1 by number, and never follows a redirect.
//   - Starting Agent OS by itself (./self-start.mjs): ONLY when a server bundle lies next to this program, in `app/` (the
//     plug-in's build has one; the desktop app and `npm start` never do, and then none of this exists). Then a tool call that
//     finds no answering Agent OS starts one in the background and goes on. "initialize", "ping" and the list never start anything.
//     Starting a server is still no Yes: a task waits for the person's click in the Agent OS page, which this program cannot give.
//   - The list of tools, "initialize", "ping" and "server/discover" are answered here, so they work when the app is closed.
//     The list is always the same: the server's tools and open_agent_os.
//   - A tool call is sent on to the app as a modern (2026-07-28) request. When the app is closed, or does not answer, or
//     does not accept the key, the answer is a normal tool result that says so in one sentence. This program never starts
//     the app, a task or a run by itself: only the tool open_agent_os opens the app, and only a tool call from the client
//     can start a task, which then still waits for the person's Yes in the Agent OS window. This program cannot give that Yes.
//   - Several calls can run at once and answer in any order. "notifications/cancelled" ends the matching call with no answer.
//     One call is given 60 seconds.
//   - It never crashes on a closed pipe, a closed app in the middle of a request, a second "initialize" or broken input.
//   - The data folder is --home <folder>, else the AGENT_OS_HOME variable, else ~/.hermes-agent-os.
import { execFile } from "node:child_process";
import { constants as fsConstants, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { RUNTIME_VERSION } from "../store.js";
import {
  META_CAPABILITIES,
  META_CLIENT,
  META_VERSION,
  MODERN_VERSION,
  checkModern,
  eraOf,
  handleRpc,
  readableClientName,
  rpcError
} from "./protocol.js";
import { appFolderNextTo, createSelfStart, SERVER_META } from "./self-start.mjs";
import { INSTRUCTIONS, STDIO_TOOLS, localConnectName } from "./tool-definitions.js";

export const CONNECTION_FILE_NAME = "mcp-connection.json";
// The app's bundle identifier (desktop/src-tauri/tauri.conf.json: "identifier"); a test keeps the two equal.
export const APP_BUNDLE_ID = "dev.agentos.desktop";
export const BUNDLE_FILE_NAME = "agent-os-mcp.mjs";
export const CALL_LIMIT_MS = 60000;
export const OPEN_WAIT_MS = 20000;
// A client that has closed its input is given this long to receive the answers of calls still going.
export const CLOSE_GRACE_MS = 3000;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 8192;
const PROBE_MS = 3000;

// A test run is NODE_ENV=test (or a child of node:test). Only there may the app-opening command be replaced.
export function isTestRun(env) {
  return env.NODE_ENV === "test" || Boolean(env.NODE_TEST_CONTEXT);
}

// ---- where the data folder is --------------------------------------------------------------------------------

export function parseArgs(argv) {
  const out = { home: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home" && typeof argv[i + 1] === "string" && argv[i + 1]) {
      out.home = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--home=") && arg.length > 7) {
      out.home = arg.slice(7);
    }
  }
  return out;
}

export function resolveHome({ argv = [], env = process.env, homedir = os.homedir() } = {}) {
  const chosen = parseArgs(argv).home || (typeof env.AGENT_OS_HOME === "string" && env.AGENT_OS_HOME.trim()) || path.join(homedir, ".hermes-agent-os");
  if (chosen === "~") return homedir;
  if (chosen.startsWith("~/")) return path.join(homedir, chosen.slice(2));
  return path.resolve(chosen);
}

// ---- the connection file --------------------------------------------------------------------------------------

// The only address a key is ever sent to. Anything else (another host, a path, a query, a user name) is refused.
export function portOfUrl(text) {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/mcp$/.exec(typeof text === "string" ? text : "");
  if (!match) return null;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? port : null;
}

const KEY_PATTERN = /^aos_local_[A-Za-z0-9_-]{20,100}$/;

// -> { ok: true, port, key } or { ok: false, reason: "missing" | "unsafe" | "bad", detail }
export async function readConnection({ home, platform = process.platform, getuid = typeof process.getuid === "function" ? () => process.getuid() : () => null }) {
  const file = path.join(home, CONNECTION_FILE_NAME);
  let handle = null;
  try {
    let linkInfo;
    try {
      linkInfo = await fs.lstat(file);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ok: false, reason: "missing", detail: "There is no connection file." };
      return { ok: false, reason: "bad", detail: "The connection file cannot be read." };
    }
    if (!linkInfo.isFile()) return { ok: false, reason: "unsafe", detail: "The connection file is not a plain file." };
    // O_NOFOLLOW: if the path became a link since the check above, the open fails instead of following it.
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: "unsafe", detail: "The connection file is not a plain file." };
    if (platform !== "win32") {
      const uid = getuid();
      if (uid !== null && info.uid !== uid) return { ok: false, reason: "unsafe", detail: "The connection file belongs to another account." };
      if ((info.mode & 0o077) !== 0) return { ok: false, reason: "unsafe", detail: "Other accounts can read the connection file." };
    }
    if (info.size > MAX_FILE_BYTES) return { ok: false, reason: "bad", detail: "The connection file is too big." };
    let parsed;
    try {
      parsed = JSON.parse(await handle.readFile("utf8"));
    } catch {
      return { ok: false, reason: "bad", detail: "The connection file is not readable." };
    }
    const port = portOfUrl(parsed?.url);
    if (parsed?.version !== 1 || port === null || typeof parsed.key !== "string" || !KEY_PATTERN.test(parsed.key)) {
      return { ok: false, reason: "bad", detail: "The connection file does not have the expected content." };
    }
    return { ok: true, port, key: parsed.key, pid: Number.isInteger(parsed.pid) ? parsed.pid : null };
  } catch {
    return { ok: false, reason: "bad", detail: "The connection file cannot be read." };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// ---- one HTTP call to the app ----------------------------------------------------------------------------------

// -> { status, text }. Rejects with an error whose `kind` is "timeout", "aborted", "too_big" or "connect".
// Only ever to 127.0.0.1 by number; a redirect is just a status code here and is never followed.
export function postToApp({ port, key, body, extraHeaders = {}, signal, timeoutMs = CALL_LIMIT_MS }) {
  return new Promise((resolve, reject) => {
    const failWith = (kind) => Object.assign(new Error(kind), { kind });
    if (signal?.aborted) {
      reject(failWith("aborted"));
      return;
    }
    const payload = Buffer.from(body, "utf8");
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        agent: false,
        headers: {
          ...extraHeaders,
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json",
          "content-length": payload.length
        }
      },
      (response) => {
        const parts = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_REPLY_BYTES) {
            finish(reject, failWith("too_big"));
            request.destroy();
            return;
          }
          parts.push(chunk);
        });
        response.on("end", () => finish(resolve, { status: response.statusCode, text: Buffer.concat(parts).toString("utf8") }));
        response.on("error", () => finish(reject, failWith("connect")));
        response.on("aborted", () => finish(reject, failWith("connect")));
      }
    );
    const onAbort = () => {
      finish(reject, failWith("aborted"));
      request.destroy();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish(reject, failWith("timeout"));
      request.destroy();
    }, timeoutMs);
    request.on("error", () => finish(reject, failWith("connect")));
    request.end(payload);
  });
}

// ---- the sentences a model reads ----------------------------------------------------------------------------------

const NOT_OPEN = "Agent OS is not open, so nothing was started. Tell the person, and offer to open it with open_agent_os. Open it only if they agree.";

export function notOpenText(connection, platform) {
  const name = localConnectName(platform);
  if (connection?.reason === "missing") return `${NOT_OPEN} If it is open, turn on "${name}" under Safety, Connected apps.`;
  if (connection?.reason === "unsafe" || connection?.reason === "bad") {
    return `Agent OS left a connection file this program will not use (${String(connection.detail).replace(/\.$/, "")}), so nothing was started. Ask the person to turn "${name}" off and on again under Safety, Connected apps.`;
  }
  return NOT_OPEN;
}

const textResult = (text) => ({ content: [{ type: "text", text }] });
const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });

// What a caller of the older kind gets: the plain result, without the fields only the new kind knows.
function inEraOf(result, era) {
  if (era !== "legacy" || !result || typeof result !== "object") return result;
  const rest = { ...result };
  delete rest.resultType;
  delete rest._meta;
  return rest;
}

// A header value can only hold plain printable ASCII.
function headerSafe(text) {
  return String(text).replace(/[^\x20-\x7e]/g, "").trim().slice(0, 100);
}

function clientKey(id) {
  return `${typeof id}:${id}`;
}

// ---- the bridge: one message in, answers out -------------------------------------------------------------------------

// `output(object)` writes one JSON message. Nothing else in here ever writes to standard output.
export function createBridge({
  home,
  output,
  note = () => {},
  platform = process.platform,
  env = process.env,
  moduleFile = null,
  appDir = appFolderNextTo(moduleFile),
  originDir = appDir,
  startWaitMs,
  execFileImpl = execFile,
  getuid,
  callLimitMs = CALL_LIMIT_MS,
  openWaitMs = OPEN_WAIT_MS,
  closeGraceMs = CLOSE_GRACE_MS
}) {
  const inflight = new Map();
  let clientInfo = null;
  let closing = false;
  const serverInfo = { name: "agent-os", version: RUNTIME_VERSION };
  const readFile = () => readConnection({ home, platform, getuid });

  // One plain JSON-RPC call to the app, with the local key. -> the parsed answer, or null.
  async function rpc(connection, method, signal, timeoutMs = PROBE_MS) {
    try {
      const reply = await postToApp({ port: connection.port, key: connection.key, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }), signal, timeoutMs });
      if (reply.status !== 200) return null;
      return JSON.parse(reply.text);
    } catch {
      return null;
    }
  }

  // Is an Agent OS answering? -> { connection, meta } (meta: who started it, its version, whether it is busy) or null.
  async function look() {
    const connection = await readFile();
    if (!connection.ok) return null;
    const answer = await rpc(connection, "ping");
    if (!answer || answer.error) return null;
    const meta = answer.result?._meta?.[SERVER_META];
    return { connection, meta: meta && typeof meta === "object" ? meta : null };
  }

  // Only a program with a server bundle next to it can start one.
  const selfStart = appDir
    ? createSelfStart({ home, appDir, originDir, look, nodePath: process.execPath, env, platform, offText: `Agent OS lets no program connect right now, so nothing was started. The person can turn on "${localConnectName(platform)}" under Safety, Connected apps; open_agent_os opens that page. Open it only if they agree.`, testRun: isTestRun(env), startWaitMs: startWaitMs ?? (isTestRun(env) && Number(env.AGENT_OS_START_WAIT_MS) > 0 ? Number(env.AGENT_OS_START_WAIT_MS) : undefined), note })
    : null;

  const emit = (message) => {
    try {
      output(message);
    } catch {
      // A closed output is the client going away: nothing to tell it.
    }
  };

  function rememberClient(info) {
    if (info && typeof info === "object" && !Array.isArray(info) && typeof info.name === "string" && info.name.trim()) clientInfo = info;
  }

  // The caller's own claim of who it is, from its latest message or its "initialize".
  function callerHeaders(info) {
    if (!info) return {};
    const value = headerSafe(readableClientName(info));
    return value ? { "x-agent-os-client": value } : {};
  }

  // ---- one tool call, forwarded ----
  async function forward(name, args, ctx) {
    let connection = await readFile();
    if (selfStart) {
      const started = await selfStart.ensure({ signal: ctx.signal });
      if (!started.ok) return errorResult(started.text);
      connection = { ok: true, ...started.connection };
    } else if (!connection.ok) return errorResult(notOpenText(connection, platform));
    const claimed = ctx.clientInfo && typeof ctx.clientInfo === "object" ? ctx.clientInfo : clientInfo;
    const meta = { [META_VERSION]: MODERN_VERSION, [META_CAPABILITIES]: {} };
    if (claimed && typeof claimed.name === "string") meta[META_CLIENT] = claimed;
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args ?? {}, _meta: meta } };
    let reply;
    try {
      reply = await postToApp({
        port: connection.port,
        key: connection.key,
        body: JSON.stringify(message),
        signal: ctx.signal,
        timeoutMs: callLimitMs,
        extraHeaders: { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "tools/call", "mcp-name": name, ...callerHeaders(claimed) }
      });
    } catch (error) {
      if (error?.kind === "aborted") throw error;
      if (error?.kind === "timeout") {
        return errorResult(`Agent OS did not answer within ${Math.round(callLimitMs / 1000)} seconds. Look with get_task or list_runs before you try again, so nothing is started twice.`);
      }
      if (error?.kind === "too_big") return errorResult("Agent OS gave an answer that is too large for this program, so it was dropped.");
      return errorResult(NOT_OPEN);
    }
    if (reply.status === 401) return errorResult(NOT_OPEN);
    let parsed = null;
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      parsed = null;
    }
    if (reply.status === 200 && parsed && typeof parsed === "object" && parsed.result && typeof parsed.result === "object") return parsed.result;
    // The lock while a helper works on this Mac: the app refuses with a plain 409 and says why. Nothing was started.
    if (reply.status === 409 && parsed?.ok === false && parsed.error === "computer_task_working" && typeof parsed.message === "string" && parsed.message.trim()) {
      return errorResult(`${parsed.message.trim().slice(0, 300)} Nothing was started.`);
    }
    if (parsed?.error?.message) return errorResult(`Agent OS did not accept that request: ${String(parsed.error.message).slice(0, 200)}`);
    return errorResult("Agent OS gave an answer this program could not read, so nothing is known about the result.");
  }

  // Is the app up and does it take the key? A plain ping, which starts nothing.
  async function isOpen(signal) {
    const connection = await readFile();
    if (!connection.ok) return false;
    try {
      const reply = await postToApp({
        port: connection.port,
        key: connection.key,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        signal,
        timeoutMs: PROBE_MS
      });
      return reply.status === 200;
    } catch {
      return false;
    }
  }

  // ---- open_agent_os ----
  function appPathOf() {
    const match = /^(.*\.app)\/Contents\//.exec(String(moduleFile || "").split(path.sep).join("/"));
    return match ? match[1] : null;
  }

  async function openAgentOs(signal) {
    if (selfStart) {
      const started = await selfStart.ensure({ signal, openPage: true });
      if (!started.ok) return started.opening ? textResult(started.text) : errorResult(started.text);
      // The server opens its own page (with an address that is made new and used once, and never shown to anyone here).
      const answer = await rpc({ ok: true, ...started.connection }, "agent-os/open-page", signal, 10000);
      const result = answer?.result;
      if (result?.opened === true) return textResult("Agent OS is open in the browser.");
      if (result?.reason === "not_plugin") return textResult("Agent OS is already open. Nothing was opened.");
      return errorResult("Agent OS is running, but its page could not be opened from here. Ask the person to open it from their browser or the Agent OS app.");
    }
    if (await isOpen(signal)) return textResult("Agent OS is already open. Nothing was opened.");
    if (platform !== "darwin") {
      return errorResult("This program cannot open Agent OS on this computer. Ask the person to open Agent OS, then try again.");
    }
    const test = isTestRun(env);
    const command = test ? env.AGENT_OS_OPEN_COMMAND : "/usr/bin/open";
    if (!command) return errorResult("Opening apps is switched off in a test run.");
    const appPath = appPathOf();
    let args;
    if (appPath) args = ["-a", appPath];
    else if (moduleFile && path.basename(moduleFile) === BUNDLE_FILE_NAME) args = ["-b", APP_BUNDLE_ID];
    else return errorResult("This copy does not run from an installed Agent OS app, so please open Agent OS yourself.");
    const opened = await new Promise((resolve) => {
      try {
        execFileImpl(command, args, { timeout: 10000, windowsHide: true }, (error) => resolve(!error));
      } catch {
        resolve(false);
      }
    });
    if (!opened) {
      return errorResult(
        args[0] === "-b"
          ? "Agent OS is not installed on this Mac, so it cannot be opened. It has to be installed first."
          : "Agent OS could not be opened. Ask the person to open it."
      );
    }
    const waited = test && Number(env.AGENT_OS_OPEN_WAIT_MS) > 0 ? Number(env.AGENT_OS_OPEN_WAIT_MS) : openWaitMs;
    const until = Date.now() + waited;
    while (Date.now() < until && !signal?.aborted) {
      if (await isOpen(signal)) return textResult("Agent OS is open.");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return errorResult(
      `Agent OS was asked to open, but it has not answered after ${Math.round(waited / 1000)} seconds. If it is open, turn on "${localConnectName(platform)}" under Safety, Connected apps.`
    );
  }

  async function callTool(name, args, ctx) {
    if (name === "open_agent_os") return openAgentOs(ctx.signal);
    if (!STDIO_TOOLS.some((tool) => tool.name === name)) return errorResult("There is no tool with that name.");
    return forward(name, args, ctx);
  }

  // ---- messages in ----
  async function answer(message, entry) {
    const era = eraOf(message, {});
    if (era === "modern") {
      const refused = checkModern(message, {}, { http: false });
      if (refused) {
        emit(refused.body);
        return;
      }
      rememberClient(message.params?._meta?.[META_CLIENT]);
    }
    let reply;
    try {
      reply = await handleRpc(message, {
        era,
        instructions: INSTRUCTIONS,
        tools: STDIO_TOOLS,
        serverInfo,
        clientInfo,
        signal: entry.controller.signal,
        callTool: async (name, args, ctx) => {
          const result = await callTool(name, args, { ...ctx, signal: entry.controller.signal });
          return inEraOf(result, era);
        }
      });
    } catch {
      if (entry.cancelled || entry.controller.signal.aborted) return;
      emit(rpcError(message.id, -32603, "Internal error"));
      return;
    }
    if (entry.cancelled) return;
    if (reply.body !== null) emit(reply.body);
  }

  async function handleMessage(message) {
    if (Array.isArray(message)) {
      emit(rpcError(null, -32600, "Batches are not supported. Send one message at a time."));
      return;
    }
    if (!message || typeof message !== "object") {
      emit(rpcError(null, -32600, "Invalid Request"));
      return;
    }
    // A reply from the client to something this program never asked: nothing to do.
    if (message.method === undefined) return;
    if (typeof message.method !== "string" || message.jsonrpc !== "2.0") {
      if (message.id !== undefined) emit(rpcError(message.id, -32600, "Invalid Request"));
      return;
    }
    if (message.id === undefined) {
      if (message.method === "notifications/cancelled") {
        const target = inflight.get(clientKey(message.params?.requestId));
        if (target) {
          target.cancelled = true;
          target.controller.abort();
        }
      }
      return;
    }
    if (message.method === "initialize") rememberClient(message.params?.clientInfo);
    const key = clientKey(message.id);
    const entry = { controller: new AbortController(), cancelled: false };
    inflight.set(key, entry);
    try {
      await answer(message, entry);
    } finally {
      if (inflight.get(key) === entry) inflight.delete(key);
    }
  }

  return {
    // One line of input. Never throws.
    async handleLine(line) {
      const text = line.trim();
      if (!text) return;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        emit(rpcError(null, -32700, "Parse error"));
        return;
      }
      try {
        await handleMessage(message);
      } catch (error) {
        note(`Could not handle a message: ${error?.message || error}`);
      }
    },
    tooLong() {
      emit(rpcError(null, -32600, "That message is too large."));
    },
    inflightCount: () => inflight.size,
    // Starts Agent OS (or finds it running) without any tool call: for the login starter of "Always ready".
    ensureServer: (options) => (selfStart ? selfStart.ensure(options) : Promise.resolve({ ok: false, text: "No server bundle lies next to this program." })),
    // The client closed its input. Calls still going get a moment to answer; then everything ends.
    async close() {
      if (closing) return;
      closing = true;
      const deadline = Date.now() + closeGraceMs;
      while (inflight.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      for (const entry of inflight.values()) {
        entry.cancelled = true;
        entry.controller.abort();
      }
    }
  };
}

// ---- reading standard input in lines -----------------------------------------------------------------------------------

// Cuts a stream of text into lines. A line longer than `maxChars` is dropped (and reported once) instead of kept in memory.
export function createLineReader({ onLine, onTooLong, maxChars = MAX_LINE_CHARS }) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let skipping = false;
  const feed = (text) => {
    let rest = text;
    for (;;) {
      const at = rest.indexOf("\n");
      if (at === -1) {
        if (skipping) return;
        buffer += rest;
        if (buffer.length > maxChars) {
          buffer = "";
          skipping = true;
          onTooLong();
        }
        return;
      }
      const piece = rest.slice(0, at);
      rest = rest.slice(at + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      const line = buffer + piece;
      buffer = "";
      if (line.length > maxChars) onTooLong();
      else onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  };
  return {
    write: (chunk) => feed(typeof chunk === "string" ? chunk : decoder.write(chunk)),
    end() {
      feed(decoder.end());
      if (!skipping && buffer.trim()) onLine(buffer);
      buffer = "";
    }
  };
}

// ---- the login starter of "Always ready" ----

// Called by <data folder>/always-ready/start.mjs (server/runtime/always-ready.js), with the plug-in folder it found. It starts
// Agent OS through the same code as a tool call (one lock, one server, a private copy) and says nothing anywhere.
// `appDir` is the server bundle to start from; `originDir` the plug-in folder the server must watch (it may be gone).
export function startAlwaysReady({ home, appDir, originDir = appDir, env = process.env, platform = process.platform }) {
  const bridge = createBridge({ home, output: () => {}, platform, env, appDir, originDir });
  return bridge.ensureServer({ alwaysReady: true });
}

// ---- the program ------------------------------------------------------------------------------------------------------------

// Wires the bridge to real input and output. Resolves when the input has closed and the calls are done.
export function runStdio({ input, output, errput, argv, env, platform = process.platform, moduleFile }) {
  const note = (text) => {
    try {
      errput.write(`agent-os-mcp: ${text}\n`);
    } catch {
      // nobody is reading
    }
  };
  const bridge = createBridge({
    home: resolveHome({ argv, env }),
    output: (message) => output.write(`${JSON.stringify(message)}\n`),
    note,
    platform,
    env,
    moduleFile
  });
  const pending = new Set();
  const lines = createLineReader({
    // Lines are started in order but run side by side, so a long get_task never holds up the next call.
    onLine: (line) => {
      const job = bridge.handleLine(line).finally(() => pending.delete(job));
      pending.add(job);
    },
    onTooLong: () => bridge.tooLong()
  });
  return new Promise((resolve) => {
    input.on("data", (chunk) => lines.write(chunk));
    input.on("error", () => {});
    input.once("end", async () => {
      lines.end();
      await bridge.close();
      while (pending.size > 0) await Promise.all([...pending]);
      resolve(0);
    });
  });
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  // A closed output or error stream is the client going away. It must never crash this program.
  process.stdout.on("error", (error) => {
    if (error?.code === "EPIPE") process.exit(0);
  });
  process.stderr.on("error", () => {});
  process.on("uncaughtException", (error) => {
    try {
      process.stderr.write(`agent-os-mcp: ${error?.message || error}\n`);
    } catch {
      // nothing to do
    }
  });
  process.on("unhandledRejection", () => {});
  let moduleFile = null;
  try {
    moduleFile = realpathSync(fileURLToPath(import.meta.url));
  } catch {
    moduleFile = null;
  }
  const code = await runStdio({
    input: process.stdin,
    output: process.stdout,
    errput: process.stderr,
    argv: process.argv.slice(2),
    env: process.env,
    moduleFile
  });
  // Let the last lines leave before the program ends.
  const leave = () => process.exit(code);
  const backstop = setTimeout(leave, 1000);
  backstop.unref?.();
  process.stdout.write("", leave);
}
