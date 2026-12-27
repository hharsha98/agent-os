// "Always ready" under Connected apps: one switch that makes Agent OS start with this Mac (server/runtime/always-ready.js).
// Shown only where the server can do it (a plug-in's server on a Mac); anywhere else it draws nothing.
import { useEffect, useRef, useState } from "react";
import { getAlwaysReady, setAlwaysReady } from "../../alwaysReadyApi";
import { friendlyError } from "../../setupApi";
import {
  ALWAYS_READY_FAILED,
  ALWAYS_READY_HELP,
  ALWAYS_READY_LABEL,
  ALWAYS_READY_LOCK_WORDS,
  alwaysReadyProblem,
  alwaysReadyShown,
  usableAlwaysReady
} from "../alwaysReadyShared";
import type { AlwaysReadyStatus } from "../alwaysReadyShared";
import { isTaskLock } from "../connectedAppsShared";
import { withTimeout } from "../homeShared";
import Banner from "./Banner";

const TIMEOUT_MS = 20000;

export default function SafetyAlwaysReady() {
  const [status, setStatus] = useState<AlwaysReadyStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        const next = await withTimeout(getAlwaysReady(), 8000);
        if (alive.current && usableAlwaysReady(next)) setStatus(next);
      } catch {
        // An older server has no such address: the block simply stays away.
      }
    })();
    return () => {
      alive.current = false;
    };
  }, []);

  async function change(on: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setLocked(false);
    try {
      const next = await withTimeout(setAlwaysReady(on), TIMEOUT_MS);
      if (alive.current && usableAlwaysReady(next)) setStatus(next);
    } catch (problem) {
      if (!alive.current) return;
      if (isTaskLock(problem)) setLocked(true);
      else setError(friendlyError(problem, ALWAYS_READY_FAILED));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  if (!alwaysReadyShown(status) || !status) return null;
  const problem = alwaysReadyProblem(status);
  return (
    <div className="os-saf-mcp__block" role="group" aria-labelledby="os-saf-always-ready-title" data-testid="always-ready">
      <h3 id="os-saf-always-ready-title" className="os-saf-mcp__h3">{ALWAYS_READY_LABEL}</h3>
      <label className="os-saf-mcp__switch">
        <input
          type="checkbox"
          checked={status.on}
          disabled={busy || (locked && !status.on)}
          onChange={(event) => void change(event.target.checked)}
          aria-describedby="os-saf-always-ready-help"
        />
        <span>{ALWAYS_READY_LABEL}</span>
      </label>
      <p id="os-saf-always-ready-help" className="os-saf-mcp__note">{ALWAYS_READY_HELP}</p>
      {problem ? (
        <Banner tone="warn">
          <span className="os-saf-msg">{problem}</span>
        </Banner>
      ) : null}
      {locked ? (
        <Banner tone="warn">
          <span className="os-saf-msg">{ALWAYS_READY_LOCK_WORDS}</span>
        </Banner>
      ) : null}
      {error ? (
        <Banner tone="danger">
          <span className="os-saf-msg">{error}</span>
        </Banner>
      ) : null}
    </div>
  );
}
