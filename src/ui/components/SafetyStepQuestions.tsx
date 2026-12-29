// "Don't ask me during a full task": the switch on the Safety page (in the Connected apps part). Off (the default): the helper of a full task
// asks before dangerous commands, System Settings, terminals and other AI apps. On: after the one Yes the helper does these on its own.
// Turning it ON (questions off) opens a confirmation first; turning it back OFF needs none. The server (tasks/step-questions.js) decides
// and refuses while a full task works; this card only asks.
import { useEffect, useRef, useState } from "react";
import { getStepQuestions, setStepQuestions } from "../../tasksApi";
import { friendlyError } from "../../setupApi";
import { withTimeout } from "../homeShared";
import {
  STEP_CONFIRM_TITLE,
  STEP_CONFIRM_WORDS,
  STEP_INCLUDED_WORDS,
  STEP_KEEP_ASKING_LABEL,
  STEP_SWITCH_HELP,
  STEP_SWITCH_LABEL,
  STEP_TURN_OFF_LABEL,
  confirmedBody,
  onStepSwitch,
  stepErrorWords,
  stepSwitchChecked
} from "../stepQuestionsShared";
import type { StepQuestionsStatus } from "../stepQuestionsShared";
import Banner from "./Banner";
import SetupModal from "./SetupModal";

const TIMEOUT_MS = 8000;

// `includedInAutonomy`: "Full autonomy" is on. The switch then shows that it is included and can't be changed here; its saved value stays as it was.
export default function SafetyStepQuestions({ includedInAutonomy = false }: { includedInAutonomy?: boolean } = {}) {
  // null: not read yet, or this server does not know the switch (then nothing is shown).
  const [status, setStatus] = useState<StepQuestionsStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const switchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    alive.current = true;
    void withTimeout(getStepQuestions(), TIMEOUT_MS)
      .then((next) => {
        if (alive.current) setStatus(next);
      })
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, []);

  // The one place that saves. A refusal shows in words (inside the dialog when it is open) and the switch keeps what it was.
  async function saveStep(ask: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await withTimeout(setStepQuestions(ask), TIMEOUT_MS);
      if (!alive.current) return;
      setStatus(next);
      setConfirming(false);
    } catch (problem) {
      if (alive.current) setError(stepErrorWords(problem, (known) => friendlyError(known, "")));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  function flip(checked: boolean) {
    const action = onStepSwitch(checked, status);
    if (action?.kind === "confirm") {
      setError("");
      setConfirming(true);
    } else if (action?.kind === "save") void saveStep(action.ask);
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
          checked={includedInAutonomy || stepSwitchChecked(status)}
          disabled={busy || includedInAutonomy}
          onChange={(event) => flip(event.target.checked)}
          aria-describedby="os-saf-steps-help"
        />
        <span>{STEP_SWITCH_LABEL}</span>
      </label>
      <p id="os-saf-steps-help" className="os-saf-mcp__note">{includedInAutonomy ? STEP_INCLUDED_WORDS : STEP_SWITCH_HELP}</p>
      {confirming ? (
        <SetupModal
          title={STEP_CONFIRM_TITLE}
          confirmLabel={STEP_TURN_OFF_LABEL}
          confirmTone="danger"
          cancelLabel={STEP_KEEP_ASKING_LABEL}
          onConfirm={() => void saveStep(confirmedBody().ask)}
          onClose={() => {
            if (!busy) setConfirming(false);
          }}
          focusWhenOpenerGone={switchRef}
          busy={busy}
          error={error}
        >
          <p>{STEP_CONFIRM_WORDS}</p>
        </SetupModal>
      ) : null}
    </>
  );
}
