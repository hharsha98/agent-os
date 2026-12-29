// The one line the OpenClaw runner writes on stderr for Agent OS (a question, its answer, a note, what it found still running):
// `AGENT_OS_EVENT <word> <json>`. <word> is 32 random hex characters made per run by buildTaskRun and given to the runner ONLY in the job line
// on its stdin. OpenClaw never sees it, so nothing OpenClaw prints can pass as one of these lines. A tiny file with no imports besides the
// leftover sentences, so the runner (which writes it) and the parser in openclaw-task.js (which reads it) agree.
import { LEFTOVER_ENDED_LINE, LEFTOVER_STUCK_LINE, LEFTOVER_UNCHECKED_LINE } from "./openclaw-leftover-lines.js";

export const ASK_EVENT_NAME = "AGENT_OS_EVENT";
export const ASK_EVENT_PREFIX = `${ASK_EVENT_NAME} `;
export const ASKED_BY = ["person", "timeout", "stopped", "too_late", "nobody_there", "other_step", "too_long", "limit", "no_time", "no_look"];
// "Don't ask me during a full task": one line per step that was allowed without a question (see agents/step-questions.js), and the one line
// that says more were done. The fixed words are checked here, so no other text can pass as one of these lines.
export const QUIET_PREFIX = "Did this without asking (your setting): ";
export const QUIET_MORE_LINE = "More steps like this are not listed.";
// The only words a screen step may be called ("Show the work"). Never text from the model, so nothing typed can show up on the strip.
export const STEP_WORDS = ["Clicking", "Typing", "Pressing keys", "Scrolling", "Dragging", "Filling in a field", "Using a menu", "Looking at the window", "Working in the window"];
export const isEventWord = (word) => typeof word === "string" && /^[0-9a-f]{32}$/.test(word);

export function askEventLine(event, word) {
  if (!isEventWord(word)) throw new Error("An event line needs the run's word.");
  return `${ASK_EVENT_PREFIX}${word} ${JSON.stringify(event)}`;
}

// How a line of the runner's stderr reads, for a run with this word:
//   { kind: "event", event }  our own line, read (only these are ever events)
//   { kind: "dropped" }       the word is in the line but it can't be read (bad JSON, unknown type, glued to other text, cut off):
//                             never stored, and counts as "could not check"
//   { kind: "plain", text }   everything else, OpenClaw's own text. A line that starts with AGENT_OS_EVENT without the word is plain text
//                             without that prefix.
export function readEventLine(line, word) {
  const text = String(line ?? "");
  if (isEventWord(word) && text.includes(word)) {
    const head = `${ASK_EVENT_PREFIX}${word} `;
    if (text.startsWith(head)) {
      let evt = null;
      try {
        evt = JSON.parse(text.slice(head.length));
      } catch {
        evt = null;
      }
      const event = askEventFromObject(evt);
      if (event) return { kind: "event", event };
    }
    return { kind: "dropped" };
  }
  if (text.startsWith(ASK_EVENT_NAME)) return { kind: "plain", text: text.slice(ASK_EVENT_NAME.length).replace(/^ /, "") };
  return { kind: "plain", text };
}

// -> an event or null.
export function askEventFromLine(line, word) {
  const read = readEventLine(line, word);
  return read.kind === "event" ? read.event : null;
}

// The same check for an event that is already an object (Hermes's runner writes it on stdout as JSON).
export function askEventFromObject(evt) {
  if (!evt || typeof evt !== "object") return null;
  const id = typeof evt.id === "string" && /^[\w.-]{1,40}$/.test(evt.id) ? evt.id : null;
  if (evt.type === "ask") {
    const kind = evt.kind === "command" || evt.kind === "app" ? evt.kind : null;
    if (!id || !kind || typeof evt.text !== "string") return null;
    const out = { type: "ask", id, kind, text: evt.text.slice(0, 4000) };
    if (kind === "app" && typeof evt.app === "string" && evt.app) out.app = evt.app.slice(0, 80);
    if (typeof evt.group === "string" && ["terminal", "settings", "other"].includes(evt.group)) out.group = evt.group;
    if (typeof evt.expiresAt === "string") out.expiresAt = evt.expiresAt.slice(0, 40);
    return out;
  }
  if (evt.type === "asked") {
    if (!id || typeof evt.allowed !== "boolean" || !ASKED_BY.includes(evt.by)) return null;
    return { type: "asked", id, allowed: evt.allowed, by: evt.by };
  }
  if (evt.type === "system" && evt.data && typeof evt.data === "object") return systemEvent(evt.data, evt.text);
  // "Show the work": which app a step goes to, and which app was brought to the front. Field by field, like everything else here.
  if (evt.type === "working_in") {
    const app = String(evt.app ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
    const out = { type: "working_in" };
    if (app) out.app = app;
    if (STEP_WORDS.includes(evt.step)) out.step = evt.step;
    return app || out.step ? out : null;
  }
  if (evt.type === "showing") return Number.isInteger(evt.pid) && evt.pid > 1 && evt.pid < 2147483647 ? { type: "showing", pid: evt.pid } : null;
  if (evt.type === "raised") {
    const bundle = typeof evt.bundle === "string" && evt.bundle.length <= 300 && /^\/[^\u0000-\u001f]*\.app$/.test(evt.bundle) ? evt.bundle : "";
    return bundle ? { type: "raised", bundle } : null;
  }
  return null;
}

// What the runner found still running, or ended, or could not check; and a terminal the helper used. Field by field, nothing else passes.
function systemEvent(data, text) {
  const cut = (value, max) => String(value).replace(/\s+/g, " ").trim().slice(0, max);
  if (data.withoutAsking === true) {
    return typeof text === "string" && text.startsWith(QUIET_PREFIX) && text.length > QUIET_PREFIX.length
      ? { type: "system", text: cut(text, 300), data: { withoutAsking: true } }
      : null;
  }
  if (data.withoutAskingMore === true) return text === QUIET_MORE_LINE ? { type: "system", text: QUIET_MORE_LINE, data: { withoutAskingMore: true } } : null;
  if (typeof data.terminalUsed === "string") {
    const out = { terminalUsed: data.terminalUsed.slice(0, 80) };
    if (typeof data.program === "string") out.program = data.program.slice(0, 60);
    return { type: "system", text: `The helper used ${out.terminalUsed}.`, data: out };
  }
  if (data.leftoverUnchecked === true) return { type: "system", text: LEFTOVER_UNCHECKED_LINE, data: { leftoverUnchecked: true } };
  if (typeof data.leftover === "string" && data.leftover.trim()) {
    const command = cut(data.leftover, 60);
    const exact = Number.isInteger(data.pid) && data.pid > 1 && typeof data.start === "string" && data.start.length > 0 && data.start.length <= 40;
    return {
      type: "system",
      text: `${LEFTOVER_STUCK_LINE}${command}`,
      data: { leftover: command, ...(exact ? { pid: data.pid, start: data.start } : {}), ...(exact && data.wrapper === true ? { wrapper: true } : {}) }
    };
  }
  if (typeof data.endedProgram === "string" && data.endedProgram.trim()) {
    const command = cut(data.endedProgram, 60);
    return { type: "system", text: `${LEFTOVER_ENDED_LINE}${command}`, data: { endedProgram: command } };
  }
  if (Number.isInteger(data.moreCouldNotEnd) && data.moreCouldNotEnd > 0 && data.moreCouldNotEnd < 1000000) {
    return { type: "system", text: `${data.moreCouldNotEnd} more programs could not be ended.`, data: { moreCouldNotEnd: data.moreCouldNotEnd } };
  }
  return null;
}
