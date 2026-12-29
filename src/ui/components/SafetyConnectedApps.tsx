// "Connected apps (MCP)": the Safety page's card for letting another app on this computer (LoopBay, or any MCP
// client that can send one header) read the agents and start read-only runs. The person makes a key here, copies
// the header value into the other app, and decides with one switch whether that app may start runs at all.
// The key is shown once, in memory only: after a reload or a new key the old text is gone. Nothing here can change
// the safety level; the server (server/runtime/mcp/) enforces that, this card only asks.
import { useEffect, useRef, useState } from "react";
import { createMcpAccessKey, getMcpAccess, revokeMcpAccessKey, setMcpAllowStart, setMcpLocalConnect } from "../../mcpAccessApi";
import { friendlyError } from "../../setupApi";
import { getChatAnswerStatus, revokeChatAnswer } from "../../tasksApi";
import type { ChatAnswerStatus } from "../../tasksApi";
import {
  CHAT_SAFETY_HEADING,
  CHAT_SAFETY_HELP,
  CHAT_SAFETY_TAKE_BACK,
  canTakeBack,
  safetyStateText
} from "../chatAnswerShared";
import {
  CODEX_HTTP_NOTE,
  claudeHttpCommand,
  claudeLocalCommand,
  codexHttpCommand,
  codexLocalCommand,
  cursorHttpJson,
  httpAddress,
  isTaskLock,
  keyCreatedWords,
  keyNote,
  keyPlaceholder,
  localAvailable,
  localJson,
  MCP_HEADING,
  MCP_INTRO,
  MCP_KEY_HEADING,
  MCP_KEY_INTRO,
  MCP_KEY_ONCE,
  MCP_LOCAL_FILE_PROBLEM,
  MCP_LOCAL_HEADING,
  MCP_LOCAL_INTRO,
  MCP_LOCAL_SWITCH_HELP,
  MCP_LOCAL_SWITCH_LABEL,
  MCP_LOCAL_TAG,
  MCP_LOCAL_UNAVAILABLE,
  MCP_LOCK_WORDS,
  MCP_REVOKE_TITLE,
  MCP_REVOKE_WORDS,
  MCP_SWITCH_HELP,
  MCP_SWITCH_LABEL,
  MCP_TOOL_ROWS,
  MCP_TOOLS_HEADING,
  switchChecked,
  NOT_CLEAN_STOP_TEXT,
  switchDisabled,
  usableCommand,
  usableStatus
} from "../connectedAppsShared";
import type { McpAccessStatus } from "../connectedAppsShared";
import { withTimeout } from "../homeShared";
import Banner from "./Banner";
import { CopyButton, SnippetTabs } from "./ConnectSnippets";
import type { Snippet } from "./ConnectSnippets";
import SafetyAlwaysReady from "./SafetyAlwaysReady";
import SafetyKeyYes from "./SafetyKeyYes";
import SafetyFullAutonomy from "./SafetyFullAutonomy";
import SafetyShowWork from "./SafetyShowWork";
import SafetyStepQuestions from "./SafetyStepQuestions";
import SetupModal from "./SetupModal";

// These are small local reads and writes, like the rest of the Safety page.
const TIMEOUT_MS = 8000;

export default function SafetyConnectedApps() {
  const [status, setStatus] = useState<McpAccessStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The header value of a key made a moment ago. Only ever in memory: a reload brings the card back without it.
  const [fresh, setFresh] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  // True after the server said a computer task is working: nothing that widens access can be pressed until dismissed.
  const [locked, setLocked] = useState(false);
  // "The button in Claude Code may say Yes for you": null where the server has no such thing (an older one).
  const [chat, setChat] = useState<ChatAnswerStatus | null>(null);
  // "Full autonomy" is on: "Don't ask me during a full task" is then included in it (its own saved value does not change).
  const [autonomyOn, setAutonomyOn] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        const next = await withTimeout(getMcpAccess(), TIMEOUT_MS);
        if (!alive.current) return;
        if (usableStatus(next)) setStatus(next);
        else setLoadFailed(true);
      } catch {
        if (alive.current) setLoadFailed(true);
      }
      const chatNow = await withTimeout(getChatAnswerStatus(), TIMEOUT_MS).catch(() => null);
      if (alive.current) setChat(chatNow);
    })();
    return () => {
      alive.current = false;
    };
  }, []);

  // Making or revoking a key also opens or closes the fixed address, so everything is read again. If that read fails,
  // the fields the change itself answered with are kept.
  async function readAgain() {
    const next = await withTimeout(getMcpAccess(), TIMEOUT_MS).catch(() => null);
    if (alive.current && next && usableStatus(next)) setStatus(next);
  }

  // One change at a time; a refusal shows inline and the card keeps what it knew.
  async function change(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (problem) {
      if (!alive.current) return;
      if (isTaskLock(problem)) setLocked(true);
      else setError(friendlyError(problem, "Could not change that. Please try again."));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  function makeKey() {
    return change(async () => {
      const made = await withTimeout(createMcpAccessKey(), TIMEOUT_MS);
      if (!alive.current) return;
      setFresh(made.headerValue);
      setStatus((prev) => (prev ? { ...prev, keySet: made.keySet, keyCreatedAt: made.keyCreatedAt, allowStart: made.allowStart } : prev));
      await readAgain();
    });
  }

  function revoke() {
    return change(async () => {
      const next = await withTimeout(revokeMcpAccessKey(), TIMEOUT_MS);
      if (!alive.current) return;
      setFresh(null);
      setStatus((prev) => (prev ? { ...prev, keySet: next.keySet, keyCreatedAt: next.keyCreatedAt, allowStart: next.allowStart } : prev));
      setConfirmRevoke(false);
      await readAgain();
    });
  }

  function takeBack() {
    return change(async () => {
      const next = await withTimeout(revokeChatAnswer(), TIMEOUT_MS);
      if (alive.current && next) setChat(next);
    });
  }

  function toggleStart(on: boolean) {
    return change(async () => {
      const next = await withTimeout(setMcpAllowStart(on), TIMEOUT_MS);
      if (!alive.current) return;
      setStatus((prev) => (prev ? { ...prev, allowStart: next.allowStart, notCleanStop: next.notCleanStop } : prev));
    });
  }

  function toggleLocal(on: boolean) {
    return change(async () => {
      const next = await withTimeout(setMcpLocalConnect(on), TIMEOUT_MS);
      if (!alive.current) return;
      // Newer fields only: a key that exists stays as it was.
      setStatus((prev) =>
        prev ? { ...prev, localConnect: next.localConnect, connectionFile: next.connectionFile, door: next.door, command: next.command ?? prev.command, allowStart: next.allowStart } : prev
      );
    });
  }

  const command = usableCommand(status);
  const localSnippets: Snippet[] = command
    ? [
        { id: "claude", label: "Claude Code", where: "Paste this line into Terminal, then start Claude Code again.", text: claudeLocalCommand(command) },
        { id: "codex", label: "Codex", where: "Paste this line into Terminal, then start Codex again.", text: codexLocalCommand(command) },
        {
          id: "cursor",
          label: "Cursor (now Grok Build)",
          where: "Put this in the file ~/.cursor/mcp.json (the file may not exist yet; make it). It works in every project.",
          text: localJson(command)
        },
        { id: "other", label: "Any other MCP client", where: "Look for a place to add an MCP server by command. Give it this command and these arguments.", text: localJson(command) }
      ]
    : [];
  const address = status ? httpAddress(status) : null;
  const key = keyPlaceholder(fresh);
  const keySnippets: Snippet[] = address
    ? [
        {
          id: "claude",
          label: "Claude Code",
          where: "Paste this line into Terminal, then start Claude Code again.",
          text: claudeHttpCommand(address.url, key),
          note: keyNote(status, fresh)
        },
        { id: "codex", label: "Codex", where: "Paste this line into Terminal, then start Codex again.", text: codexHttpCommand(address.url), note: CODEX_HTTP_NOTE },
        {
          id: "cursor",
          label: "Cursor (now Grok Build)",
          where: "Put this in the file ~/.cursor/mcp.json (the file may not exist yet; make it).",
          text: cursorHttpJson(address.url, key),
          note: keyNote(status, fresh)
        }
      ]
    : [];

  return (
    <section className="os-saf-section os-saf-mcp" aria-labelledby="os-saf-mcp-title">
      <div className="os-saf-section__head">
        <h2 id="os-saf-mcp-title">{MCP_HEADING}</h2>
      </div>
      <p className="os-saf-mcp__intro">{MCP_INTRO}</p>
      {loadFailed && !status ? <Banner tone="warn">Could not read the connected apps settings. Reload the page to try again.</Banner> : null}
      {error && !confirmRevoke ? (
        <Banner
          tone="danger"
          actions={
            <button type="button" className="os-btn os-btn--secondary" onClick={() => setError("")}>
              Dismiss
            </button>
          }
        >
          <span className="os-saf-msg">{error}</span>
        </Banner>
      ) : null}
      {locked ? (
        <Banner
          tone="warn"
          actions={
            <button type="button" className="os-btn os-btn--secondary" onClick={() => setLocked(false)}>
              Dismiss
            </button>
          }
        >
          <span className="os-saf-msg">{MCP_LOCK_WORDS}</span>
        </Banner>
      ) : null}
      {status ? (
        <>
          <div className="os-saf-mcp__block" role="group" aria-labelledby="os-saf-mcp-local-title">
            <h3 id="os-saf-mcp-local-title" className="os-saf-mcp__h3">
              {MCP_LOCAL_HEADING} <span className="os-saf-mcp__tag">{MCP_LOCAL_TAG}</span>
            </h3>
            <p className="os-saf-mcp__note">{MCP_LOCAL_INTRO}</p>
            {localAvailable(status) ? (
              <>
                <label className="os-saf-mcp__switch">
                  <input
                    type="checkbox"
                    checked={status.localConnect === true}
                    disabled={busy || (locked && status.localConnect !== true)}
                    onChange={(event) => void toggleLocal(event.target.checked)}
                    aria-describedby="os-saf-mcp-local-help"
                  />
                  <span>{MCP_LOCAL_SWITCH_LABEL}</span>
                </label>
                <p id="os-saf-mcp-local-help" className="os-saf-mcp__note">{MCP_LOCAL_SWITCH_HELP}</p>
                {status.localConnect === true && status.connectionFile && !status.connectionFile.ok ? (
                  <Banner tone="warn">
                    <span className="os-saf-msg">{status.connectionFile.problem || MCP_LOCAL_FILE_PROBLEM}</span>
                  </Banner>
                ) : null}
                {status.localConnect === true ? <SnippetTabs idPrefix="os-saf-mcp-local" label="Programs on this Mac" snippets={localSnippets} /> : null}
              </>
            ) : (
              <p className="os-saf-mcp__note" data-testid="mcp-local-unavailable">{MCP_LOCAL_UNAVAILABLE}</p>
            )}
          </div>

          <div className="os-saf-mcp__block" role="group" aria-labelledby="os-saf-mcp-key-title">
            <h3 id="os-saf-mcp-key-title" className="os-saf-mcp__h3">{MCP_KEY_HEADING}</h3>
            <p className="os-saf-mcp__note">{MCP_KEY_INTRO}</p>
            <div className="os-saf-mcp__rows">
              <div className="os-saf-mcp__row">
                <span className="os-saf-mcp__label">Address</span>
                <code className="os-mono os-saf-mcp__value">{address?.url}</code>
                <CopyButton text={address?.url ?? ""} label="Copy the address" />
              </div>
              <p className="os-saf-mcp__note">{address?.note}</p>
              <div className="os-saf-mcp__row">
                <span className="os-saf-mcp__label">Header name</span>
                <code className="os-mono os-saf-mcp__value">{status.headerName}</code>
              </div>
            </div>

            {fresh ? (
              <div className="os-saf-mcp__fresh">
                <div className="os-saf-mcp__row">
                  <span className="os-saf-mcp__label">Header value</span>
                  <code className="os-mono os-saf-mcp__value" data-testid="mcp-header-value">{fresh}</code>
                  <CopyButton text={fresh} label="Copy the header value" />
                </div>
                <p className="os-saf-mcp__note">{MCP_KEY_ONCE}</p>
              </div>
            ) : null}

            <div className="os-saf-mcp__actions">
              {status.keySet ? (
                <>
                  <span className="os-saf-mcp__created">{keyCreatedWords(status.keyCreatedAt)}</span>
                  <button type="button" className="os-btn os-btn--secondary" disabled={busy} onClick={() => void makeKey()}>
                    Replace key
                  </button>
                  <button type="button" className="os-btn os-btn--danger" disabled={busy} onClick={() => setConfirmRevoke(true)}>
                    Revoke key
                  </button>
                </>
              ) : (
                <button type="button" className="os-btn os-btn--primary" disabled={busy || locked} onClick={() => void makeKey()}>
                  Create key
                </button>
              )}
            </div>

            <SnippetTabs idPrefix="os-saf-mcp-key" label="Another app with a key" snippets={keySnippets} />
          </div>

          <SafetyAlwaysReady />

          <label className="os-saf-mcp__switch">
            <input
              type="checkbox"
              checked={switchChecked(status)}
              disabled={switchDisabled(status, busy) || (locked && !switchChecked(status))}
              onChange={(event) => void toggleStart(event.target.checked)}
              aria-describedby="os-saf-mcp-switch-help"
            />
            <span>{MCP_SWITCH_LABEL}</span>
          </label>
          <p id="os-saf-mcp-switch-help" className="os-saf-mcp__note">{MCP_SWITCH_HELP}</p>
          {status?.notCleanStop === true && !switchChecked(status) ? (
            <p className="os-saf-mcp__note" role="status" data-testid="not-clean-stop">{NOT_CLEAN_STOP_TEXT}</p>
          ) : null}

          <SafetyStepQuestions includedInAutonomy={autonomyOn} />

          <SafetyFullAutonomy onStatus={setAutonomyOn} />

          {status?.keySet ? <SafetyKeyYes keyId={status.keyCreatedAt} /> : null}

          <SafetyShowWork />

          {chat ? (
            <div className="os-saf-mcp__block" role="group" aria-labelledby="os-saf-mcp-chat-title" data-testid="chat-answer-block">
              <h3 id="os-saf-mcp-chat-title" className="os-saf-mcp__h3">
                {CHAT_SAFETY_HEADING} <span className="os-saf-mcp__tag">{safetyStateText(chat)}</span>
              </h3>
              <p className="os-saf-mcp__note">{CHAT_SAFETY_HELP}</p>
              {canTakeBack(chat) ? (
                <div className="os-saf-mcp__actions">
                  <button type="button" className="os-btn os-btn--secondary" disabled={busy} onClick={() => void takeBack()}>
                    {CHAT_SAFETY_TAKE_BACK}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <h3 className="os-saf-mcp__h3">{MCP_TOOLS_HEADING}</h3>
          <div className="os-saf-mcp__tablewrap">
            <table className="os-saf-mcp__table">
              <caption className="os-visually-hidden">{MCP_TOOLS_HEADING}</caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">What it does</th>
                  <th scope="col">Needs your Yes?</th>
                </tr>
              </thead>
              <tbody>
                {MCP_TOOL_ROWS.map((tool) => (
                  <tr key={tool.name}>
                    <th scope="row"><code className="os-mono">{tool.name}</code></th>
                    <td>{tool.does}</td>
                    <td>{tool.needsYes ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {confirmRevoke ? (
        <SetupModal
          title={MCP_REVOKE_TITLE}
          confirmLabel="Revoke"
          confirmTone="danger"
          cancelLabel="Cancel"
          onConfirm={() => void revoke()}
          onClose={() => {
            if (!busy) setConfirmRevoke(false);
          }}
          busy={busy}
          error={error}
        >
          <p>{MCP_REVOKE_WORDS}</p>
        </SetupModal>
      ) : null}
    </section>
  );
}
