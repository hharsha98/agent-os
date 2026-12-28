// The runner programs ask the PERSON one question at a time ("may the helper run this command?", "may it use this app?")
// and wait for the answer that the server sends back on the runner's input pipe. Shared by the Hermes runner and the
// OpenClaw runner, so both write the same events and keep the same rules:
//   runner -> server  {type:"ask", id, kind:"command"|"app", text, app?}   and when settled   {type:"asked", id, allowed, by}
//   server -> runner  {type:"answer", id, allow:true|false}
// No answer in 4.5 minutes is No (Hermes itself waits 5 for its own question). A stop settles the open question as No.
// Anything that is not a clean answer to the open question (unknown id, a second answer, a wrong shape) is ignored.

export const ASK_TIMEOUT_MS = 270000;
// The whole command is shown (line breaks kept); a longer one is No at once. At most this many questions per task.
export const MAX_COMMAND_CHARS = 4000;
export const MAX_QUESTIONS = 10;
// After this many questions in a row that nobody answered, every further one is No at once.
export const UNANSWERED_LIMIT = 2;

// The command exactly as it is, only without characters that could hide or change what the person reads (control characters,
// except line breaks and tabs).
export function wholeCommand(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

// One line, no control characters, at most 300 characters (what the person reads on the page).
export function oneLine(text, max = 300) {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, max);
}

// `out(object)` writes an event. -> { ask({kind, text, app}) -> Promise<boolean>, answer(object) -> boolean, stop() }.
export function createQuestionDesk({ out, timeoutMs = ASK_TIMEOUT_MS, now = Date.now } = {}) {
  let counter = 0;
  let unanswered = 0; // questions in a row that ran out without an answer
  let open = null; // { id, settle(allowed, by) }
  let stopped = false;
  const waiting = []; // questions that wait for their turn: { question, resolve }

  function show({ question, resolve }) {
    const id = question.id;
    const limit = Number.isFinite(question.timeoutMs) && question.timeoutMs > 0 ? question.timeoutMs : timeoutMs;
    const event = { type: "ask", id, kind: question.kind === "app" ? "app" : "command", text: question.kind === "app" ? oneLine(question.text, 2000) : wholeCommand(question.text) };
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
        const id = `q${counter}`;
        // Refused at once, without a question: the person sees only "asked" with the reason.
        const refuse = (by) => {
          out({ type: "asked", id, allowed: false, by });
          resolve(false);
        };
        if (counter > MAX_QUESTIONS) return refuse("limit");
        if (unanswered >= UNANSWERED_LIMIT) return refuse("nobody_there");
        if (question.kind !== "app" && wholeCommand(question.text).length > MAX_COMMAND_CHARS) return refuse("too_long");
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
      out({ type: "asked", id: `q${counter}`, allowed: false, by });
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
