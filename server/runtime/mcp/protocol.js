// The two ways of speaking MCP on one address, as pure functions (no express, no server imports), so the /mcp route
// and a later stdio program can share them.
//
//   Modern (MCP 2026-07-28): stateless. There is no "initialize". Every request says in params._meta which version
//     it speaks and what the client can do, and over HTTP repeats the version, the method and a tool name in headers.
//   Legacy (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05): "initialize", then ping and the rest. Answered exactly as
//     before this file existed.
//
// A request is modern when its _meta carries the version key, or the MCP-Protocol-Version header says 2026-07-28 or
// later, or the method is "server/discover". Everything else is legacy.
import crypto from "node:crypto";

export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
export const FALLBACK_LEGACY_VERSION = "2025-06-18";
export const NEWEST_LEGACY_VERSION = "2025-11-25";

export const META_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_CLIENT = "io.modelcontextprotocol/clientInfo";
export const META_SERVER = "io.modelcontextprotocol/serverInfo";

export const NO_NAME_CLIENT = "An app that gave no name";

export function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function header(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = headers[key];
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

function metaOf(message) {
  const meta = message?.params?._meta;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
}

export function eraOf(message, headers) {
  if (metaOf(message)[META_VERSION] !== undefined) return "modern";
  if (message?.method === "server/discover") return "modern";
  const asked = header(headers, "mcp-protocol-version");
  if (typeof asked === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked >= MODERN_VERSION) return "modern";
  return "legacy";
}

// "=?base64?....?=" is how a header carries a name that is not plain ASCII.
function decodeHeaderValue(value) {
  const match = /^=\?base64\?(.*)\?=$/.exec(String(value));
  if (!match) return String(value);
  try {
    return Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return null;
  }
}

function modernServerMeta(serverInfo) {
  return { [META_SERVER]: serverInfo };
}

// -> null when the request is fine, or { status, body, headers } to send as it is.
export function checkModern(message, headers, { http = true } = {}) {
  const id = message?.id ?? null;
  const bad = (status, code, text, data) => ({ status, body: rpcError(id, code, text, data), headers: {} });
  const meta = metaOf(message);
  if (meta[META_VERSION] === undefined || typeof meta[META_VERSION] !== "string") {
    return bad(400, -32602, `Missing required _meta field: ${META_VERSION}`);
  }
  const caps = meta[META_CAPABILITIES];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return bad(400, -32602, `Missing required _meta field: ${META_CAPABILITIES}`);
  }
  if (meta[META_VERSION] !== MODERN_VERSION) {
    return bad(400, -32022, "That protocol version is not supported on this request.", {
      supported: SUPPORTED_VERSIONS,
      requested: meta[META_VERSION]
    });
  }
  if (http) {
    const headerVersion = header(headers, "mcp-protocol-version");
    const headerMethod = header(headers, "mcp-method");
    if (headerVersion !== meta[META_VERSION]) return bad(400, -32020, "The MCP-Protocol-Version header must be there and match the body.");
    if (headerMethod !== message.method) return bad(400, -32020, "The Mcp-Method header must be there and match the body.");
    if (message.method === "tools/call") {
      const headerName = header(headers, "mcp-name");
      const decoded = headerName === undefined ? null : decodeHeaderValue(headerName);
      if (decoded === null || decoded !== message.params?.name) return bad(400, -32020, "The Mcp-Name header must be there and match the tool name.");
    }
  }
  return null;
}

// ---- who is asking ----------------------------------------------------------------------------

// A name for the card: known ids get their usual name, everything else is shown as given, cleaned.
export function readableClientName(info) {
  const raw = typeof info === "string" ? { name: info } : info && typeof info === "object" ? info : {};
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const key = name.toLowerCase();
  if (key === "claude-code" || key.startsWith("claude-code")) return "Claude Code";
  if (key.startsWith("codex")) return "Codex";
  if (key.startsWith("cursor")) return "Cursor";
  const shown = (title || name).replace(/[^\p{L}\p{N} ._()/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 60).trim();
  return shown || NO_NAME_CLIENT;
}

// legacy clients say who they are once, in "initialize", and later requests only carry the session id.
export function createClientCache({ max = 200, ttlMs = 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
  const entries = new Map();
  return {
    set(sessionId, info) {
      if (typeof sessionId !== "string" || !sessionId) return;
      entries.delete(sessionId);
      entries.set(sessionId, { info, at: now() });
      while (entries.size > max) entries.delete(entries.keys().next().value);
    },
    get(sessionId) {
      const entry = entries.get(sessionId);
      if (!entry) return null;
      if (now() - entry.at > ttlMs) {
        entries.delete(sessionId);
        return null;
      }
      return entry.info;
    },
    size: () => entries.size
  };
}

// ---- answering ----------------------------------------------------------------------------------

// -> { status, body, headers }. body is null for a notification. `callTool(name, args, ctx)` does the real work.
// ctx = { era, clientInfo, signal }. For a modern request clientInfo comes from _meta; for a legacy one the caller
// passes what it found out (a header, or what the session said in "initialize").
export async function handleRpc(
  message,
  { era = eraOf(message), callTool, instructions = "", tools = [], serverInfo = { name: "agent-os", version: "0" }, clientInfo = null, signal } = {}
) {
  const id = message?.id;
  if (id === undefined) return { status: 202, body: null, headers: {} };
  const method = message.method;
  const params = message.params && typeof message.params === "object" ? message.params : {};

  if (era === "modern") {
    const done = (result) => ({ status: 200, body: rpcResult(id, { resultType: "complete", ...result, _meta: { ...(result._meta || {}), ...modernServerMeta({ name: serverInfo.name, title: "Agent OS", version: serverInfo.version }) } }), headers: {} });
    if (method === "server/discover") {
      return done({ supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, instructions, ttlMs: 3600000, cacheScope: "public" });
    }
    if (method === "tools/list") {
      if (params.cursor !== undefined) return { status: 400, body: rpcError(id, -32602, "This server does not page its tool list: leave the cursor out."), headers: {} };
      return done({ tools, ttlMs: 300000, cacheScope: "public" });
    }
    if (method === "tools/call") {
      if (typeof params.name !== "string" || !tools.some((tool) => tool.name === params.name)) {
        return { status: 400, body: rpcError(id, -32602, "There is no tool with that name."), headers: {} };
      }
      const meta = metaOf(message);
      const result = await callTool(params.name, params.arguments, { era, clientInfo: meta[META_CLIENT] || clientInfo, signal });
      return done(result);
    }
    return { status: 404, body: rpcError(id, -32601, "Method not found"), headers: {} };
  }

  if (method === "initialize") {
    const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    let version = FALLBACK_LEGACY_VERSION;
    if (LEGACY_VERSIONS.includes(asked)) version = asked;
    else if (asked === MODERN_VERSION) version = NEWEST_LEGACY_VERSION;
    return {
      status: 200,
      headers: { "mcp-session-id": crypto.randomBytes(16).toString("hex") },
      body: rpcResult(id, { protocolVersion: version, capabilities: { tools: {} }, serverInfo, instructions })
    };
  }
  if (method === "ping") return { status: 200, body: rpcResult(id, {}), headers: {} };
  if (method === "tools/list") return { status: 200, body: rpcResult(id, { tools }), headers: {} };
  if (method === "tools/call") {
    return { status: 200, body: rpcResult(id, await callTool(params.name, params.arguments, { era, clientInfo, signal })), headers: {} };
  }
  return { status: 200, body: rpcError(id, -32601, "Method not found"), headers: {} };
}
