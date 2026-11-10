// "Connected apps (MCP)": the Safety page's card for letting another app on this computer (LoopBay, or any MCP
// client that can send one header) read the agents and start read-only runs. The person makes a key here, copies
// the header value into the other app, and decides with one switch whether that app may start runs at all.
// The key is shown once, in memory only: after a reload or a new key the old text is gone. Nothing here can change
// the safety level; the server (server/runtime/mcp/) enforces that, this card only asks.
import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { createMcpAccessKey, getMcpAccess, revokeMcpAccessKey, setMcpAllowStart } from "../../mcpAccessApi";
import { friendlyError } from "../../setupApi";
import {
  keyCreatedWords,
  MCP_HEADING,
  MCP_INTRO,
  MCP_KEY_ONCE,
  MCP_REVOKE_TITLE,
  MCP_REVOKE_WORDS,
  MCP_SWITCH_HELP,
  MCP_SWITCH_LABEL,
  switchChecked,
  switchDisabled,
  usableStatus
} from "../connectedAppsShared";
import type { McpAccessStatus } from "../connectedAppsShared";
import { withTimeout } from "../homeShared";
import Banner from "./Banner";
import SetupModal from "./SetupModal";

// These are small local reads and writes, like the rest of the Safety page.
const TIMEOUT_MS = 8000;

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard access denied; the text is still on screen to select by hand.
    }
  }
  return (
    <>
      <button type="button" className="os-btn os-btn--secondary" aria-label={label} onClick={() => void copy()}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />} {copied ? "Copied" : "Copy"}
      </button>
      <span className="os-visually-hidden" role="status">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}

export default function SafetyConnectedApps() {
  const [status, setStatus] = useState<McpAccessStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The header value of a key made a moment ago. Only ever in memory: a reload brings the card back without it.
  const [fresh, setFresh] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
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
    })();
    return () => {
      alive.current = false;
    };
  }, []);

  // One change at a time; a refusal shows inline and the card keeps what it knew.
  async function change(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (problem) {
      if (alive.current) setError(friendlyError(problem, "Could not change that. Please try again."));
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
    });
  }

  function revoke() {
    return change(async () => {
      const next = await withTimeout(revokeMcpAccessKey(), TIMEOUT_MS);
      if (!alive.current) return;
      setFresh(null);
      setStatus((prev) => (prev ? { ...prev, keySet: next.keySet, keyCreatedAt: next.keyCreatedAt, allowStart: next.allowStart } : prev));
      setConfirmRevoke(false);
    });
  }

  function toggleStart(on: boolean) {
    return change(async () => {
      const next = await withTimeout(setMcpAllowStart(on), TIMEOUT_MS);
      if (!alive.current) return;
      setStatus((prev) => (prev ? { ...prev, allowStart: next.allowStart } : prev));
    });
  }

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
      {status ? (
        <>
          <div className="os-saf-mcp__rows">
            <div className="os-saf-mcp__row">
              <span className="os-saf-mcp__label">Address</span>
              <code className="os-mono os-saf-mcp__value">{status.url}</code>
              <CopyButton text={status.url} label="Copy the address" />
            </div>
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
              <button type="button" className="os-btn os-btn--primary" disabled={busy} onClick={() => void makeKey()}>
                Create key
              </button>
            )}
          </div>

          <label className="os-saf-mcp__switch">
            <input
              type="checkbox"
              checked={switchChecked(status)}
              disabled={switchDisabled(status, busy)}
              onChange={(event) => void toggleStart(event.target.checked)}
              aria-describedby="os-saf-mcp-switch-help"
            />
            <span>{MCP_SWITCH_LABEL}</span>
          </label>
          <p id="os-saf-mcp-switch-help" className="os-saf-mcp__note">{MCP_SWITCH_HELP}</p>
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
