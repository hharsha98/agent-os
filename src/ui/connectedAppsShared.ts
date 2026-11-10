// The Safety page's "Connected apps (MCP)" card: its words and the few pure rules behind it (what the header value
// looks like, when the switch may be pressed, how the key's age reads). Kept apart from the component so a test
// can load this file straight from src/ (decision P14: Node strips the types), and `import type` only.

export const MCP_HEADING = "Connected apps (MCP)";
export const MCP_INTRO =
  "Another app on this computer, such as LoopBay, can read your agents and the runs it started, and start read-only Claude Code runs. It needs a key, and it can never change your safety level.";
export const MCP_KEY_ONCE = "Paste this as the header value in the other app. It is shown only once.";
export const MCP_REVOKE_TITLE = "Revoke the key?";
export const MCP_REVOKE_WORDS = "Revoke the key? The other app stops working until you create a new one.";
export const MCP_SWITCH_LABEL = "Let connected apps start runs";
export const MCP_SWITCH_HELP = "Off: the other app can only read. Runs also need level 1 (Run agents). What a run prints goes back to the other app.";

// What GET /api/mcp-access answers (server/runtime/mcp/routes.js). Never the key itself.
export interface McpAccessStatus {
  keySet: boolean;
  keyCreatedAt: string | null;
  allowStart: boolean;
  url: string;
  headerName: string;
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
export function switchDisabled(status: McpAccessStatus | null, busy: boolean): boolean {
  return !status || !status.keySet || busy;
}

// The switch as shown: with no key it is off whatever an old answer said.
export function switchChecked(status: McpAccessStatus | null): boolean {
  return Boolean(status && status.keySet && status.allowStart);
}
