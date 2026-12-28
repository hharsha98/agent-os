// The two eras of MCP on one address (server/runtime/mcp/protocol.js), as pure functions: no server, no network.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkModern,
  createClientCache,
  eraOf,
  handleRpc,
  META_CAPABILITIES,
  META_CLIENT,
  META_SERVER,
  META_VERSION,
  readableClientName,
  SUPPORTED_VERSIONS
} from "../server/runtime/mcp/protocol.js";
import { INSTRUCTIONS, TOOLS } from "../server/runtime/mcp/tool-definitions.js";

const modernMeta = (extra = {}) => ({ [META_VERSION]: "2026-07-28", [META_CAPABILITIES]: {}, [META_CLIENT]: { name: "claude-code", version: "2" }, ...extra });
const modernMessage = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params: { ...params, _meta: modernMeta(params._meta) } });
const modernHeaders = (method, extra = {}) => ({ "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...extra });

const callTool = async (name, args, ctx) => ({ content: [{ type: "text", text: `called ${name}` }], seen: { args, ctx } });
const options = { callTool, instructions: INSTRUCTIONS, tools: TOOLS, serverInfo: { name: "agent-os", version: "9.9.9" } };

test("eraOf: modern by _meta, by the header or by server/discover; everything else is legacy", () => {
  assert.equal(eraOf(modernMessage("tools/list"), {}), "modern");
  assert.equal(eraOf({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "MCP-Protocol-Version": "2026-07-28" }), "modern");
  assert.equal(eraOf({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2027-01-01" }), "modern");
  assert.equal(eraOf({ jsonrpc: "2.0", id: 1, method: "server/discover" }, {}), "modern");
  assert.equal(eraOf({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, {}), "legacy");
  assert.equal(eraOf({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" }), "legacy");
  assert.equal(eraOf({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {}), "legacy");
});

test("checkModern: each missing or wrong part has its own error", () => {
  const ok = checkModern(modernMessage("tools/list"), modernHeaders("tools/list"), { http: true });
  assert.equal(ok, null);
  // required _meta fields
  const noVersion = { jsonrpc: "2.0", id: 4, method: "server/discover", params: { _meta: { [META_CAPABILITIES]: {} } } };
  let bad = checkModern(noVersion, modernHeaders("server/discover"));
  assert.deepEqual([bad.status, bad.body.error.code, bad.body.id], [400, -32602, 4]);
  const noCaps = modernMessage("tools/list");
  delete noCaps.params._meta[META_CAPABILITIES];
  bad = checkModern(noCaps, modernHeaders("tools/list"));
  assert.deepEqual([bad.status, bad.body.error.code], [400, -32602]);
  const capsString = modernMessage("tools/list", { _meta: { [META_CAPABILITIES]: "x" } });
  assert.equal(checkModern(capsString, modernHeaders("tools/list")).body.error.code, -32602);
  // the clientInfo "should" be there, it is not required
  const noInfo = modernMessage("tools/list");
  delete noInfo.params._meta[META_CLIENT];
  assert.equal(checkModern(noInfo, modernHeaders("tools/list")), null);
  // a version that is not supported
  bad = checkModern(modernMessage("tools/list", { _meta: { [META_VERSION]: "2026-01-01" } }), modernHeaders("tools/list", { "mcp-protocol-version": "2026-01-01" }));
  assert.deepEqual([bad.status, bad.body.error.code], [400, -32022]);
  assert.deepEqual(bad.body.error.data, { supported: SUPPORTED_VERSIONS, requested: "2026-01-01" });
  // headers
  for (const headers of [{}, { "mcp-method": "tools/list" }, modernHeaders("tools/list", { "mcp-protocol-version": "2025-11-25" }), modernHeaders("tools/list", { "mcp-method": "tools/call" }), { "mcp-protocol-version": "2026-07-28" }]) {
    bad = checkModern(modernMessage("tools/list"), headers);
    assert.deepEqual([bad.status, bad.body.error.code], [400, -32020], JSON.stringify(headers));
  }
  // Mcp-Name for tools/call
  const call = modernMessage("tools/call", { name: "give_task", arguments: {} });
  assert.equal(checkModern(call, modernHeaders("tools/call")).body.error.code, -32020, "missing Mcp-Name");
  assert.equal(checkModern(call, modernHeaders("tools/call", { "mcp-name": "get_task" })).body.error.code, -32020, "wrong Mcp-Name");
  assert.equal(checkModern(call, modernHeaders("tools/call", { "mcp-name": "give_task" })), null);
  assert.equal(checkModern(call, modernHeaders("tools/call", { "Mcp-Name": "=?base64?" + Buffer.from("give_task").toString("base64") + "?=" })), null, "encoded name");
  assert.equal(checkModern(call, modernHeaders("tools/call", { "mcp-name": "=?base64?" + Buffer.from("other").toString("base64") + "?=" })).body.error.code, -32020);
  // without HTTP (a stdio program) the headers are not needed
  assert.equal(checkModern(call, {}, { http: false }), null);
});

test("handleRpc modern: discover, tools/list, tools/call, and every answer says it is complete and from agent-os", async () => {
  const discover = await handleRpc(modernMessage("server/discover"), { ...options, era: "modern" });
  assert.equal(discover.status, 200);
  const r = discover.body.result;
  assert.equal(r.resultType, "complete");
  assert.deepEqual(r.supportedVersions, ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
  assert.deepEqual(r.capabilities, { tools: {} });
  assert.equal(r.instructions, INSTRUCTIONS);
  assert.deepEqual([r.ttlMs, r.cacheScope], [3600000, "public"]);
  assert.deepEqual(r._meta[META_SERVER], { name: "agent-os", title: "Agent OS", version: "9.9.9" });

  const list = await handleRpc(modernMessage("tools/list"), { ...options, era: "modern" });
  assert.deepEqual(list.body.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.deepEqual([list.body.result.ttlMs, list.body.result.cacheScope, list.body.result.resultType], [300000, "public", "complete"]);
  const paged = await handleRpc(modernMessage("tools/list", { cursor: "abc" }), { ...options, era: "modern" });
  assert.deepEqual([paged.status, paged.body.error.code], [400, -32602]);

  const call = await handleRpc(modernMessage("tools/call", { name: "list_agents", arguments: { a: 1 } }), { ...options, era: "modern", clientInfo: { name: "fallback" } });
  assert.equal(call.status, 200);
  assert.equal(call.body.result.resultType, "complete");
  assert.deepEqual(call.body.result.seen.args, { a: 1 });
  assert.equal(call.body.result.seen.ctx.clientInfo.name, "claude-code", "the client's own _meta wins");
  assert.equal(call.body.result._meta[META_SERVER].name, "agent-os");
  const unknownTool = await handleRpc(modernMessage("tools/call", { name: "nope" }), { ...options, era: "modern" });
  assert.equal(unknownTool.body.error.code, -32602);
});

test("handleRpc modern: ping and initialize do not exist, unknown methods are 404, a notification is 202 with no body", async () => {
  for (const method of ["ping", "initialize", "resources/list", "tools/nope"]) {
    const res = await handleRpc(modernMessage(method), { ...options, era: "modern" });
    assert.deepEqual([res.status, res.body.error.code], [404, -32601], method);
  }
  const note = await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized", params: { _meta: modernMeta() } }, { ...options, era: "modern" });
  assert.deepEqual([note.status, note.body], [202, null]);
});

test("handleRpc legacy: initialize versions, ping, the session id, unknown tool and method as before", async () => {
  const init = async (protocolVersion) => handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion } }, { ...options, era: "legacy" });
  for (const [asked, expected] of [["2025-11-25", "2025-11-25"], ["2025-06-18", "2025-06-18"], ["2025-03-26", "2025-03-26"], ["2024-11-05", "2024-11-05"], ["2026-07-28", "2025-11-25"], ["1999-01-01", "2025-06-18"], [undefined, "2025-06-18"]]) {
    const res = await init(asked);
    assert.equal(res.body.result.protocolVersion, expected, String(asked));
    assert.match(res.headers["mcp-session-id"], /^[0-9a-f]{32}$/);
    assert.deepEqual(res.body.result.serverInfo, { name: "agent-os", version: "9.9.9" });
    assert.equal(res.body.result.resultType, undefined, "no modern fields in the old era");
  }
  assert.deepEqual((await handleRpc({ jsonrpc: "2.0", id: 2, method: "ping" }, { ...options, era: "legacy" })).body.result, {});
  const unknown = await handleRpc({ jsonrpc: "2.0", id: 3, method: "resources/list" }, { ...options, era: "legacy" });
  assert.deepEqual([unknown.status, unknown.body.error.code], [200, -32601]);
  const tool = await handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "anything", arguments: {} } }, { ...options, era: "legacy", clientInfo: "Codex" });
  assert.equal(tool.body.result.content[0].text, "called anything", "legacy leaves the unknown-tool answer to the tool code");
  assert.equal(tool.body.result.seen.ctx.clientInfo, "Codex");
  const list = await handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/list" }, { ...options, era: "legacy" });
  assert.equal(list.body.result.tools.length, TOOLS.length);
  assert.equal(list.body.result.ttlMs, undefined);
});

test("readableClientName: known ids get their name, the rest is cleaned", () => {
  assert.equal(readableClientName({ name: "claude-code" }), "Claude Code");
  assert.equal(readableClientName({ name: "claude-code", title: "Claude Code CLI" }), "Claude Code");
  assert.equal(readableClientName({ name: "codex-mcp-client" }), "Codex");
  assert.equal(readableClientName({ name: "codex" }), "Codex");
  assert.equal(readableClientName({ name: "cursor-vscode" }), "Cursor");
  assert.equal(readableClientName("claude-code"), "Claude Code");
  assert.equal(readableClientName({ name: "my-company/agent (v2)" }), "my-company/agent (v2)");
  assert.equal(readableClientName({ name: "x", title: "Nice Title" }), "Nice Title");
  assert.equal(readableClientName({ name: "<b>Hi</b>\u202E\n there" }), "bHi/b there");
  assert.equal(readableClientName({ name: "a".repeat(100) }).length, 60);
  for (const nothing of [null, undefined, {}, { name: "" }, { name: "<>!!" }, 7]) assert.equal(readableClientName(nothing), "An app that gave no name");
});

test("the client cache keeps 200 entries for 24 hours", () => {
  let clock = 1000;
  const cache = createClientCache({ now: () => clock });
  cache.set("a", { name: "one" });
  assert.deepEqual(cache.get("a"), { name: "one" });
  assert.equal(cache.get("zzz"), null);
  clock += 24 * 60 * 60 * 1000 + 1;
  assert.equal(cache.get("a"), null);
  for (let i = 0; i < 300; i += 1) cache.set(`s${i}`, { name: `n${i}` });
  assert.equal(cache.size(), 200);
  assert.equal(cache.get("s0"), null);
  assert.deepEqual(cache.get("s299"), { name: "n299" });
});

test("tool definitions: nine tools, the three task tools have an output shape, and the descriptions say what a model must know", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ["list_agents", "get_safety_level", "list_runs", "get_run", "start_run", "stop_run", "give_task", "get_task", "stop_task"]);
  for (const tool of TOOLS) {
    assert.equal(typeof tool.title, "string", tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const by = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
  for (const name of ["give_task", "get_task", "stop_task"]) assert.equal(by[name].outputSchema.type, "object", name);
  assert.equal(by.list_agents.outputSchema, undefined);
  assert.equal(by.give_task.title, "Hand a task to a helper");
  assert.deepEqual(by.give_task.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  assert.deepEqual(by.get_task.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  const give = by.give_task;
  assert.match(give.description, /Hermes or OpenClaw/);
  // The question on the card is how a model asks: it must not wait for a word in text first, and some jobs stay the person's.
  assert.match(give.description, /at once when you are stuck: about to tell the person to do something by hand/);
  assert.match(give.description, /call it instead of listing options or asking in text/);
  assert.match(give.description, /Leave logins, passwords, payments/);
  assert.doesNotMatch(give.description, /the person agreed/);
  assert.match(INSTRUCTIONS, /When you are stuck, .* call give_task at once/);
  // Claude Code reads these two from the start instead of only their names; every other tool stays out of the way.
  assert.deepEqual(TOOLS.filter((t) => t._meta?.["anthropic/alwaysLoad"] === true).map((t) => t.name), ["give_task", "get_task"]);
  assert.match(give.description, /starts nothing before their Yes/);
  assert.match(give.description, /get_task until/);
  assert.match(give.description, /Never tell the person the work is done before/);
  // agent may be left out only with follows (Agent OS then picks the other helper)
  assert.deepEqual(give.inputSchema.required, ["task", "access"]);
  assert.deepEqual(give.inputSchema.properties.agent.enum, ["hermes", "openclaw"]);
  assert.match(give.inputSchema.properties.agent.description, /the one the person named, otherwise hermes/);
  assert.match(give.inputSchema.properties.agent.description, /tell the person the reason, and ask before you do the job another way/);
  assert.deepEqual(give.inputSchema.properties.access.enum, ["talk", "web", "computer", "full"]);
  assert.match(give.inputSchema.properties.access.description, /clearly enough, or the person asked for less/);
  assert.match(give.inputSchema.properties.task.description, /the helper does not see this chat/);
  assert.equal(give.inputSchema.properties.apps.maxItems, 3);
  assert.equal(by.get_task.inputSchema.properties.waitSeconds.maximum, 45);
  assert.ok(!INSTRUCTIONS.includes("\n"));
});
