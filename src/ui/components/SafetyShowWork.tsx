// "Show the work on my screen": a switch on the Safety page (Connected apps part). On (the default): the app a helper uses comes to the front and a
// small strip at the top says what it is doing. Mac only: the server says `available`, and on any other system nothing is drawn.
// No confirmation: it only decides what is shown. The server (tasks/show-work.js) saves it and refuses while a full task works.
import { useEffect, useRef, useState } from "react";
import { getShowWork, setShowWork } from "../../tasksApi";
import { friendlyError } from "../../setupApi";
import { withTimeout } from "../homeShared";
import { keyYesErrorWords, SHOW_WORK_SWITCH_HELP, SHOW_WORK_SWITCH_LABEL, showWorkVisible } from "../keyYesShared";
import type { ShowWorkStatus } from "../keyYesShared";
import Banner from "./Banner";

const TIMEOUT_MS = 8000;

export default function SafetyShowWork() {
  // null: not read yet, or this server does not know the switch (then nothing is shown).
  const [status, setStatus] = useState<ShowWorkStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void withTimeout(getShowWork(), TIMEOUT_MS)
      .then((next) => {
        if (alive.current) setStatus(next);
      })
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, []);

  async function save(show: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await withTimeout(setShowWork(show), TIMEOUT_MS);
      if (alive.current) setStatus(next);
    } catch (problem) {
      if (alive.current) setError(keyYesErrorWords(problem, (known) => friendlyError(known, "")));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  if (!status || !showWorkVisible(status)) return null;
  return (
    <>
      {error ? (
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
        <input type="checkbox" checked={status.show} disabled={busy} onChange={(event) => void save(event.target.checked)} aria-describedby="os-saf-showwork-help" />
        <span>{SHOW_WORK_SWITCH_LABEL}</span>
      </label>
      <p id="os-saf-showwork-help" className="os-saf-mcp__note">{SHOW_WORK_SWITCH_HELP}</p>
    </>
  );
}
