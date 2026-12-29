// The question card of "hand a task to Agent OS" (design note 2026-12-27-mcp-hand-over-design.md). A connected app, such as
// Claude Code, asks for a task to be done by Hermes or OpenClaw. Nothing starts until the person says Yes here, in this
// window. Mounted once in the Shell, so it is on every page. Three things can show, from the top down:
//   - a short result for a task this window saw working, for 12 seconds or until it is dismissed;
//   - a row for each task at work, with Stop (a bar that says so while the agent controls this Mac);
//   - the card for the oldest question that waits ("1 of 3" when more wait).
// The card never takes the keyboard focus (a person who is typing must not hit Yes by accident), has no default button,
// keeps Yes off for 700 ms after it shows, and sends the fingerprint of the text that is on screen. All rules and words are
// in handedTasksShared.ts; this file only draws them.
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleHelp, Download, Globe, MessageSquare, Monitor, Info, MousePointer2, ShieldCheck, Square, X } from "lucide-react";
import { navigateTo } from "../../nav";
import { acceptTaskEnd, answerStep, answerTask, stopTask, taskProblem } from "../../tasksApi";
import type { TaskView } from "../../tasksApi";
import {
  CARD_REGION_LABEL,
  CHOOSE_MODEL_LABEL,
  EMPTY_TRACK,
  NAME_NOTE,
  STEP_NO_LABEL,
  STEP_YES_LABEL,
  accessText,
  announcement,
  askedLine,
  cardHeading,
  cardKey,
  controllingText,
  handedOnText,
  noQuestionsText,
  helperName,
  dataWarnings,
  dismissResult,
  LOCK_HELD_PROGRAM_TEXT,
  LOCK_HELD_TEXT,
  guardLeftMs,
  activityView,
  installLinesOf,
  installTitle,
  installingTasks,
  installingText,
  lostContactText,
  pinResult,
  positionText,
  safetyButtonLabel,
  resultView,
  stopLabel,
  toolsText,
  trackTasks,
  visibleResults,
  visibleText,
  waitingTasks,
  wantsChooseModel,
  openStep,
  stepAnnouncement,
  stepEndsText,
  stepHeading,
  stepKey,
  stepNotes,
  stepQuestionTasks,
  stepYesState,
  workingText,
  workingTasks,
  REMEMBER_KEY_LABEL,
  REMEMBER_KEY_NOTE,
  offersRememberKey,
  YES_GUARD_HINT,
  yesLabel,
  yesState
} from "../handedTasksShared";
import type { TrackState } from "../handedTasksShared";
import type { HandedTasksRead } from "../useHandedTasks";
import { useInterval } from "./useInterval";
import ChatAnswerCard from "./ChatAnswerCard";
import { answeredInText, showsChatCard } from "../chatAnswerShared";
import { KEY_YES_CHANGED } from "../keyYesShared";
import "../handedTasks.css";

const ACCESS_ICON = { talk: MessageSquare, web: Globe, computer: Monitor, full: Monitor } as const;

// A box of plain text that scrolls when it is tall. Once it really scrolls, the keys can reach it to read the rest.
function ScrollText({ text, className }: { text: string; className: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const node = ref.current;
    setScrolls(Boolean(node) && node!.scrollHeight > node!.clientHeight + 1);
  }, [text]);
  return (
    <div className={className} ref={ref} tabIndex={scrolls ? 0 : undefined} role={scrolls ? "group" : undefined} aria-label={scrolls ? "Full text, scrolls" : undefined}>
      {text}
    </div>
  );
}

function Question({
  task,
  total,
  index,
  onAnswered,
  onLater
}: {
  task: TaskView;
  total: number;
  index: number;
  onAnswered: (task: TaskView | null) => void;
  onLater: () => void;
}) {
  const key = cardKey(task);
  // When this card (this task with this text) first showed. A new key starts the 700 ms again.
  const shown = useRef({ key: "", at: 0 });
  if (shown.current.key !== key) shown.current = { key, at: Date.now() };
  const [, setTick] = useState(0);
  useEffect(() => {
    const left = guardLeftMs(shown.current.at, Date.now());
    if (left <= 0) return undefined;
    const timer = window.setTimeout(() => setTick((n) => n + 1), left + 20);
    return () => window.clearTimeout(timer);
  }, [key]);
  const [busy, setBusy] = useState<"" | "yes" | "no">("");
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);
  // "Don't ask here again for apps with my key": never ticked at first, and only counts together with Yes.
  const [remember, setRemember] = useState(false);
  // A new card must not keep the buttons busy of the one before, or its tick.
  useEffect(() => {
    setBusy("");
    setRemember(false);
  }, [key]);

  const yes = yesState(task, shown.current.at, Date.now(), busy !== "");
  const access = accessText(task);
  const AccessIcon = ACCESS_ICON[access.access];
  const hint = problem && problem.id === task.id ? problem.text : "";

  async function send(answer: "yes" | "no") {
    // Checked again here, at the moment of the click, not only by the disabled look of the button.
    if (answer === "yes" && yesState(task, shown.current.at, Date.now(), false).disabled) return;
    if (busy) return;
    setBusy(answer);
    setProblem(null);
    try {
      const remembers = answer === "yes" && offersRememberKey(task) && remember;
      const result = await answerTask(task.id, answer, task.fingerprint, remembers);
      if (remembers) window.dispatchEvent(new Event(KEY_YES_CHANGED));
      onAnswered(result.task);
    } catch (error) {
      // 409 (the text changed, a limit, a switch) and 404 (the task is gone): say why, then read again.
      setProblem({ id: task.id, text: taskProblem(error) });
      onAnswered(null);
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="os-handed__card" role="region" aria-label={CARD_REGION_LABEL} tabIndex={-1} data-handed-card={task.id}>
      <div className="os-handed__head">
        <CircleHelp size={18} aria-hidden="true" />
        <h2 className="os-handed__title">{cardHeading(task)}</h2>
        {total > 1 ? <span className="os-handed__count">{positionText(index, total)}</span> : null}
      </div>
      <p className="os-handed__quiet">{NAME_NOTE}</p>
      <ScrollText className="os-handed__task" text={visibleText(task.task)} />
      {/* What the asking app wrote about the earlier answer: its own words, quoted behind a bar like the task, never in a sentence. */}
      {task.whatWasWrong ? (
        <>
          <p className="os-handed__label">What the asking app says was wrong with the earlier answer:</p>
          <ScrollText className="os-handed__task os-handed__wrong" text={visibleText(task.whatWasWrong)} />
        </>
      ) : null}
      {task.reason ? <p className="os-handed__why">Why: {visibleText(task.reason)}</p> : null}
      <div className="os-handed__use">
        <p className="os-handed__label">It may use:</p>
        <p className="os-handed__access">
          <AccessIcon size={16} aria-hidden="true" />
          <span>{access.text}</span>
        </p>
        {access.extra.map((line) => (
          <p key={line} className="os-handed__warn">
            <MousePointer2 size={14} aria-hidden="true" />
            <span>{line}</span>
          </p>
        ))}
      </div>
      {task.install ? (
        <div className="os-handed__use" data-handed-install={task.id}>
          <p className="os-handed__label">{installTitle(task)}</p>
          {installLinesOf(task).map((line) => (
            <p key={line} className="os-handed__warn os-handed__info">
              <Download size={14} aria-hidden="true" />
              <span>{visibleText(line)}</span>
            </p>
          ))}
        </div>
      ) : null}
      {dataWarnings(task).map((line) => (
        <p key={line} className="os-handed__warn os-handed__info">
          <Info size={14} aria-hidden="true" />
          <span>{visibleText(line)}</span>
        </p>
      ))}
      <p className="os-handed__quiet">{askedLine(task)}</p>
      {/* Why a question came back (another Setup job held the installer, or a long install): said in Agent OS's own words. */}
      {task.note ? <p className="os-handed__quiet">{visibleText(task.note)}</p> : null}
      {yes.why === "blocked" ? (
        <p className="os-handed__blocked">
          <ShieldCheck size={16} aria-hidden="true" />
          <span>{yes.message}</span>
        </p>
      ) : null}
      {hint ? (
        <p className="os-handed__error" role="alert">
          {hint}
        </p>
      ) : null}
      {offersRememberKey(task) ? (
        <div className="os-handed__remember">
          <label className="os-handed__remember-label">
            <input type="checkbox" checked={remember} disabled={busy !== ""} onChange={(event) => setRemember(event.target.checked)} aria-describedby={`os-handed-remember-${task.id}`} />
            <span>{REMEMBER_KEY_LABEL}</span>
          </label>
          <p id={`os-handed-remember-${task.id}`} className="os-handed__quiet">{REMEMBER_KEY_NOTE}</p>
        </div>
      ) : null}
      <div className="os-handed__acts">
        {/* No comes first in the tab order. Neither button has autofocus, and nothing answers on a bare Enter. */}
        <button type="button" className="os-btn os-btn--secondary os-handed__btn" disabled={busy !== ""} onClick={() => void send("no")}>
          <X size={16} aria-hidden="true" />
          No
        </button>
        <button type="button" className="os-btn os-btn--secondary os-handed__btn" disabled={yes.disabled} title={yes.why === "guard" ? YES_GUARD_HINT : undefined} onClick={() => void send("yes")}>
          <Check size={16} aria-hidden="true" />
          {yesLabel(yes, task)}
        </button>
        {wantsChooseModel(task) ? (
          <button type="button" className="os-btn os-btn--ghost" onClick={() => navigateTo("setup", { step: "brain" })}>
            {CHOOSE_MODEL_LABEL}
          </button>
        ) : null}
        {yes.openSafety ? (
          <button type="button" className="os-btn os-btn--ghost" onClick={() => navigateTo("safety")}>
            {safetyButtonLabel(task)}
          </button>
        ) : null}
        <button type="button" className="os-btn os-btn--ghost os-handed__later" onClick={onLater}>
          Later
        </button>
      </div>
    </section>
  );
}

// The helper of a full task waits at a risky step. This block sits on the working card, as clear as a new task's question: what it
// wants (in Agent OS's words), the helper's own words quoted in a box that scrolls (the whole command, monospace, hidden characters
// made visible), the time the question ends, and two buttons. Neither button has focus or a default; Yes stays off for 700 ms.
function StepBlock({ task, now, onChanged }: { task: TaskView; now: number; onChanged: (task: TaskView) => void }) {
  const q = openStep(task);
  const key = stepKey(task);
  const shown = useRef({ key: "", at: 0 });
  if (shown.current.key !== key) shown.current = { key, at: Date.now() };
  const [, setTick] = useState(0);
  useEffect(() => {
    const left = guardLeftMs(shown.current.at, Date.now());
    if (left <= 0) return undefined;
    const timer = window.setTimeout(() => setTick((n) => n + 1), left + 20);
    return () => window.clearTimeout(timer);
  }, [key]);
  const [busy, setBusy] = useState<"" | "yes" | "no">("");
  const [problem, setProblem] = useState("");
  useEffect(() => {
    setBusy("");
    setProblem("");
  }, [key]);
  if (!q) return null;
  const yes = stepYesState(task, shown.current.at, now, busy !== "");
  async function send(allow: boolean) {
    if (busy || !q) return;
    // Checked again at the moment of the click, not only by the disabled look of the button.
    if (allow && stepYesState(task, shown.current.at, Date.now(), false).disabled) return;
    setBusy(allow ? "yes" : "no");
    setProblem("");
    try {
      onChanged((await answerStep(task.id, q.id, allow)).task);
    } catch (error) {
      // 409 (it ended, another question, a switch) and 404: the server's own sentence, then read again.
      setProblem(taskProblem(error));
      onChanged(task);
    } finally {
      setBusy("");
    }
  }
  return (
    <section className="os-handed__step" role="region" aria-label={stepHeading(task)} tabIndex={-1} data-handed-card={task.id} data-handed-step={q.id}>
      <div className="os-handed__head">
        <CircleHelp size={18} aria-hidden="true" />
        <h2 className="os-handed__title">{stepHeading(task)}</h2>
      </div>
      <p className="os-handed__label">{q.kind === "command" ? "The command, in the helper's own words:" : "What it says it will do:"}</p>
      <ScrollText className="os-handed__task os-handed__command os-mono" text={visibleText(q.text)} />
      {stepNotes(task).map((line) => (
        <p key={line} className="os-handed__quiet">
          {line}
        </p>
      ))}
      <p className="os-handed__quiet">{stepEndsText(q)}</p>
      {problem ? (
        <p className="os-handed__error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="os-handed__acts">
        {/* No comes first in the tab order. Neither button has autofocus, and nothing answers on a bare Enter. */}
        <button type="button" className="os-btn os-btn--secondary os-handed__btn" disabled={busy !== ""} onClick={() => void send(false)}>
          <X size={16} aria-hidden="true" />
          {STEP_NO_LABEL}
        </button>
        <button type="button" className="os-btn os-btn--secondary os-handed__btn" disabled={yes.disabled} title={yes.why === "guard" ? YES_GUARD_HINT : undefined} onClick={() => void send(true)}>
          <Check size={16} aria-hidden="true" />
          {STEP_YES_LABEL}
        </button>
      </div>
    </section>
  );
}

function WorkingRow({ task, now, lost, onStopped }: { task: TaskView; now: number; lost: boolean; onStopped: (task: TaskView) => void }) {
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState("");
  // "Stopping…" stays until the state changes (the row is gone, or the task ended).
  useEffect(() => {
    if (task.state !== "working" && task.state !== "installing") setStopping(false);
  }, [task.state]);
  async function stop() {
    setStopping(true);
    setProblem("");
    try {
      onStopped((await stopTask(task.id)).task);
    } catch (error) {
      setStopping(false);
      setProblem(taskProblem(error));
    }
  }
  const installing = task.state === "installing";
  const computer = (task.access === "computer" || task.access === "full") && !installing && !lost;
  const activity = activityView(task);
  return (
    <div className={`os-handed__work${computer ? " os-handed__work--bar" : ""}`} data-handed-work={task.id}>
      {computer ? (
        <p className="os-handed__control">
          <Monitor size={16} aria-hidden="true" />
          {controllingText(task)}
        </p>
      ) : null}
      <div className="os-handed__workrow">
        <div className="os-handed__worktext">
          <p className="os-handed__workline">{lost ? lostContactText(task) : installing ? installingText(task, now) : workingText(task, now)}</p>
          {answeredInText(task) ? <p className="os-handed__quiet">{answeredInText(task)}</p> : null}
          {handedOnText(task) ? <p className="os-handed__quiet">{visibleText(handedOnText(task) ?? "")}</p> : null}
          {noQuestionsText(task) ? <p className="os-handed__quiet">{noQuestionsText(task)}</p> : null}
          {lost ? null : <p className="os-handed__activity">{visibleText(activity.text)}</p>}
          {activity.detail && !lost ? (
            <details className="os-handed__details">
              <summary>Details</summary>
              <p className="os-handed__activity os-mono">{visibleText(activity.detail)}</p>
            </details>
          ) : null}
        </div>
        <button type="button" className="os-btn os-btn--secondary" disabled={stopping} onClick={() => void stop()}>
          <Square size={14} aria-hidden="true" />
          {stopLabel(stopping)}
        </button>
      </div>
      {problem ? <p className="os-handed__error">{problem}</p> : null}
      {/* Why the last question ended without its step: the server's own sentence. */}
      {task.stepEnded && !task.stepQuestion && !lost ? <p className="os-handed__quiet">{visibleText(task.stepEnded.text)}</p> : null}
      {/* Not while the last read failed: the question may be over, and nobody could tell. */}
      {lost ? null : <StepBlock task={task} now={now} onChanged={onStopped} />}
    </div>
  );
}


function ResultRow({ task, onPin, onDismiss, onChanged }: { task: TaskView; onPin: () => void; onDismiss: () => void; onChanged: (task: TaskView) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"" | "stop" | "ended">("");
  const [problem, setProblem] = useState("");
  async function settle(kind: "stop" | "ended") {
    setBusy(kind);
    setProblem("");
    try {
      const { task: next } = await (kind === "stop" ? stopTask(task.id) : acceptTaskEnd(task.id));
      onChanged(next);
      if (kind === "ended") onDismiss();
      else if (next.holdsLock) setProblem("Hermes still has not confirmed it.");
    } catch (error) {
      setProblem(taskProblem(error));
    }
    setBusy("");
  }
  const view = resultView(task);
  return (
    <div className={`os-handed__result os-handed__result--${view.tone}`} data-handed-result={task.id}>
      <div className="os-handed__workrow">
        <p className="os-handed__workline">{view.text}</p>
        {view.canShowAnswer ? (
          <button
            type="button"
            className="os-btn os-btn--secondary"
            aria-expanded={open}
            onClick={() => {
              setOpen((was) => !was);
              onPin();
            }}
          >
            {open ? "Hide answer" : "Show answer"}
          </button>
        ) : null}
        {task.holdsLock ? null : (
          <button type="button" className="os-btn os-btn--ghost" aria-label="Dismiss" onClick={onDismiss}>
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {task.holdsLock ? (
        <>
          <p className="os-handed__quiet">{task.state === "done" ? LOCK_HELD_PROGRAM_TEXT : LOCK_HELD_TEXT}</p>
          <div className="os-handed__settle">
            <button type="button" className="os-btn os-btn--secondary" disabled={busy !== ""} onClick={() => void settle("stop")}>
              <Square size={14} aria-hidden="true" />
              {busy === "stop" ? "Stopping…" : task.state === "done" ? "Stop" : "Stop again"}
            </button>
            <button type="button" className="os-btn os-btn--ghost" disabled={busy !== ""} onClick={() => void settle("ended")}>
              It has stopped
            </button>
          </div>
        </>
      ) : null}
      {problem ? <p className="os-handed__error">{problem}</p> : null}
      {open ? (
        <div className="os-handed__answer">
          {task.earlierAnswer ? (
            <>
              <p className="os-handed__quiet">{task.handedOn ? `What ${helperName(task.handedOn.from)} had written before it got stuck:` : "The earlier answer:"}</p>
              <ScrollText className="os-handed__task" text={visibleText(task.earlierAnswer)} />
            </>
          ) : null}
          {task.answer ? <ScrollText className="os-handed__task" text={visibleText(task.answer)} /> : null}
          {answeredInText(task) ? <p className="os-handed__quiet">{answeredInText(task)}</p> : null}
          <p className="os-handed__quiet">Tools it used: {toolsText(task)}</p>
          {task.note ? <p className="os-handed__quiet">{visibleText(task.note)}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

const NONE: TaskView[] = [];

export default function HandedTasks({ read, showTick }: { read: HandedTasksRead; showTick: number }) {
  const { tasks, stale, refresh, put, chatAnswer, putChatAnswer } = read;
  const chatCard = showsChatCard(chatAnswer ?? null) ? chatAnswer : null;
  const waiting = useMemo(() => waitingTasks(tasks), [tasks]);
  const working = useMemo(() => [...installingTasks(tasks), ...workingTasks(tasks)], [tasks]);
  const [track, setTrack] = useState<TrackState>(EMPTY_TRACK);
  const [now, setNow] = useState(() => Date.now());
  const [collapsed, setCollapsed] = useState(false);
  const regionRef = useRef<HTMLDivElement>(null);

  // What this window has seen waiting or working, so only those tasks get a short result afterwards.
  useEffect(() => {
    setTrack((prev) => trackTasks(prev, tasks.length ? tasks : NONE, Date.now()));
  }, [tasks]);
  const results = visibleResults(track, now);

  // The clock under a working row and the 12 seconds of a result only need a tick while one of them shows.
  useInterval(() => setNow(Date.now()), working.length > 0 || results.length > 0 ? 1000 : null);

  // The badge in the top bar brings the card back: it opens it again and moves the keys to it (the person asked for it).
  const lastTick = useRef(showTick);
  useEffect(() => {
    if (showTick === lastTick.current) return;
    lastTick.current = showTick;
    setCollapsed(false);
    window.setTimeout(() => regionRef.current?.querySelector<HTMLElement>("[data-handed-card]")?.focus(), 0);
  }, [showTick]);

  // A question that is new while the card is put away opens it again; the person may not have seen it.
  const waitingIds = waiting.map((t) => t.id).join(",");
  const knownIds = useRef("");
  useEffect(() => {
    const before = new Set(knownIds.current ? knownIds.current.split(",") : []);
    if (waiting.some((t) => !before.has(t.id))) setCollapsed(false);
    knownIds.current = waitingIds;
  }, [waitingIds, waiting]);

  const first = waiting[0] ?? null;
  // One polite announcement for each question, never again while it stays.
  const announced = useRef(new Set<string>());
  const [spoken, setSpoken] = useState("");
  useEffect(() => {
    if (!first) {
      setSpoken("");
      return;
    }
    if (announced.current.has(first.id)) return;
    announced.current.add(first.id);
    setSpoken(announcement(first, waiting.length));
  }, [first?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // A step question is announced once, like a new task's question.
  const steps = useMemo(() => stepQuestionTasks(tasks), [tasks]);
  const stepKeys = steps.map(stepKey).join(",");
  const announcedSteps = useRef(new Set<string>());
  const [spokenStep, setSpokenStep] = useState("");
  useEffect(() => {
    const fresh = steps.find((t) => !announcedSteps.current.has(stepKey(t)));
    if (!fresh) return;
    announcedSteps.current.add(stepKey(fresh));
    setSpokenStep(stepAnnouncement(fresh));
  }, [stepKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  function answered(task: TaskView | null) {
    if (task) put(task);
    refresh();
  }

  if (!first && !chatCard && working.length === 0 && results.length === 0) {
    return <div className="os-handed__sr" role="status" aria-live="polite" />;
  }
  return (
    <div className="os-handed" ref={regionRef}>
      <div className="os-handed__sr" role="status" aria-live="polite">
        {spokenStep || spoken}
      </div>
      {results.map((r) => (
        <ResultRow
          key={r.task.id}
          task={r.task}
          onPin={() => setTrack((prev) => pinResult(prev, r.task.id))}
          onDismiss={() => setTrack((prev) => dismissResult(prev, r.task.id))}
          onChanged={answered}
        />
      ))}
      {working.map((task) => (
        <WorkingRow key={task.id} task={task} now={now} lost={stale} onStopped={put} />
      ))}
      {/* One question at a time: Allow also starts the waiting task, and after No its own card comes back. */}
      {chatCard ? (
        <ChatAnswerCard
          status={chatCard}
          onChanged={(next) => {
            if (next) putChatAnswer(next);
            refresh();
            // After Allow the held Yes lands a moment later: read again, so its question card does not stay for 2 seconds.
            window.setTimeout(refresh, 600);
          }}
        />
      ) : null}
      {first && !collapsed && !chatCard ? (
        <Question key={first.id} task={first} total={waiting.length} index={0} onAnswered={answered} onLater={() => setCollapsed(true)} />
      ) : null}
    </div>
  );
}
