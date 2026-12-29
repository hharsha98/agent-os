// The Safety page's switch "Full autonomy": its words and the few pure rules behind it. Kept apart from the component so a test can load this
// file straight from src/ (Node strips the types), and `import type` only. The server side is server/runtime/tasks/full-autonomy.js.
//
// What the switch does: Agent OS only STARTS Hermes or OpenClaw for a full task. Nothing is checked and nothing is asked in between: they work
// as if they were you. On for a new install; off for an older one that was updated, until the person turns it on.

export const FULL_AUTONOMY_SWITCH_LABEL = "Full autonomy";
export const FULL_AUTONOMY_SWITCH_HELP =
  "On: Hermes and OpenClaw work without being watched, with everything they have, and a full task can last up to 4 hours. Off: Agent OS watches a full task step by step, keeps the helper out of password apps and Agent OS itself, and asks you before it uses a terminal, another AI app or System Settings (unless you turned those questions off in Safety). A full task then lasts up to 30 minutes. These checks are a brake, not a wall. A new install starts with it on. If you updated from an earlier version, it stays off until you turn it on.";
export const FULL_AUTONOMY_CONFIRM_TITLE = "Turn on full autonomy?";
// The confirmation. The same words are in SECURITY.md.
export const FULL_AUTONOMY_CONFIRM_WORDS =
  "Hermes and OpenClaw then work as if they were you: every app, file, website you are signed in to, command and connection. They can send, buy, change and delete, and open places with passwords and keys. Agent OS does not check or ask in between. A bad web page or file could trick them. You can press Stop at any time.";
export const FULL_AUTONOMY_TURN_ON_LABEL = "Turn it on";
export const FULL_AUTONOMY_KEEP_OFF_LABEL = "Keep it off";
export const FULL_AUTONOMY_LOCK_WORDS = "A full task is working, or it is not certain yet that it has stopped. This can't be changed until that is settled.";
export const FULL_AUTONOMY_FALLBACK_ERROR = "Could not change that. Please try again.";

// The one line on the card of a full task (the server writes it, tasks/manager.js AUTONOMY_LINE; a test keeps the two equal). The card shows it
// under "It may use", so the window knows it by these exact words.
export const AUTONOMY_LINE =
  "Full autonomy is on: it works as if it were you, with every app, file, website you are signed in to, command and connection. It can send, buy, change and delete, and open places with passwords and keys. Agent OS does not check or ask in between. A bad web page or file could trick it. You can press Stop at any time. To restrict it, turn Full autonomy off under Safety.";

// What GET and PUT /api/tasks/full-autonomy answer: { on: boolean }.
export interface FullAutonomyStatus {
  on: boolean;
}

export function usableFullAutonomyAnswer(value: unknown): FullAutonomyStatus | null {
  const known = value as { on?: unknown } | null;
  return known && typeof known === "object" && !Array.isArray(known) && typeof known.on === "boolean" ? { on: known.on } : null;
}

export function fullAutonomyChecked(status: unknown): boolean {
  return usableFullAutonomyAnswer(status)?.on === true;
}

export type FullAutonomyAction = { kind: "confirm" } | { kind: "save"; on: false };

// The person flipped the switch. `checked` is what it would become. Turning it ON only opens the confirmation (nothing is saved);
// turning it back OFF is saved at once, no confirmation. Null: nothing to do.
export function onFullAutonomySwitch(checked: boolean, status: unknown): FullAutonomyAction | null {
  const on = fullAutonomyChecked(status);
  if (checked) return on ? null : { kind: "confirm" };
  return on ? { kind: "save", on: false } : null;
}

// What the confirmation's "Turn it on" sends. The one place of `on: true`.
export function fullAutonomyConfirmedBody(): { on: true } {
  return { on: true };
}

// An error from the server in plain words. `friendly` turns an error into the server's own sentence (setupApi.friendlyError).
export function fullAutonomyErrorWords(problem: unknown, friendly: (problem: unknown) => string): string {
  const known = problem as { status?: unknown; message?: unknown } | null;
  if (known && known.status === 409 && known.message === "computer_task_working") return FULL_AUTONOMY_LOCK_WORDS;
  return friendly(problem) || FULL_AUTONOMY_FALLBACK_ERROR;
}
