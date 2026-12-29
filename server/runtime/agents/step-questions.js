// The runner programs ask the PERSON one question at a time ("may the helper run this command?", "may it use this app?")
// and wait for the answer that the server sends back on the runner's input pipe. Shared by the Hermes runner and the
// OpenClaw runner, so both write the same events and keep the same rules:
//   runner -> server  {type:"ask", id, kind:"command"|"app", text, app?}   and when settled   {type:"asked", id, allowed, by}
//   server -> runner  {type:"answer", id, allow:true|false}
// No answer in 4.5 minutes is No (Hermes itself waits 5 for its own question). A stop settles the open question as No.
// Anything that is not a clean answer to the open question (unknown id, a second answer, a wrong shape) is ignored.

import crypto from "node:crypto";
import { markHidden } from "./visible-marks.js";
import { QUIET_MORE_LINE, QUIET_PREFIX } from "./openclaw-ask-line.js";

export const ASK_TIMEOUT_MS = 270000;
export const MAX_APP_TEXT_CHARS = 2000;
// A random id per question (never a counter): a late answer meant for one question can never fit another, also not across helpers.
export const newQuestionId = () => `q_${crypto.randomBytes(6).toString("hex")}`;
// The whole command is shown (line breaks kept); a longer one is No at once. At most this many questions per task.
export const MAX_COMMAND_CHARS = 4000;
export const MAX_QUESTIONS = 10;
// After this many questions in a row that nobody answered, every further one is No at once.
export const UNANSWERED_LIMIT = 2;

// The command exactly as it is, only without characters that could hide or change what the person reads (control characters,
// except line breaks and tabs).
export function wholeCommand(text) {
  return markHidden(text);
}

// One line, no control characters, at most 300 characters (what the person reads on the page).
export function oneLine(text, max = 300) {
  return markHidden(String(text ?? "").replace(/[\r\n\t]+/g, " "))
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, max);
}

// An app question as one line, marks shown. Never cut: ask() refuses a longer one before it is shown.
const appText = (text) => oneLine(text, Infinity);

// "Don't ask me during a full task": a step that would have been a question is allowed at once and written down, one line each.
// At most 200 lines per task, then ONE line that says more were done. The text of the question is cut so a line is 300 characters at most.
export const MAX_QUIET_LINES = 200;
export { QUIET_MORE_LINE, QUIET_PREFIX };
export const quietLineText = (text) => `${QUIET_PREFIX}${oneLine(text, 300)}`.slice(0, 300);
// -> a counter; note(text) writes the event through out() and says true (the step is allowed).
export function createQuietLog(out) {
  let count = 0;
  return {
    note(text) {
      count += 1;
      if (count <= MAX_QUIET_LINES) out({ type: "system", text: quietLineText(text), data: { withoutAsking: true } });
      else if (count === MAX_QUIET_LINES + 1) out({ type: "system", text: QUIET_MORE_LINE, data: { withoutAskingMore: true } });
      return true;
    },
    count: () => count
  };
}

// `out(object)` writes an event. -> { ask({kind, text, app}) -> Promise<boolean>, answer(object) -> boolean, stop() }.
export function createQuestionDesk({ out, timeoutMs = ASK_TIMEOUT_MS, now = Date.now, newId = newQuestionId } = {}) {
  let counter = 0; // only counts (the limit of questions); never an id
  let unanswered = 0; // questions in a row that ran out without an answer
  let open = null; // { id, settle(allowed, by) }
  let stopped = false;
  const waiting = []; // questions that wait for their turn: { question, resolve }

  function show({ question, resolve }) {
    const id = question.id;
    const limit = Number.isFinite(question.timeoutMs) && question.timeoutMs > 0 ? question.timeoutMs : timeoutMs;
    const event = { type: "ask", id, kind: question.kind === "app" ? "app" : "command", text: question.kind === "app" ? appText(question.text) : wholeCommand(question.text) };
    if (event.kind === "app" && question.app) event.app = oneLine(question.app, 80);
    if (event.kind === "app" && question.group) event.group = question.group;
    event.expiresAt = new Date(now() + limit).toISOString();
    out(event);
    let timer = null;
    const settle = (allowed, by) => {
      if (!open || open.id !== id) return;
      open = null;
      clearTimeout(timer);
      if (by === "timeout") unanswered += 1;
      else if (by === "person") unanswered = 0;
      out({ type: "asked", id, allowed, by });
      resolve(allowed);
      const next = waiting.shift();
      if (next) show(next);
    };
    open = { id, settle };
    timer = setTimeout(() => settle(false, "timeout"), limit);
  }

  return {
    ask(question) {
      return new Promise((resolve) => {
        if (stopped) return resolve(false);
        counter += 1;
        const id = newId();
        // Refused at once, without a question: the person sees only "asked" with the reason.
        const refuse = (by) => {
          out({ type: "asked", id, allowed: false, by });
          resolve(false);
        };
        if (counter > MAX_QUESTIONS) return refuse("limit");
        if (unanswered >= UNANSWERED_LIMIT) return refuse("nobody_there");
        if (question.kind !== "app" && wholeCommand(question.text).length > MAX_COMMAND_CHARS) return refuse("too_long");
        if (question.kind === "app" && (appText(question.text).length > MAX_APP_TEXT_CHARS || oneLine(question.app ?? "", Infinity).length > 80)) return refuse("too_long");
        const entry = { question: { ...question, id }, resolve };
        if (open) waiting.push(entry);
        else show(entry);
      });
    },
    // The server's line, already parsed. True only when it settled the open question.
    answer(message) {
      if (!message || typeof message !== "object" || message.type !== "answer" || typeof message.id !== "string") return false;
      if (typeof message.allow !== "boolean") return false;
      if (!open || open.id !== message.id) return false;
      open.settle(message.allow, "person");
      return true;
    },
    isOpen: () => open !== null,
    // A question that is not shown at all: No at once, with the reason ("asked" only).
    refuse(by) {
      counter += 1;
      out({ type: "asked", id: newId(), allowed: false, by });
      return false;
    },
    // The open question ends as No for this reason ("other_step": another step started; "too_late": Hermes went on).
    settleOpen(by) {
      if (!open) return false;
      open.settle(false, by);
      return true;
    },
    // The task is ending: the open question is No ("stopped"), the waiting ones are No and never shown.
    stop() {
      stopped = true;
      for (const entry of waiting.splice(0)) entry.resolve(false);
      open?.settle(false, "stopped");
    }
  };
}
