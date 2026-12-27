// API helpers for the question card of "hand a task to Agent OS" (the routes and the shape of a task are written in the
// design note docs/superpowers/specs/2026-12-27-mcp-hand-over-design.md). The three routes need the window's own session,
// which is the whole point: a connected app, holding only the MCP key, cannot reach them and so cannot say Yes for you.
// Every request has a time limit, so a server that does not answer never leaves a button spinning for ever.
import { ApiError, request } from "./api";
import { withTimeout } from "./ui/homeShared";

export type TaskState =
  | "waiting_for_yes"
  | "declined"
  | "expired"
  | "cancelled"
  | "installing"
  | "working"
  | "done"
  | "failed"
  | "stopped"
  | "timed_out"
  | "interrupted";

export type TaskAccess = "talk" | "web" | "computer";

// Why Yes is not possible right now (waiting tasks only).
export interface TaskBlock {
  code: string;
  message: string;
}

// Set while the Yes also installs Hermes first. `lines` are the exact sentences the card shows (they are also in
// `warnings`, so the Yes covers them): the source, what the install does, size and time, and what is left to the person.
export interface TaskInstall {
  changes: string[];
  sourceUrl: string;
  approx: { mb: number | null; minutes: number[] | null };
  lines: string[];
}

export interface TaskView {
  id: string;
  state: TaskState;
  agent: "hermes" | "openclaw";
  agentLabel: string;
  task: string;
  access: TaskAccess;
  apps: string[];
  reason: string;
  askedBy: string;
  createdAt: string;
  expiresAt: string;
  startedAt: string | null;
  installStartedAt?: string | null;
  install?: TaskInstall | null;
  endedAt: string | null;
  elapsedSeconds: number;
  fingerprint: string;
  activity: string[];
  runId: string | null;
  answer: string | null;
  toolsUsed: { name: string; count: number }[];
  note: string;
  blockedBy: TaskBlock | null;
  // Plain sentences from the server: where the data goes, and for a browser that signed-in websites can be used.
  warnings?: string[];
  // The first task a server started by the plug-in is asked for: Yes also turns on level 1 (the card says so).
  firstTime?: boolean;
}

export const TASK_LIMITS_MS = { list: 8000, answer: 15000, stop: 20000 };
const UNREADABLE = "Agent OS sent an answer that could not be read.";

// The list, newest first. A server that has no such route (an older one) says 404: then nothing is handed over, which
// is true, so the answer is an empty list and not an error.
export async function listTasks(): Promise<TaskView[]> {
  try {
    const body = await withTimeout(request<{ tasks: TaskView[] }>("/api/tasks"), TASK_LIMITS_MS.list);
    if (!body || !Array.isArray(body.tasks)) throw new Error(UNREADABLE);
    return body.tasks;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return [];
    throw error;
  }
}

// Sends the person's answer together with the fingerprint of the text that was on the card. If the text has changed
// since, the server answers 409 text_changed and starts nothing.
export function answerTask(id: string, answer: "yes" | "no", fingerprint: string): Promise<{ task: TaskView }> {
  return withTimeout(
    request<{ task: TaskView }>(`/api/tasks/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      body: JSON.stringify({ answer, fingerprint })
    }),
    TASK_LIMITS_MS.answer
  );
}

export function stopTask(id: string): Promise<{ task: TaskView }> {
  return withTimeout(request<{ task: TaskView }>(`/api/tasks/${encodeURIComponent(id)}/stop`, { method: "POST" }), TASK_LIMITS_MS.stop);
}

// Words for a refused or failed request: the server's own sentence when it sent one, otherwise a plain fallback.
export function taskProblem(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return "That task is no longer there.";
    return error.detail || "Agent OS couldn't do that. Try again.";
  }
  if (error instanceof Error && error.message === "Agent OS did not answer in time.") return error.message;
  if (error instanceof Error && error.message === UNREADABLE) return UNREADABLE;
  return "Couldn't reach Agent OS.";
}
