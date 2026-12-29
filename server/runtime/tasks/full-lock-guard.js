// While a helper has FULL access to this Mac, nothing it could reach over Agent OS's own HTTP address may change anything.
//
// Why: a full helper runs commands and reads files as the person's own account. It could read a key from disk (the MCP key,
// the launch token) and call this server itself: say Yes to a question, turn a safety switch up, hand itself another task.
// So, DENY BY DEFAULT: while a full task holds the lock (it works, or it is over but Hermes has not confirmed it stopped),
// every request that is not GET, HEAD or OPTIONS is refused with 409, except the short table below. A route that is added
// later is therefore refused until someone writes it in the table.
//
// The table lists only things that make Agent OS LESS open or end work: stop, No, switching something off, and the page's
// own sign-in (so the person can open the window to press Stop). GET routes only show state and stay open (checked one by
// one: none of them starts, answers or hands out a key; /open/:nonce and /api/session are the page's own one-time sign-in).
// A WebSocket frame that types into a terminal session is dropped in sessions/ws.js for the same reason.
//
// It is a server-side rule, not a lock on the disk: a helper with full access could still edit Agent OS's files directly
// (see SECURITY.md).
import express from "express";
import { computerTaskLockBody, fullTaskHolderId, isFullTaskHolding, isFullTaskOverUnconfirmed } from "./lock.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ID = "[A-Za-z0-9_-]{1,100}";
// Express answers any letter case and an optional last slash, so the table does too.
const path = (pattern) => new RegExp(`^${pattern}/?$`, "i");

const isNo = (body) => body && typeof body === "object" && body.answer === "no";
const isOff = (field) => (body) => body && typeof body === "object" && [false, "false", 0, "0"].includes(body[field]);

// What the /mcp tools may do while it holds: look, and stop. give_task, start_run and open_agent_os are refused. One exception:
// when the task is over and only its end is not confirmed, the page may be opened, or nobody could say "It has stopped".
export const MCP_METHODS_ALLOWED = new Set(["initialize", "ping", "tools/list"]);
export const MCP_TOOLS_ALLOWED = new Set(["get_task", "stop_task", "stop_run", "list_agents", "get_safety_level", "list_runs", "get_run"]);

function mcpAllowed(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const method = body.method;
  if (typeof method !== "string") return false; // a reply from the client: nothing to do with it either
  if (method.startsWith("notifications/")) return true;
  if (MCP_METHODS_ALLOWED.has(method)) return true;
  if (method === "agent-os/open-page") return isFullTaskOverUnconfirmed();
  return method === "tools/call" && typeof body.params?.name === "string" && MCP_TOOLS_ALLOWED.has(body.params.name);
}

// THE TABLE: method, address shape, and (when the body decides) what the body must say. `body` entries are read as JSON.
export const FULL_TASK_ALLOW = [
  { what: "Stop a task", method: "POST", path: path(`/api/tasks/task_[a-z0-9_]{10,60}/stop`) },
  // The person's answer to a risky step that the full task itself asked about (a dangerous command, System Settings ...). Open only
  // for the task that holds the lock, so no other task's address gets through. Why this is safe: SECURITY.md.
  { what: "Answer a risky step of the task that holds the lock", method: "POST", path: path(`/api/tasks/(task_[a-z0-9_]{10,60})/step`), holderOnly: true },
  { what: "Say No to a task (window)", method: "POST", path: path(`/api/tasks/task_[a-z0-9_]{10,60}/answer`), body: isNo },
  { what: "Say No to a task (chat)", method: "POST", path: path(`/chat/tasks/task_[a-z0-9_]{10,60}/answer`), body: isNo },
  { what: "'It has stopped' (asks Hermes again first)", method: "POST", path: path(`/api/tasks/task_[a-z0-9_]{10,60}/ended`) },
  { what: "Stop a run", method: "POST", path: path(`/api/runs/${ID}/stop`) },
  { what: "Stop a session", method: "POST", path: path(`/api/sessions/${ID}/stop`) },
  { what: "Stop a session (module address)", method: "POST", path: path(`/api/modules/${ID}/sessions/${ID}/stop`) },
  { what: "Execution gate: off only", method: "POST", path: path(`/api/admin/execution-gate`), body: isOff("enabled") },
  { what: "Machine control: off only", method: "POST", path: path(`/api/admin/machine-control`), body: isOff("enable") },
  { what: "Allow-start: off only", method: "PUT", path: path(`/api/mcp-access/allow-start`), body: isOff("on") },
  { what: "Programs on this Mac (local connect): off only", method: "PUT", path: path(`/api/mcp-access/local-connect`), body: isOff("on") },
  { what: "Delete the MCP key", method: "DELETE", path: path(`/api/mcp-access/key`) },
  { what: "Refuse the Yes in the chat", method: "POST", path: path(`/api/chat-answer/refuse`) },
  { what: "Turn the Yes in the chat off", method: "DELETE", path: path(`/api/chat-answer`) },
  { what: "The page's own sign-in", method: "POST", path: path(`/api/session/claim`) },
  { what: "The page's own sign-in (plug-in)", method: "POST", path: path(`/api/session/claim-open`) },
  // Claude Code's own hook posts (sessions/hooks.js): a token of its own per run, and what they say is only a hint. Checked one
  // by one: no hook answers a permission or starts anything (onHook and onStatusLine only set an alert, the meter, a label).
  { what: "Claude Code's hints about a session", method: "POST", path: path(`/hooks/sessions/${ID}`) },
  { what: "Claude Code's status line copy", method: "POST", path: path(`/hooks/sessions/${ID}/status`) },
  { what: "MCP: only looking and stopping", method: "POST", path: path(`/mcp`), body: mcpAllowed, limit: "1mb" },
  { what: "MCP: end a connection", method: "DELETE", path: path(`/mcp`) }
];

// -> the table entry that lets this method and path through (before the body is read), or null.
export function entriesFor(method, pathname) {
  return FULL_TASK_ALLOW.filter((entry) => entry.method === method && entry.path.test(pathname) && holderMatches(entry, pathname));
}

// An entry marked holderOnly names a task in its address: only the task that holds the lock right now may be named. The id is
// compared exactly (the table's own pattern is case-insensitive because Express is, but task ids are lower case).
function holderMatches(entry, pathname) {
  if (!entry.holderOnly) return true;
  const named = entry.path.exec(pathname)?.[1];
  const holder = fullTaskHolderId();
  return typeof named === "string" && holder !== null && named === holder;
}

const refuse = (res) => res.status(409).json(computerTaskLockBody());

export function fullTaskLockGuard() {
  return (req, res, next) => {
    if (!isFullTaskHolding() || SAFE_METHODS.has(req.method)) return next();
    const entries = entriesFor(req.method, req.path);
    if (!entries.length) return refuse(res);
    if (!entries.some((entry) => entry.body)) return next();
    // The body decides. Read it here (the same way the route will), so the route finds it parsed.
    const parse = express.json({ limit: entries[0].limit || "64kb", strict: false, type: () => true });
    parse(req, res, (error) => {
      if (error) return refuse(res);
      if (entries.some((entry) => entry.body && entry.body(req.body))) return next();
      return refuse(res);
    });
  };
}
