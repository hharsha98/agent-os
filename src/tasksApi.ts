// API helpers for the question card of "hand a task to Agent OS" (the routes and the shape of a task are written in the
// design note docs/superpowers/specs/2026-12-27-mcp-hand-over-design.md). The three routes need the window's own session,
// which is the whole point: a connected app, holding only the MCP key, cannot reach them and so cannot say Yes for you.
// Every request has a time limit, so a server that does not answer never leaves a button spinning for ever.
import { ApiError, request } from "./api";
import { usableChatAnswer } from "./ui/chatAnswerShared";
import { withTimeout } from "./ui/homeShared";
import { usableStepAnswer } from "./ui/stepQuestionsShared";
import type { StepQuestionsStatus } from "./ui/stepQuestionsShared";
import { usableKeyYesAnswer, usableShowWorkAnswer } from "./ui/keyYesShared";
import type { KeyYesStatus, ShowWorkStatus } from "./ui/keyYesShared";
import { usableFullAutonomyAnswer } from "./ui/fullAutonomyShared";
import type { FullAutonomyStatus } from "./ui/fullAutonomyShared";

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

export type TaskAccess = "talk" | "web" | "computer" | "full";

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
  // The card said that the helper works with full autonomy (the person's switch in Safety). Missing on an older server = false.
  autonomy?: boolean;
  // Where the Yes was given: the Agent OS window, or the button in Claude Code ("chat"). Null (or missing, on an older server) before a Yes.
  answeredIn?: "chat" | "window" | "key" | null;
  // The task came with the key the person made on the Safety page (never the local key). Missing on an older server = false.
  withKey?: boolean;
  // The task is over for Agent OS, but Hermes has not confirmed that it stopped.
  unconfirmed?: boolean;
  // Because of that nothing can be opened wider, until Hermes confirms or the person says here that it has stopped.
  holdsLock?: boolean;
  // The helper that works now (after a hand-on, the second one). Missing on an older server: then it is `agent`.
  agentNow?: "hermes" | "openclaw";
  // When the first helper got stuck and the other one went on with the same task. Null (or missing) otherwise.
  handedOn?: TaskHandedOn | null;
  // After a hand-on: what the first helper had written before it got stuck (`answer` is the last helper's).
  earlierAnswer?: string | null;
  // The id of the earlier task this question follows.
  follows?: string | null;
  // What the asking app wrote about the earlier answer. Shown like the task (quoted, behind a bar), never inside a sentence.
  whatWasWrong?: string | null;
  // A full task of Hermes that stopped, and OpenClaw may take it only through a NEW question: { to, why }.
  askAgain?: { to: "openclaw"; why: string } | null;
  // The risky step a working full task waits for the person to answer. Null (or missing, on an older server) when none.
  stepQuestion?: StepQuestion | null;
  // Why the last question ended without the step being done, in one plain sentence (the server's own words).
  stepEnded?: { id: string; text: string } | null;
  // Whether this helper can use the screen in a full task (the card's words). Missing on an older server.
  hasScreen?: boolean | null;
  // True: the helper that works now does not ask about risky steps (the person's switch in Safety was off when it started). Missing = false.
  noQuestions?: boolean;
}

// A risky step the helper of a FULL task asks about. `text` is the helper's own words (the whole command, up to 4000 characters):
// it is shown quoted in a box, never put inside one of Agent OS's sentences. `group`: "terminal" or "settings" for those apps.
export interface StepQuestion {
  id: string;
  kind: "command" | "app";
  text: string;
  app: string | null;
  group?: "terminal" | "settings" | null;
  askedAt: string;
  expiresAt: string;
}

export interface TaskHandedOn {
  from: "hermes" | "openclaw";
  to: "hermes" | "openclaw";
  why: string;
  at: string;
}

// "The Yes in the chat" (server/runtime/tasks/chat-answer.js): how many chat keys are allowed, and a pairing that waits for
// the person's Allow in this window, with the 4-digit code the chat shows too.
export interface ChatAnswerStatus {
  allowed: number;
  pending: { code: string } | null;
}

export const TASK_LIMITS_MS = { list: 8000, answer: 15000, stop: 20000 };
const UNREADABLE = "Agent OS sent an answer that could not be read.";

// The list, newest first. A server that has no such route (an older one) says 404: then nothing is handed over, which
// is true, so the answer is an empty list and not an error.
export async function listTasks(): Promise<TaskView[]> {
  return (await readTasks()).tasks;
}

// The same read, with the chat's status that the server sends along (null when it sends none: an older server).
export async function readTasks(): Promise<{ tasks: TaskView[]; chatAnswer: ChatAnswerStatus | null }> {
  try {
    const body = await withTimeout(request<{ tasks: TaskView[]; chatAnswer?: unknown }>("/api/tasks"), TASK_LIMITS_MS.list);
    if (!body || !Array.isArray(body.tasks)) throw new Error(UNREADABLE);
    return { tasks: body.tasks, chatAnswer: usableChatAnswer(body.chatAnswer) };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { tasks: [], chatAnswer: null };
    throw error;
  }
}

// The chat's side of the window (behind the session): read, Allow (with the code), No, and Take it back.
export async function getChatAnswerStatus(): Promise<ChatAnswerStatus | null> {
  try {
    return usableChatAnswer(await withTimeout(request<unknown>("/api/chat-answer"), TASK_LIMITS_MS.list));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function allowChatAnswer(code: string): Promise<ChatAnswerStatus | null> {
  return usableChatAnswer(
    await withTimeout(request<unknown>("/api/chat-answer/allow", { method: "POST", body: JSON.stringify({ code }) }), TASK_LIMITS_MS.answer)
  );
}

export async function refuseChatAnswer(): Promise<ChatAnswerStatus | null> {
  return usableChatAnswer(await withTimeout(request<unknown>("/api/chat-answer/refuse", { method: "POST" }), TASK_LIMITS_MS.answer));
}

export async function revokeChatAnswer(): Promise<ChatAnswerStatus | null> {
  return usableChatAnswer(await withTimeout(request<unknown>("/api/chat-answer", { method: "DELETE" }), TASK_LIMITS_MS.answer));
}

// Sends the person's answer together with the fingerprint of the text that was on the card. If the text has changed
// since, the server answers 409 text_changed and starts nothing.
// `remember` is only sent together with a Yes ("Don't ask here again for apps with my key"); the server decides whether it counts.
export function answerTask(id: string, answer: "yes" | "no", fingerprint: string, remember = false): Promise<{ task: TaskView; remembered?: boolean }> {
  return withTimeout(
    request<{ task: TaskView; remembered?: boolean }>(`/api/tasks/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      body: JSON.stringify({ answer, fingerprint, ...(remember && answer === "yes" ? { remember: true } : {}) })
    }),
    TASK_LIMITS_MS.answer
  );
}

// The person's answer to a risky step ("Yes, this once" or "No"). Needs the window's own session, like the Yes to a task.
export function answerStep(id: string, questionId: string, allow: boolean): Promise<{ task: TaskView }> {
  return withTimeout(
    request<{ task: TaskView }>(`/api/tasks/${encodeURIComponent(id)}/step`, {
      method: "POST",
      body: JSON.stringify({ questionId, allow })
    }),
    TASK_LIMITS_MS.answer
  );
}

export function stopTask(id: string): Promise<{ task: TaskView }> {
  return withTimeout(request<{ task: TaskView }>(`/api/tasks/${encodeURIComponent(id)}/stop`, { method: "POST" }), TASK_LIMITS_MS.stop);
}

// The person looked and says that Hermes has stopped (only for a task that keeps the lock).
export function acceptTaskEnd(id: string): Promise<{ task: TaskView }> {
  return withTimeout(request<{ task: TaskView }>(`/api/tasks/${encodeURIComponent(id)}/ended`, { method: "POST" }), TASK_LIMITS_MS.answer);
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

// "Don't ask me during a full task" (Safety). null = the server does not know the switch (an older one) or sent something odd: the page then hides it.
export async function getStepQuestions(): Promise<StepQuestionsStatus | null> {
  try {
    return usableStepAnswer(await withTimeout(request<unknown>("/api/tasks/step-questions"), TASK_LIMITS_MS.list));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

// ask:false turns the questions off: only the confirmation of the Safety page sends it. A refusal throws (409 while a full task works).
export async function setStepQuestions(ask: boolean): Promise<StepQuestionsStatus> {
  const answer = usableStepAnswer(await withTimeout(request<unknown>("/api/tasks/step-questions", { method: "PUT", body: JSON.stringify({ ask }) }), TASK_LIMITS_MS.list));
  if (!answer) throw new Error(UNREADABLE);
  return answer;
}

// "Start tasks from apps with my key without asking" (Safety). null = the server does not know the switch (an older one): the page hides it.
export async function getKeyYes(): Promise<KeyYesStatus | null> {
  try {
    return usableKeyYesAnswer(await withTimeout(request<unknown>("/api/tasks/key-yes"), TASK_LIMITS_MS.list));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

// on:true is only sent by the confirmation of the Safety page. A refusal throws (409 while a full task works).
export async function setKeyYes(on: boolean): Promise<KeyYesStatus> {
  const answer = usableKeyYesAnswer(await withTimeout(request<unknown>("/api/tasks/key-yes", { method: "PUT", body: JSON.stringify({ on }) }), TASK_LIMITS_MS.list));
  if (!answer) throw new Error(UNREADABLE);
  return answer;
}

// "Full autonomy" (Safety). null = the server does not know the switch (an older one): the page hides it.
export async function getFullAutonomy(): Promise<FullAutonomyStatus | null> {
  try {
    return usableFullAutonomyAnswer(await withTimeout(request<unknown>("/api/tasks/full-autonomy"), TASK_LIMITS_MS.list));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

// on:true is only sent by the confirmation of the Safety page. A refusal throws (409 while a full task works).
export async function setFullAutonomy(on: boolean): Promise<FullAutonomyStatus> {
  const answer = usableFullAutonomyAnswer(await withTimeout(request<unknown>("/api/tasks/full-autonomy", { method: "PUT", body: JSON.stringify({ on }) }), TASK_LIMITS_MS.list));
  if (!answer) throw new Error(UNREADABLE);
  return answer;
}

// "Show the work on my screen" (Safety). null = the server does not know the switch: the page hides it.
export async function getShowWork(): Promise<ShowWorkStatus | null> {
  try {
    return usableShowWorkAnswer(await withTimeout(request<unknown>("/api/tasks/show-work"), TASK_LIMITS_MS.list));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function setShowWork(show: boolean): Promise<ShowWorkStatus> {
  const answer = usableShowWorkAnswer(await withTimeout(request<unknown>("/api/tasks/show-work", { method: "PUT", body: JSON.stringify({ show }) }), TASK_LIMITS_MS.list));
  if (!answer) throw new Error(UNREADABLE);
  return answer;
}
