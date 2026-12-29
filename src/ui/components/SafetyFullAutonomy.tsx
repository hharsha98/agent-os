// "Full autonomy": a switch on the Safety page, next to "Don't ask me during a full task".
// Off (the default): a full task is watched step by step. On: Hermes and OpenClaw work as if they were the person, with nothing checked or asked.
// Turning it ON opens a confirmation first; turning it back OFF needs none. The server (tasks/full-autonomy.js) decides and refuses while a
// full task works; this card only asks. `onStatus` tells the page the state, so "Don't ask me during a full task" can say it is included.
import { useEffect, useRef, useState } from "react";
import { getFullAutonomy, setFullAutonomy } from "../../tasksApi";
import { friendlyError } from "../../setupApi";
import { withTimeout } from "../homeShared";
import {
  FULL_AUTONOMY_CONFIRM_TITLE,
  FULL_AUTONOMY_CONFIRM_WORDS,
  FULL_AUTONOMY_KEEP_OFF_LABEL,
  FULL_AUTONOMY_SWITCH_HELP,
  FULL_AUTONOMY_SWITCH_LABEL,
  FULL_AUTONOMY_TURN_ON_LABEL,
  onFullAutonomySwitch,
  fullAutonomyChecked,
  fullAutonomyConfirmedBody,
  fullAutonomyErrorWords
} from "../fullAutonomyShared";
import type { FullAutonomyStatus } from "../fullAutonomyShared";
import Banner from "./Banner";
import SetupModal from "./SetupModal";

const TIMEOUT_MS = 8000;

export default function SafetyFullAutonomy({ onStatus }: { onStatus?: (on: boolean) => void } = {}) {
  // null: not read yet, or this server does not know the switch (then nothing is shown).
  const [status, setStatus] = useState<FullAutonomyStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const switchRef = useRef<HTMLInputElement>(null);

  // The page learns the state every time it changes (also after the first read).
  useEffect(() => {
    onStatus?.(fullAutonomyChecked(status));
  }, [status, onStatus]);

  useEffect(() => {
    alive.current = true;
    void withTimeout(getFullAutonomy(), TIMEOUT_MS)
      .then((next) => {
        if (alive.current) setStatus(next);
      })
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, []);

  // The one place that saves. A refusal shows in words (inside the dialog when it is open) and the switch keeps what it was.
  async function save(on: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await withTimeout(setFullAutonomy(on), TIMEOUT_MS);
      if (!alive.current) return;
      setStatus(next);
      setConfirming(false);
    } catch (problem) {
      if (alive.current) setError(fullAutonomyErrorWords(problem, (known) => friendlyError(known, "")));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  function flip(checked: boolean) {
    const action = onFullAutonomySwitch(checked, status);
    if (action?.kind === "confirm") {
      setError("");
      setConfirming(true);
    } else if (action?.kind === "save") void save(action.on);
  }

  if (!status) return null;
  return (
    <>
      {error && !confirming ? (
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
      <label className="os-saf-mcp__switch">
        <input
          ref={switchRef}
          type="checkbox"
          checked={fullAutonomyChecked(status)}
          disabled={busy}
          onChange={(event) => flip(event.target.checked)}
          aria-describedby="os-saf-autonomy-help"
        />
        <span>{FULL_AUTONOMY_SWITCH_LABEL}</span>
      </label>
      <p id="os-saf-autonomy-help" className="os-saf-mcp__note">{FULL_AUTONOMY_SWITCH_HELP}</p>
      {confirming ? (
        <SetupModal
          title={FULL_AUTONOMY_CONFIRM_TITLE}
          confirmLabel={FULL_AUTONOMY_TURN_ON_LABEL}
          confirmTone="danger"
          cancelLabel={FULL_AUTONOMY_KEEP_OFF_LABEL}
          onConfirm={() => void save(fullAutonomyConfirmedBody().on)}
          onClose={() => {
            if (!busy) setConfirming(false);
          }}
          focusWhenOpenerGone={switchRef}
          busy={busy}
          error={error}
        >
          <p>{FULL_AUTONOMY_CONFIRM_WORDS}</p>
        </SetupModal>
      ) : null}
    </>
  );
}
