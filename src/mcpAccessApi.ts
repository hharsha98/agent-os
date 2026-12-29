// API helpers for the Safety page's "Connected apps (MCP)" card. The routes and their answers are written at the
// top of server/runtime/mcp/routes.js. Only createMcpAccessKey() ever receives the key; the card keeps it in
// memory for as long as it is on screen and never stores it anywhere.
import { request } from "./api";
import type { McpAccessStatus, McpKeyMade } from "./ui/connectedAppsShared";

export function getMcpAccess() {
  return request<McpAccessStatus>("/api/mcp-access");
}

// Makes a key (a new one replaces the old one at once) and answers with it.
export function createMcpAccessKey() {
  return request<McpKeyMade>("/api/mcp-access/key", { method: "POST" });
}

export function revokeMcpAccessKey() {
  return request<McpAccessStatus>("/api/mcp-access/key", { method: "DELETE" });
}

export function setMcpAllowStart(on: boolean) {
  return request<McpAccessStatus>("/api/mcp-access/allow-start", { method: "PUT", body: JSON.stringify({ on }) });
}

// Lets programs on this Mac connect (or stops them). While a computer task works, the server answers 409
// computer_task_working to turning it on.
export function setMcpLocalConnect(on: boolean) {
  return request<McpAccessStatus>("/api/mcp-access/local-connect", { method: "PUT", body: JSON.stringify({ on }) });
}
