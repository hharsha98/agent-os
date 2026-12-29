// The Safety page's switch "Don't ask me during a full task": its words and the few pure rules behind it. Kept apart from the component so a
// test can load this file straight from src/ (Node strips the types), and `import type` only. The server side is server/runtime/tasks/step-questions.js.

export const STEP_SWITCH_LABEL = "Don't ask me during a full task";
export const STEP_SWITCH_HELP =
  "Off: Agent OS asks you before dangerous commands, System Settings, terminals and other AI apps. On: after your one Yes the helper does these on its own.";
// Shown instead of the help while "Full autonomy" is on: nothing is asked then, whatever this switch says. Its own saved value is not changed.
export const STEP_INCLUDED_WORDS = "Included in full autonomy: while that is on, a full task asks you nothing. This switch keeps its own setting for when full autonomy is off.";
export const STEP_CONFIRM_TITLE = "Turn the questions off?";
export const STEP_CONFIRM_WORDS =
  "A mistake, or a trick text on a web page or in a file, could then delete files or change this Mac's settings, and nobody is asked first. Stop still works at any time.";
export const STEP_KEEP_ASKING_LABEL = "Keep asking me";
export const STEP_TURN_OFF_LABEL = "Turn the questions off";
export const STEP_LOCK_WORDS = "A full task is working, or it is not certain yet that it has stopped. This can't be changed until that is settled.";
export const STEP_FALLBACK_ERROR = "Could not change that. Please try again.";

// What GET and PUT /api/tasks/step-questions answer: { ask: boolean }. ask:false means the questions are OFF.
export interface StepQuestionsStatus {
  ask: boolean;
}

export function usableStepAnswer(value: unknown): StepQuestionsStatus | null {
  const known = value as { ask?: unknown } | null;
  return known && typeof known === "object" && !Array.isArray(known) && typeof known.ask === "boolean" ? { ask: known.ask } : null;
}

// The switch is ON (checked) exactly when the questions are off.
export function stepSwitchChecked(status: unknown): boolean {
  return usableStepAnswer(status)?.ask === false;
}

export type StepSwitchAction = { kind: "confirm" } | { kind: "save"; ask: true };

// The person flipped the switch. `checked` is what it would become. Turning the questions OFF only opens the confirmation (nothing is saved);
// turning them back ON is saved at once, no confirmation. Null: nothing to do.
export function onStepSwitch(checked: boolean, status: unknown): StepSwitchAction | null {
  const off = stepSwitchChecked(status);
  if (checked) return off ? null : { kind: "confirm" };
  return off ? { kind: "save", ask: true } : null;
}

// What the confirmation's "Turn the questions off" sends. The one place of `ask: false`.
export function confirmedBody(): { ask: false } {
  return { ask: false };
}

// An error from the server in plain words. `friendly` turns an error into the server's own sentence (setupApi.friendlyError).
export function stepErrorWords(problem: unknown, friendly: (problem: unknown) => string): string {
  const known = problem as { status?: unknown; message?: unknown } | null;
  if (known && known.status === 409 && known.message === "computer_task_working") return STEP_LOCK_WORDS;
  return friendly(problem) || STEP_FALLBACK_ERROR;
}
