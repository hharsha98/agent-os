// The pure rules and words of "Let the button in Claude Code count as your Yes?" (design note
// docs/superpowers/specs/2026-12-27-yes-in-the-chat-design.md). No React and no browser: the card and the Safety block only
// draw what is said here, and test/chat-answer-ui.test.js loads this file straight from src/ (only `import type`).
import type { ChatAnswerStatus, TaskView } from "../tasksApi";

export const CHAT_CARD_HEADING = "Let the button in Claude Code count as your Yes?";
export const CHAT_CARD_TEXT =
  "From then on, one click on Hand over in the chat starts a task, also one that uses your mouse and keyboard. You see the exact task before you click, and Stop stays here.";
// The code is drawn in bold by the card: the text before and after it, so no HTML is ever built from a string.
export const CHAT_CODE_BEFORE = "Allow this only if you have just pressed Hand over and the chat shows the code ";
export const CHAT_CODE_AFTER = ".";
export const CHAT_ALLOW_LABEL = "Allow";
export const CHAT_REFUSE_LABEL = "No";
export const CHAT_REGION_LABEL = "Claude Code asks to let its button count as your Yes";
export const CHAT_GUARD_HINT = "Allow works in a moment, so that a stray click can't turn this on.";
export const CHAT_GUARD_LABEL = "Read first…";

export const CHAT_SAFETY_HEADING = "The button in Claude Code may say Yes for you";
export const CHAT_SAFETY_OFF = "Not allowed";
export const CHAT_SAFETY_ON = "Allowed";
export const CHAT_SAFETY_TAKE_BACK = "Take it back";
export const CHAT_SAFETY_HELP =
  "When this is allowed, one click on Hand over in Claude Code starts the task. Every task started that way is shown here with Stop.";

export const CHAT_ANSWERED_IN_TEXT = "You said Yes in Claude Code";
// A task that came with the person's key and started without a question, because the person allowed that in Safety.
export const KEY_ANSWERED_IN_TEXT = "Started without a question: you allowed this for apps with your key.";

// What GET /api/tasks and GET /api/chat-answer answer. Anything else (an older server sends none) counts as "nothing to show".
export function usableChatAnswer(value: unknown): ChatAnswerStatus | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { allowed?: unknown; pending?: unknown };
  if (typeof v.allowed !== "number" || !Number.isFinite(v.allowed) || v.allowed < 0) return null;
  let pending: ChatAnswerStatus["pending"] = null;
  if (v.pending !== null && v.pending !== undefined) {
    const code = (v.pending as { code?: unknown }).code;
    if (typeof code !== "string" || !/^\d{4}$/.test(code)) return null;
    pending = { code };
  }
  return { allowed: Math.floor(v.allowed), pending };
}

// The card shows only while a pairing waits. A new code starts the 700 ms again.
export function chatCardKey(status: ChatAnswerStatus | null): string {
  return status?.pending ? `chat:${status.pending.code}` : "";
}

export function showsChatCard(status: ChatAnswerStatus | null): boolean {
  return Boolean(status?.pending);
}

export interface AllowState {
  disabled: boolean;
  why: "" | "guard" | "busy";
}

// Allow is off while the guard time is left (the caller says how much, from guardLeftMs in handedTasksShared.ts) and while
// an answer is on its way.
export function allowState(guardLeft: number, busy: boolean): AllowState {
  if (busy) return { disabled: true, why: "busy" };
  if (guardLeft > 0) return { disabled: true, why: "guard" };
  return { disabled: false, why: "" };
}

export function allowLabel(state: AllowState): string {
  return state.why === "guard" ? CHAT_GUARD_LABEL : CHAT_ALLOW_LABEL;
}

export function safetyStateText(status: ChatAnswerStatus): string {
  return status.allowed > 0 ? CHAT_SAFETY_ON : CHAT_SAFETY_OFF;
}

export function canTakeBack(status: ChatAnswerStatus | null): boolean {
  return Boolean(status) && status!.allowed > 0;
}

// The row of a working task, and the result, say where the Yes came from.
export function answeredInText(task: Pick<TaskView, "answeredIn">): string {
  if (task.answeredIn === "chat") return CHAT_ANSWERED_IN_TEXT;
  return task.answeredIn === "key" ? KEY_ANSWERED_IN_TEXT : "";
}

// Words for a refused request.
export const CHAT_PROBLEMS: Record<string, string> = {
  not_waiting: "That code is no longer waiting. Press Hand over in Claude Code again."
};
