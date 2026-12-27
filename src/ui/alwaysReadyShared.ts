// The Safety page's "Always ready" switch: its words and the few pure rules behind it. Kept apart from the component so a
// test can load this file straight from src/ (Node strips the types), and `import type` only.

export const ALWAYS_READY_LABEL = "Always ready";
export const ALWAYS_READY_HELP =
  "Agent OS starts with this Mac and stays on, so apps that can't start it (such as LoopBay) always reach it. Off: it starts when Claude Code, Codex or Cursor needs it.";
export const ALWAYS_READY_LOCK_WORDS = "A computer task is working, or it is not certain yet that it has stopped. You can turn this on when that is settled.";
export const ALWAYS_READY_FAILED = "Could not change that. Please try again.";

// What GET /api/always-ready answers (server/runtime/always-ready.js).
export interface AlwaysReadyStatus {
  available: boolean;
  on: boolean;
  problem: string | null;
}

// An answer the switch can be built from. Anything else counts as "not available", so odd JSON never throws.
export function usableAlwaysReady(value: unknown): value is AlwaysReadyStatus {
  const status = value as Partial<AlwaysReadyStatus> | null;
  return Boolean(status && typeof status === "object" && typeof status.available === "boolean" && typeof status.on === "boolean");
}

// The block is shown only where the server can do it (a plug-in's server on a Mac).
export function alwaysReadyShown(status: AlwaysReadyStatus | null): boolean {
  return Boolean(status && status.available);
}

// The sentence for a file that is there but that the Mac does not run; nothing when all is well.
export function alwaysReadyProblem(status: AlwaysReadyStatus | null): string | null {
  if (!status || !status.available || !status.on) return null;
  return typeof status.problem === "string" && status.problem ? status.problem : null;
}
