// The Safety page's two small switches next to "Don't ask me during a full task": "Start tasks from apps with my key without asking" and
// "Show the work on my screen". Their words and the few pure rules behind them. Kept apart from the components so a test can load this file
// straight from src/ (Node strips the types), and `import type` only. The server side is server/runtime/tasks/key-yes.js and show-work.js.

// ---- "Start tasks from apps with my key without asking" ----------------------------------------------------------

export const KEY_YES_SWITCH_LABEL = "Start tasks from apps with my key without asking";
export const KEY_YES_SWITCH_HELP =
  "Off: you say Yes on this page for each task. On: a task from an app with your key starts at once, and only the other app's own question is left. Programs on this Mac, like Claude Code, are not part of this.";
export const KEY_YES_CONFIRM_TITLE = "Start tasks without asking you?";
export const KEY_YES_CONFIRM_WORDS =
  "Every app that has the key can then start a task at once, with everything the task asks for, up to this whole Mac. Only the other app's own question is left. Making a new key turns this off.";
export const KEY_YES_TURN_ON_LABEL = "Turn it on";
export const KEY_YES_KEEP_ASKING_LABEL = "Keep asking me";
export const KEY_YES_LOCK_WORDS = "A full task is working, or it is not certain yet that it has stopped. This can't be changed until that is settled.";
export const KEY_YES_FALLBACK_ERROR = "Could not change that. Please try again.";

// What GET and PUT /api/tasks/key-yes answer: { on: boolean }.
export interface KeyYesStatus {
  on: boolean;
}

export function usableKeyYesAnswer(value: unknown): KeyYesStatus | null {
  const known = value as { on?: unknown } | null;
  return known && typeof known === "object" && !Array.isArray(known) && typeof known.on === "boolean" ? { on: known.on } : null;
}

export function keyYesChecked(status: unknown): boolean {
  return usableKeyYesAnswer(status)?.on === true;
}

export type KeyYesAction = { kind: "confirm" } | { kind: "save"; on: false };

// The person flipped the switch. `checked` is what it would become. Turning it ON only opens the confirmation (nothing is saved);
// turning it back OFF is saved at once, no confirmation. Null: nothing to do.
export function onKeyYesSwitch(checked: boolean, status: unknown): KeyYesAction | null {
  const on = keyYesChecked(status);
  if (checked) return on ? null : { kind: "confirm" };
  return on ? { kind: "save", on: false } : null;
}

// What the confirmation's "Turn it on" sends. The one place of `on: true`.
export function keyYesConfirmedBody(): { on: true } {
  return { on: true };
}

// An error from the server in plain words. `friendly` turns an error into the server's own sentence (setupApi.friendlyError).
export function keyYesErrorWords(problem: unknown, friendly: (problem: unknown) => string): string {
  const known = problem as { status?: unknown; message?: unknown } | null;
  if (known && known.status === 409 && known.message === "computer_task_working") return KEY_YES_LOCK_WORDS;
  return friendly(problem) || KEY_YES_FALLBACK_ERROR;
}

// ---- "Show the work on my screen" -------------------------------------------------------------------------------

export const SHOW_WORK_SWITCH_LABEL = "Show the work on my screen";
export const SHOW_WORK_SWITCH_HELP = "The app a helper uses comes to the front with a blue frame, and a dot shows where it clicks. A bar at the top says what it does. When the task is done, an app it opened is closed. An app you had open stays. Mac only.";

// What GET and PUT /api/tasks/show-work answer: { show, available }. `available` is false when this computer is not a Mac.
export interface ShowWorkStatus {
  show: boolean;
  available: boolean;
}

export function usableShowWorkAnswer(value: unknown): ShowWorkStatus | null {
  const known = value as { show?: unknown; available?: unknown } | null;
  if (!known || typeof known !== "object" || Array.isArray(known) || typeof known.show !== "boolean") return null;
  // An older answer without `available` is taken as available: the server that knows the switch is the one that has it.
  return { show: known.show, available: known.available === false ? false : true };
}

// Sent on the window when the tick on a card was saved, so an open Safety page reads the switch again (it would show the old value otherwise).
export const KEY_YES_CHANGED = "agent-os:key-yes-changed";

// The switch is only drawn when the server knows it and this computer can show anything.
export function showWorkVisible(status: ShowWorkStatus | null): boolean {
  return status !== null && status.available;
}
