// "Let the button in Claude Code count as your Yes?": shown in the same place as the question card while the server says a
// pairing waits (GET /api/tasks carries `chatAnswer.pending`). The code in the sentence is the one Claude Code's chat shows
// too, so a person who did not just press Hand over sees a code that matches nothing and says No.
// Like the question card it never takes the keyboard focus, has no default button and keeps Allow off for 700 ms after it
// shows. All words and rules are in chatAnswerShared.ts; this file only draws them.
import { useEffect, useRef, useState } from "react";
import { Check, CircleHelp, X } from "lucide-react";
import { allowChatAnswer, refuseChatAnswer, taskProblem } from "../../tasksApi";
import type { ChatAnswerStatus } from "../../tasksApi";
import {
  CHAT_ALLOW_LABEL,
  CHAT_CARD_HEADING,
  CHAT_CARD_TEXT,
  CHAT_CODE_AFTER,
  CHAT_CODE_BEFORE,
  CHAT_GUARD_HINT,
  CHAT_REFUSE_LABEL,
  CHAT_REGION_LABEL,
  allowLabel,
  allowState,
  chatCardKey
} from "../chatAnswerShared";
import { guardLeftMs } from "../handedTasksShared";
import "../handedTasks.css";

export default function ChatAnswerCard({
  status,
  onChanged
}: {
  status: ChatAnswerStatus;
  // The status the server answered with, or null when the answer failed (the page then reads again).
  onChanged: (status: ChatAnswerStatus | null) => void;
}) {
  const key = chatCardKey(status);
  const shown = useRef({ key: "", at: 0 });
  if (shown.current.key !== key) shown.current = { key, at: Date.now() };
  const [, setTick] = useState(0);
  useEffect(() => {
    const left = guardLeftMs(shown.current.at, Date.now());
    if (left <= 0) return undefined;
    const timer = window.setTimeout(() => setTick((n) => n + 1), left + 20);
    return () => window.clearTimeout(timer);
  }, [key]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    setBusy(false);
    setProblem("");
  }, [key]);

  const code = status.pending?.code ?? "";
  const allow = allowState(guardLeftMs(shown.current.at, Date.now()), busy);

  async function send(kind: "allow" | "no") {
    // Checked again at the moment of the click, not only by the disabled look of the button.
    if (kind === "allow" && allowState(guardLeftMs(shown.current.at, Date.now()), false).disabled) return;
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      onChanged(kind === "allow" ? await allowChatAnswer(code) : await refuseChatAnswer());
    } catch (error) {
      setProblem(taskProblem(error));
      onChanged(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="os-handed__card" role="region" aria-label={CHAT_REGION_LABEL} tabIndex={-1} data-chat-answer-card>
      <div className="os-handed__head">
        <CircleHelp size={18} aria-hidden="true" />
        <h2 className="os-handed__title">{CHAT_CARD_HEADING}</h2>
      </div>
      <p className="os-handed__quiet">{CHAT_CARD_TEXT}</p>
      <p className="os-handed__why">
        {CHAT_CODE_BEFORE}
        <b>{code}</b>
        {CHAT_CODE_AFTER}
      </p>
      {problem ? (
        <p className="os-handed__error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="os-handed__acts">
        {/* No comes first in the tab order. Neither button has autofocus, and nothing answers on a bare Enter. */}
        <button type="button" className="os-btn os-btn--secondary os-handed__btn" disabled={busy} onClick={() => void send("no")}>
          <X size={16} aria-hidden="true" />
          {CHAT_REFUSE_LABEL}
        </button>
        <button type="button" className="os-btn os-btn--secondary os-handed__btn" disabled={allow.disabled} title={allow.why === "guard" ? CHAT_GUARD_HINT : undefined} onClick={() => void send("allow")}>
          <Check size={16} aria-hidden="true" />
          {allow.why === "" ? CHAT_ALLOW_LABEL : allowLabel(allow)}
        </button>
      </div>
    </section>
  );
}
