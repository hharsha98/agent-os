// The one line the OpenClaw runner writes on stderr for a question to the person (and its answer): `AGENT_OS_EVENT <json>`.
// A tiny file with no imports besides this, so the runner (which writes it) and the parser in openclaw-task.js (which reads it)
// agree. Only the types ask, asked and system (terminalUsed) are read; everything else in the JSON is ignored.
export const ASK_EVENT_PREFIX = "AGENT_OS_EVENT ";
export const ASKED_BY = ["person", "timeout", "stopped", "too_late", "nobody_there", "other_step", "too_long", "limit", "no_time"];

export function askEventLine(event) {
  return `${ASK_EVENT_PREFIX}${JSON.stringify(event)}`;
}

// -> an event or null.
export function askEventFromLine(line) {
  if (!String(line).startsWith(ASK_EVENT_PREFIX)) return null;
  let evt;
  try {
    evt = JSON.parse(String(line).slice(ASK_EVENT_PREFIX.length));
  } catch {
    return null;
  }
  return askEventFromObject(evt);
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
  if (evt.type === "system" && typeof evt.data?.terminalUsed === "string") {
    const data = { terminalUsed: evt.data.terminalUsed.slice(0, 80) };
    if (typeof evt.data.program === "string") data.program = evt.data.program.slice(0, 60);
    return { type: "system", text: `The helper used ${data.terminalUsed}.`, data };
  }
  return null;
}
