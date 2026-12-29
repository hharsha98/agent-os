// "Start tasks from apps with my key without asking": a switch on the Safety page (in the Connected apps part), shown only when a key exists.
// Off (the default): an app with the key asks twice, its own question and then the Yes on the handed-task card. On: only the app's own question is left.
// Turning it ON opens a confirmation first; turning it back OFF needs none. The server (tasks/key-yes.js) decides and refuses while a full task
// works, and switches it off by itself when a new key is made or the key is removed; this card only asks. `keyId` changes with the key, so
// the switch is read again then.
import { useEffect, useRef, useState } from "react";
import { getKeyYes, setKeyYes } from "../../tasksApi";
import { friendlyError } from "../../setupApi";
import { withTimeout } from "../homeShared";
import {
  KEY_YES_CHANGED,
  KEY_YES_CONFIRM_TITLE,
  KEY_YES_CONFIRM_WORDS,
  KEY_YES_KEEP_ASKING_LABEL,
  KEY_YES_SWITCH_HELP,
  KEY_YES_SWITCH_LABEL,
  KEY_YES_TURN_ON_LABEL,
  keyYesChecked,
  keyYesConfirmedBody,
  keyYesErrorWords,
  onKeyYesSwitch
} from "../keyYesShared";
import type { KeyYesStatus } from "../keyYesShared";
import Banner from "./Banner";
import SetupModal from "./SetupModal";

const TIMEOUT_MS = 8000;

export default function SafetyKeyYes({ keyId }: { keyId: string | null }) {
  // null: not read yet, or this server does not know the switch (then nothing is shown).
  const [status, setStatus] = useState<KeyYesStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const switchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    alive.current = true;
    const read = () =>
      void withTimeout(getKeyYes(), TIMEOUT_MS)
        .then((next) => {
          if (alive.current) setStatus(next);
        })
        .catch(() => {});
    read();
    window.addEventListener(KEY_YES_CHANGED, read); // the tick on a handed-task card turned it on
    return () => {
      alive.current = false;
      window.removeEventListener(KEY_YES_CHANGED, read);
    };
  }, [keyId]);

  // The one place that saves. A refusal shows in words (inside the dialog when it is open) and the switch keeps what it was.
  async function save(on: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await withTimeout(setKeyYes(on), TIMEOUT_MS);
      if (!alive.current) return;
      setStatus(next);
      setConfirming(false);
    } catch (problem) {
      if (alive.current) setError(keyYesErrorWords(problem, (known) => friendlyError(known, "")));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  function flip(checked: boolean) {
    const action = onKeyYesSwitch(checked, status);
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
          checked={keyYesChecked(status)}
          disabled={busy}
          onChange={(event) => flip(event.target.checked)}
          aria-describedby="os-saf-keyyes-help"
        />
        <span>{KEY_YES_SWITCH_LABEL}</span>
      </label>
      <p id="os-saf-keyyes-help" className="os-saf-mcp__note">{KEY_YES_SWITCH_HELP}</p>
      {confirming ? (
        <SetupModal
          title={KEY_YES_CONFIRM_TITLE}
          confirmLabel={KEY_YES_TURN_ON_LABEL}
          confirmTone="danger"
          cancelLabel={KEY_YES_KEEP_ASKING_LABEL}
          onConfirm={() => void save(keyYesConfirmedBody().on)}
          onClose={() => {
            if (!busy) setConfirming(false);
          }}
          focusWhenOpenerGone={switchRef}
          busy={busy}
          error={error}
        >
          <p>{KEY_YES_CONFIRM_WORDS}</p>
        </SetupModal>
      ) : null}
    </>
  );
}
