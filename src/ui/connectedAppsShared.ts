// The Safety page's "Connected apps (MCP)" card: its words and the few pure rules behind it (what the header value
// looks like, when the switch may be pressed, how the key's age reads). Kept apart from the component so a test
// can load this file straight from src/ (decision P14: Node strips the types), and `import type` only.

export const MCP_HEADING = "Connected apps (MCP)";
export const MCP_INTRO =
  "Another app can read your agents and the runs it started, start read-only Claude Code runs, and ask you to hand a task to Hermes or OpenClaw. It can never change your safety level, and every handed task waits for your Yes in this window. There are two ways to connect an app.";
export const MCP_KEY_ONCE = "Paste this as the header value in the other app. It is shown only once.";
export const MCP_REVOKE_TITLE = "Revoke the key?";
export const MCP_REVOKE_WORDS = "Revoke the key? The other app stops working until you create a new one.";
export const MCP_SWITCH_LABEL = "Let connected apps start runs and ask for tasks";
export const MCP_SWITCH_HELP =
  "Off: other apps can only look. On: they can start read-only Claude Code runs, and ask you to hand a task to Hermes or OpenClaw. Every handed task waits for your Yes, unless you turned that off for apps with your key.";
export const MCP_LOCAL_HEADING = "Programs on this Mac";
export const MCP_LOCAL_TAG = "Recommended";
export const MCP_LOCAL_INTRO =
  "For Claude Code, Codex, Cursor and other programs that run on this Mac. No key is needed. The program starts by itself and talks to Agent OS on this Mac only.";
export const MCP_LOCAL_SWITCH_LABEL = "Let programs on this Mac connect";
export const MCP_LOCAL_SWITCH_HELP = "Off: nothing on this Mac can connect this way. Turn it on, then copy one line below into your program.";
export const MCP_LOCAL_UNAVAILABLE = "This way is not available. Update Agent OS, then reload this page.";
export const MCP_LOCAL_FILE_PROBLEM = "Agent OS could not write the small file that lets programs find it.";
export const MCP_KEY_HEADING = "Another app with a key";
export const MCP_KEY_INTRO = "For an app that connects over the web address below and cannot run a program on this Mac. It needs a key.";
export const MCP_KEY_CHANGES = "The address changes every time Agent OS starts, so a saved copy stops working after a restart.";
export const MCP_KEY_HIDDEN = "Put your key where it says YOUR_KEY. Agent OS can't show it again: if you no longer have it, press Replace key.";
export const MCP_KEY_NEEDED = "Create a key first. Until then the key places below say YOUR_KEY.";
export const MCP_LOCK_WORDS =
  "A computer task is working, or it is not certain yet that it has stopped. This cannot be widened until that is settled. Everything that only looks still works.";
export const MCP_TOOLS_HEADING = "What connected apps can do";
export const MCP_COPY_DONE = "Copied";

// The tools a connected app is offered (server/runtime/mcp/tool-definitions.js, plus open_agent_os in the program
// for programs on this Mac). Only give_task needs a Yes from the person, in this window.
export const MCP_TOOL_ROWS: ReadonlyArray<{ name: string; does: string; needsYes: boolean; onlyLocal?: boolean }> = [
  { name: "list_agents", does: "Lists the agents on this computer and whether each one is ready.", needsYes: false },
  { name: "get_safety_level", does: "Says how much Agent OS lets agents do right now.", needsYes: false },
  { name: "list_runs", does: "Lists the runs a connected app started, newest first.", needsYes: false },
  { name: "get_run", does: "Shows one run and how it is going.", needsYes: false },
  { name: "start_run", does: "Starts a read-only Claude Code run. Needs the start switch above.", needsYes: false },
  { name: "stop_run", does: "Stops a run a connected app started.", needsYes: false },
  { name: "give_task", does: "Asks you to hand a task to Hermes or OpenClaw. Nothing starts until you press Yes.", needsYes: true },
  { name: "get_task", does: "Shows whether you said Yes, and how the task is going.", needsYes: false },
  { name: "stop_task", does: "Withdraws a question you have not answered, or stops a helper that is working.", needsYes: false },
  { name: "open_agent_os", does: "Opens this Agent OS window. Only for programs on this Mac.", needsYes: false, onlyLocal: true }
];

// What GET /api/mcp-access answers (server/runtime/mcp/routes.js). Never the key itself.
export interface McpAccessStatus {
  keySet: boolean;
  keyCreatedAt: string | null;
  allowStart: boolean;
  // Present (true) only after a start that did not follow a normal end: Agent OS switched the start switch off by itself.
  notCleanStop?: boolean;
  url: string;
  headerName: string;
  // Newer servers only. An older server leaves them out, and the page then shows block 1 as not available.
  localConnect?: boolean;
  connectionFile?: { ok: boolean; problem: string | null };
  door?: { state: "listening" | "off" | "port_taken"; port: number | null; url: string | null };
  command?: { program: string; args: string[] };
}

// What POST /api/mcp-access/key answers: the only time the key is ever sent.
export interface McpKeyMade extends Omit<McpAccessStatus, "url" | "headerName"> {
  key: string;
  headerValue: string;
}

// An answer the card can be built from. Anything else counts as a failed read, so odd JSON never throws while it renders.
export function usableStatus(value: unknown): value is McpAccessStatus {
  const status = value as Partial<McpAccessStatus> | null;
  return Boolean(
    status &&
      typeof status === "object" &&
      typeof status.keySet === "boolean" &&
      typeof status.allowStart === "boolean" &&
      typeof status.url === "string" &&
      typeof status.headerName === "string"
  );
}

// Said under the start switch when Agent OS switched it off by itself (the server's own sentence, tasks/clean-stop.js).
export const NOT_CLEAN_STOP_TEXT = "Agent OS did not close normally last time, so it switched this off to be safe. Turn it on again if you want it.";

// The text the other app wants in its header-value box: the word Bearer, one space, the key.
export function headerValueFor(key: string): string {
  return `Bearer ${key}`;
}

// "Key created <when>" in the person's own date format; an unreadable date still gives a true sentence.
export function keyCreatedWords(iso: string | null, locale?: string): string {
  const when = iso ? new Date(iso) : null;
  if (!when || Number.isNaN(when.getTime())) return "Key created earlier";
  return `Key created ${when.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}`;
}

// The start switch needs a key to belong to, and waits while a change is on its way.
// It can also be turned on when programs on this Mac may connect (no key is needed for that way).
export function switchDisabled(status: McpAccessStatus | null, busy: boolean): boolean {
  return !status || (!status.keySet && status.localConnect !== true) || busy;
}

// The switch as shown: with no key it is off whatever an old answer said.
export function switchChecked(status: McpAccessStatus | null): boolean {
  return Boolean(status && (status.keySet || status.localConnect === true) && status.allowStart);
}

// ---- Block 1: programs on this Mac (the program Agent OS ships, started by the other program itself) ----

export interface McpCommand {
  program: string;
  args: string[];
}

// The command, when the server sent a usable one. An older server sends none: block 1 is then "not available".
export function usableCommand(status: McpAccessStatus | null): McpCommand | null {
  const command = status?.command;
  if (!command || typeof command.program !== "string" || !command.program) return null;
  if (!Array.isArray(command.args) || command.args.some((arg) => typeof arg !== "string")) return null;
  return { program: command.program, args: command.args };
}

export function localAvailable(status: McpAccessStatus | null): boolean {
  return Boolean(status && typeof status.localConnect === "boolean" && usableCommand(status));
}

// One word for zsh and bash: in single quotes nothing is special, and a single quote inside becomes '\''.
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, "'\\''")}'`;
}

// The program and every argument it needs (a --home and a folder too), each one quoted.
function quotedCommand(command: McpCommand): string {
  return [command.program, ...command.args].map(shellQuote).join(" ");
}

export function claudeLocalCommand(command: McpCommand): string {
  return `claude mcp add --scope user agent-os -- ${quotedCommand(command)}`;
}

export function codexLocalCommand(command: McpCommand): string {
  return `codex mcp add agent-os -- ${quotedCommand(command)}`;
}

// The settings block for Cursor, and for any other program that wants a "command" and "args".
export function localJson(command: McpCommand): string {
  return JSON.stringify({ mcpServers: { "agent-os": { command: command.program, args: command.args } } }, null, 2);
}

// ---- Block 2: another app with a key (the web address) ----

// What to show as the address. While the small local listener is up it is the fixed one; otherwise today's address,
// which changes at every start. A taken port is said in plain words.
export function httpAddress(status: McpAccessStatus): { url: string; note: string } {
  const door = status.door;
  if (door && door.state === "listening" && typeof door.url === "string" && door.url) {
    return { url: door.url, note: "This address stays the same every time Agent OS starts." };
  }
  if (door && door.state === "port_taken") {
    return {
      url: status.url,
      note: `Port ${door.port ?? "47329"} is used by another program, so the fixed address is not available. ${MCP_KEY_CHANGES}`
    };
  }
  // Closed only because there is no key yet: the address it will have is already known.
  if (door && door.state === "off" && !status.keySet && door.port) {
    return { url: `http://127.0.0.1:${door.port}/mcp`, note: "This address starts to work when you create a key, and it stays the same." };
  }
  return { url: status.url, note: MCP_KEY_CHANGES };
}

// The sentence under a line that needs the key: nothing while the real key is in it.
export function keyNote(status: McpAccessStatus | null, freshHeaderValue: string | null): string | undefined {
  if (freshHeaderValue) return undefined;
  return status?.keySet ? MCP_KEY_HIDDEN : MCP_KEY_NEEDED;
}

// The key as it is written in a command: the real one only while it is fresh on screen, else the words YOUR_KEY.
export function keyPlaceholder(freshHeaderValue: string | null): string {
  if (!freshHeaderValue) return "YOUR_KEY";
  return freshHeaderValue.replace(/^Bearer /, "") || "YOUR_KEY";
}

export function claudeHttpCommand(url: string, key: string): string {
  return `claude mcp add --transport http --scope user agent-os ${shellQuote(url)} --header ${shellQuote(`Authorization: Bearer ${key}`)}`;
}

export function codexHttpCommand(url: string): string {
  return `codex mcp add agent-os --url ${shellQuote(url)} --bearer-token-env-var AGENT_OS_KEY`;
}

export const CODEX_HTTP_NOTE = "AGENT_OS_KEY must hold the key. Set it in the place where Codex starts, before you run Codex.";

export function cursorHttpJson(url: string, key: string): string {
  return JSON.stringify({ mcpServers: { "agent-os": { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
}

// ---- The lock while a computer task works ----

// The server refuses to widen access then: 409 with the code computer_task_working. Looked at by shape, so this file
// needs nothing from the API code.
export function isTaskLock(error: unknown): boolean {
  const known = error as { status?: unknown; message?: unknown } | null;
  return Boolean(known && known.status === 409 && known.message === "computer_task_working");
}
