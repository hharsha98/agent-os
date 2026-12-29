// The pure rules and words of the question card ("a connected app asks for something"): which task is on the card, what
// the card says for each kind of access, when Yes may be pressed, how long a task has worked, and which finished tasks
// get a short result. No React and no browser: the component only draws what these functions say, and
// test/handed-tasks-ui.test.js loads this file straight from src/ (only `import type`, so Node can strip the types).
import type { TaskAccess, TaskView } from "../tasksApi";
// Node cannot follow an extensionless import when a test loads this file straight from src/; TS5097 is silenced on this one line (the alertsShared.ts pattern).
// @ts-expect-error TS5097
import { AUTONOMY_LINE } from "./fullAutonomyShared.ts";

// How often the list is read while the page is visible.
export const TASKS_POLL_MS = 2000;
// A click meant for the page underneath must never become an answer: Yes stays off for this long after a card appears
// or changes to another task (or to the same task with other text).
export const YES_GUARD_MS = 700;
// A finished task shows a short result for this long, or until it is dismissed.
export const RESULT_MS = 12_000;

export const ENDED_STATES = ["declined", "expired", "cancelled", "done", "failed", "stopped", "timed_out", "interrupted"] as const;

export function isWaiting(task: TaskView): boolean {
  return task.state === "waiting_for_yes";
}
export function isWorking(task: TaskView): boolean {
  return task.state === "working";
}
export function isInstalling(task: TaskView): boolean {
  return task.state === "installing";
}
export function isEnded(task: TaskView): boolean {
  return (ENDED_STATES as readonly string[]).includes(task.state);
}

function time(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

// The tasks that wait for a Yes, the oldest question first: the one that has waited longest is the one on the card.
export function waitingTasks(tasks: readonly TaskView[]): TaskView[] {
  return tasks
    .filter(isWaiting)
    .sort((a, b) => time(a.createdAt) - time(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// The tasks at work, the one that began first on top.
export function workingTasks(tasks: readonly TaskView[]): TaskView[] {
  return tasks
    .filter(isWorking)
    .sort((a, b) => time(a.startedAt ?? a.createdAt) - time(b.startedAt ?? b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// The tasks that wait for Hermes to be installed, the one that began first on top.
export function installingTasks(tasks: readonly TaskView[]): TaskView[] {
  return tasks
    .filter(isInstalling)
    .sort((a, b) => time(a.installStartedAt ?? a.createdAt) - time(b.installStartedAt ?? b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// "1 of 3" while more than one question waits; nothing while there is one.
export function positionText(index: number, total: number): string {
  return total > 1 ? `${index + 1} of ${total}` : "";
}

// The badge in the top bar, next to the "Waiting for you" one.
export function questionBadgeText(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "1 question" : `${count} questions`;
}

export const NAME_NOTE = "The app gave this name itself. Agent OS can't check it.";
export const WHILE_WORKING_NOTE = "While it works it can move the mouse and bring windows to the front. Don't type passwords until it is done.";
export const CARD_REGION_LABEL = "A connected app asks for something";

// The app chose this name itself, so it is shown on one line with every hidden character made visible.
export function askerName(task: Pick<TaskView, "askedBy">): string {
  return visibleText(task.askedBy.replace(/\s+/g, " ")).trim();
}

export function cardHeading(task: Pick<TaskView, "askedBy" | "agentLabel"> & { install?: TaskView["install"] }): string {
  if (task.install) return `${askerName(task)} wants to hand a task to ${shortAgentName(task.agentLabel)}. It is not on this computer yet.`;
  return `${askerName(task)} wants to hand a task to ${task.agentLabel}`;
}

// The block "Yes will first install Hermes": the server's own sentences, word for word (they are part of what the Yes covers).
export function installTitle(task: Pick<TaskView, "agentLabel">): string {
  return `Yes will first install ${shortAgentName(task.agentLabel)}`;
}
export function installLinesOf(task: Pick<TaskView, "install">): string[] {
  const lines = (task.install as { lines?: unknown } | null | undefined)?.lines;
  return Array.isArray(lines) ? lines.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
}
// An install card with no sentences to show is never answerable: the person would say Yes to words they cannot read.
export const NO_INSTALL_LINES_MESSAGE = "Agent OS could not say what the install does, so this can't be started.";

// What the live region says once when a card first shows. It names the app and the agent; the words of the task are
// left to the card itself.
export function announcement(task: TaskView, total: number): string {
  const more = total > 1 ? ` ${total} questions are waiting.` : "";
  return `A connected app asks for something. ${cardHeading(task)}.${more}`;
}

// "Calculator", "Calculator and Notes", "Calculator, Notes and Safari".
export function joinNames(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export interface AccessText {
  access: TaskAccess;
  // The sentence after "It may use:".
  text: string;
  // Extra lines under it (only for a computer task).
  extra: string[];
}

export function accessText(task: Pick<TaskView, "agent" | "access" | "apps"> & { hasScreen?: boolean | null; warnings?: unknown }): AccessText {
  const result = accessTextBase(task);
  // The one line about full autonomy is written by the server (it is part of the Yes) and shown here, under "It may use".
  // Only a full task can have it.
  return result.access === "full" && taskWarnings(task as Pick<TaskView, "warnings">).includes(AUTONOMY_LINE)
    ? { ...result, extra: [...result.extra, AUTONOMY_LINE] }
    : result;
}

function accessTextBase(task: Pick<TaskView, "agent" | "access" | "apps"> & { hasScreen?: boolean | null }): AccessText {
  if (task.access === "talk") return { access: "talk", text: "Nothing. It can only think and answer.", extra: [] };
  if (task.access === "web") return { access: "web", text: "Only the web: search and read pages. No files, no apps.", extra: [] };
  // An OpenClaw with the screen (the server says so) reads like Hermes. An older server says nothing: then it has none.
  const noScreen = task.agent === "openclaw" && (task as { hasScreen?: boolean | null }).hasScreen !== true;
  if (task.access === "full" && noScreen) {
    return { access: "full", text: "This whole Mac: the web, your files and commands. Not the screen, mouse or keyboard.", extra: [] };
  }
  if (task.access === "full") {
    return { access: "full", text: "This whole Mac: the web, your files, commands, screen, mouse and keyboard.", extra: [WHILE_WORKING_NOTE] };
  }
  if (task.agent === "openclaw") {
    return { access: "computer", text: "Everything OpenClaw is set up to use on this Mac.", extra: [WHILE_WORKING_NOTE] };
  }
  const apps = task.apps.length > 0 ? `Apps it will open: ${joinNames(task.apps.map(visibleText))}.` : "It will not open any app by itself.";
  return { access: "computer", text: `Screen, mouse and keyboard of this Mac. ${apps}`, extra: [WHILE_WORKING_NOTE] };
}

// A clock time as HH:MM on a 24 hour clock (the same words for everyone, and the same in a test).
export function clockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function askedLine(task: Pick<TaskView, "createdAt" | "expiresAt">): string {
  const asked = clockTime(task.createdAt);
  const ends = clockTime(task.expiresAt);
  if (!asked) return "";
  return ends ? `Asked ${asked}, the question ends at ${ends}` : `Asked ${asked}`;
}

// The exact words of the task, made safe to look at. Plain text only (the component never builds HTML from it), and
// every character that could hide something becomes a visible code: an ordinary control character becomes its picture
// (U+2400 plus its number, so a tab is ␉), and a bidi mark, a zero-width character or a line separator becomes ‹U+202E›.
// A line break stays a line break, so a long task keeps its shape.
export function visibleText(text: string): string {
  const out: string[] = [];
  const chars = Array.from(text.replace(/\r\n/g, "\n"));
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n") out.push(ch);
    else if (code < 0x20) out.push(String.fromCodePoint(0x2400 + code));
    else if (code === 0x7f) out.push("\u2421");
    else if (isHidden(code)) out.push(`\u2039U+${code.toString(16).toUpperCase().padStart(4, "0")}\u203a`);
    else out.push(ch);
  }
  return out.join("");
}

// C1 controls, the zero-width and bidi marks, line and paragraph separators, the byte order mark, the soft hyphen, and
// the invisible "tag" characters.
function isHidden(code: number): boolean {
  return (
    (code >= 0x80 && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

// ---- Yes and No -------------------------------------------------------------------------------------------------

// A card is one task with one text: if either changes, it counts as a new card and the guard starts again.
export function cardKey(task: Pick<TaskView, "id" | "fingerprint">): string {
  return `${task.id}:${task.fingerprint}`;
}

export function guardLeftMs(shownAt: number, now: number): number {
  return Math.max(0, YES_GUARD_MS - (now - shownAt));
}

// "Hermes is installed but has no AI model yet": the button opens the Setup page where one is chosen. The same words come
// back as the task's note when Hermes itself said so after a Yes; Yes stays open then, because only Hermes knows when it is ready.
export const NO_MODEL_NOTE = "Hermes is installed but has no AI model yet. Choose one in Setup, then answer Yes.";
export function wantsChooseModel(task: Pick<TaskView, "blockedBy" | "state" | "note">): boolean {
  return task.blockedBy?.code === "agent_needs_model" || (task.state === "waiting_for_yes" && task.note === NO_MODEL_NOTE);
}
export const CHOOSE_MODEL_LABEL = "Choose an AI model";

export const OPEN_SAFETY_CODES = ["execution_gate_off", "machine_control_off"] as const;

export function wantsOpenSafety(task: Pick<TaskView, "blockedBy">): boolean {
  return Boolean(task.blockedBy && (OPEN_SAFETY_CODES as readonly string[]).includes(task.blockedBy.code));
}

export interface YesState {
  disabled: boolean;
  why: "blocked" | "guard" | "busy" | null;
  // The sentence shown on the card when Yes is not possible (blocked only).
  message: string;
  openSafety: boolean;
}

// The server's warning sentences (where the data goes, signed-in websites). A missing or odd value is an empty list.
export function taskWarnings(task: Pick<TaskView, "warnings">): string[] {
  const w = (task as { warnings?: unknown }).warnings;
  return Array.isArray(w) ? w.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
}

// The warnings that are not part of the install block (those are drawn there, so they show once).
export function dataWarnings(task: Pick<TaskView, "warnings" | "install">): string[] {
  const inInstall = new Set(installLinesOf(task));
  return taskWarnings(task).filter((line) => !inInstall.has(line) && line !== AUTONOMY_LINE);
}

export const NO_WARNINGS_MESSAGE = "Agent OS could not say where your data goes, so this can't be started.";

// The words on the button that takes the person to the Safety page.
export function safetyButtonLabel(task: Pick<TaskView, "blockedBy">): string {
  return task.blockedBy?.code === "machine_control_off" ? "Turn on Machine control" : "Open Safety";
}

export function yesState(task: TaskView, shownAt: number, now: number, busy: boolean): YesState {
  if (task.blockedBy) {
    return { disabled: true, why: "blocked", message: task.blockedBy.message, openSafety: wantsOpenSafety(task) };
  }
  // A web, computer or full task must come with the sentences that say where its data goes; without them Yes is not offered.
  if ((task.access === "computer" || task.access === "full" || task.access === "web") && taskWarnings(task).length === 0) {
    return { disabled: true, why: "blocked", message: NO_WARNINGS_MESSAGE, openSafety: false };
  }
  if (task.install && installLinesOf(task).length === 0) {
    return { disabled: true, why: "blocked", message: NO_INSTALL_LINES_MESSAGE, openSafety: false };
  }
  if (busy) return { disabled: true, why: "busy", message: "", openSafety: false };
  if (guardLeftMs(shownAt, now) > 0) return { disabled: true, why: "guard", message: "", openSafety: false };
  return { disabled: false, why: null, message: "", openSafety: false };
}

// ---- Work in progress -------------------------------------------------------------------------------------------

// "0:42", "12:05", "1:02:09".
export function elapsedText(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

// A working task counts up from its start, so the clock moves between two reads; any other task shows what the server said.
export function liveSeconds(task: Pick<TaskView, "state" | "startedAt" | "elapsedSeconds"> & { installStartedAt?: string | null }, now: number): number {
  if (task.state === "installing" && task.installStartedAt) return Math.max(task.elapsedSeconds, Math.floor((now - time(task.installStartedAt)) / 1000));
  if (task.state === "working" && task.startedAt) return Math.max(task.elapsedSeconds, Math.floor((now - time(task.startedAt)) / 1000));
  return task.elapsedSeconds;
}

export function shortAgentName(label: string): string {
  return label.replace(/\s+Agent$/i, "");
}

const HELPER_NAMES: Record<string, string> = { hermes: "Hermes", openclaw: "OpenClaw" };
export function helperName(id: string): string {
  return HELPER_NAMES[id] ?? id;
}

// A helper's own words inside one of Agent OS's sentences: one line, no quote marks inside, no hidden or direction-changing
// characters, at most 300 characters, in quotes. (The server does the same; this is the second lock.)
// eslint-disable-next-line no-control-regex
const HELPER_HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
const HELPER_QUOTES = /["\u201c\u201d\u201e\u201f\u00ab\u00bb\u2033\u301d-\u301f\uff02]/g;
export function quotedHelperText(text: string, max = 300): string {
  const flat = String(text ?? "").replace(HELPER_HIDDEN, " ").replace(HELPER_QUOTES, "").replace(/\s+/g, " ").trim();
  return `"${flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat}"`;
}

// Hermes got stuck: "<why>". OpenClaw finished it." in plain words, for a task that changed hands (null when it did not).
export function handedOnText(task: Pick<TaskView, "handedOn" | "state">): string | null {
  const hand = task.handedOn;
  if (!hand) return null;
  const start = `${helperName(hand.from)} got stuck: ${quotedHelperText(String(hand.why).replace(/[.\s]+$/, ""))}.`;
  if (task.state === "working") return `${start} ${helperName(hand.to)} is working on it now.`;
  if (task.state === "done") return `${start} ${helperName(hand.to)} finished it.`;
  return start;
}

// The card of a running full task whose questions are off ("Don't ask me during a full task" in Safety).
export const NO_QUESTIONS_NOTE = "Works without asking (your setting)";
export function noQuestionsText(task: Pick<TaskView, "state" | "access" | "noQuestions">): string | null {
  return task.state === "working" && task.access === "full" && task.noQuestions === true ? NO_QUESTIONS_NOTE : null;
}

export function workingText(task: TaskView, now: number): string {
  const who = task.handedOn ? helperName(task.handedOn.to) : task.agentLabel;
  return `${who} is working for ${askerName(task)} · ${elapsedText(liveSeconds(task, now))}`;
}

// The last read failed (Agent OS was closed, or crashed): never go on saying "is working", nobody here can see that.
export function lostContactText(task: TaskView): string {
  const name = shortAgentName(task.agentLabel);
  if (task.state === "installing") return `Agent OS does not answer, so this page can't see whether ${name} is still being installed. If this stays, open Agent OS again.`;
  return `Agent OS does not answer, so this page can't see whether ${name} is still working. If this stays, open Agent OS again: it then tells ${name} to stop.`;
}

export function installingText(task: TaskView, now: number): string {
  return `Installing ${shortAgentName(task.agentLabel)} for ${askerName(task)} · ${elapsedText(liveSeconds(task, now))}`;
}

export function controllingText(task: TaskView): string {
  return `${shortAgentName(task.agentLabel)} is controlling this Mac`;
}

export function lastActivity(task: TaskView): string {
  const line = task.activity.length > 0 ? task.activity[task.activity.length - 1] : "";
  return line || "Starting…";
}

// What the helper is doing, in plain words, from the technical line the server sends. The line itself stays behind
// "Details". A line in no known form (mostly the helper's own words) is shown as it is and has no details.
export interface ActivityView {
  text: string;
  detail: string;
}

const INPUT_WORDS: Array<[RegExp, string]> = [
  [/^(?:click|double_click|right_click|middle_click)\b/, "Clicking in"],
  [/^(?:type|set_value)\b/, "Typing in"],
  [/^key\b/, "Pressing keys in"],
  [/^scroll\b/, "Scrolling in"],
  [/^(?:drag|move)\b/, "Moving the mouse in"],
  [/^(?:focus|bring_to_front)\b/, "Bringing to the front:"]
];

function appsText(task: Pick<TaskView, "apps">): string {
  return task.apps.length === 1 ? task.apps[0] : "the apps you allowed";
}

function hostIn(text: string): string {
  return /https?:\/\/([^/"'\s?#\\]+)/i.exec(text)?.[1] ?? "";
}

export function activityView(task: TaskView): ActivityView {
  const line = lastActivity(task);
  const asked = /^(Allowed|Refused)(?: \((.+?)\))?: computer_use: (.*)$/.exec(line);
  if (asked) {
    const [, verdict, why, action] = asked;
    if (verdict === "Refused") return { text: `Agent OS refused a step${why ? `: ${why}` : ""}`, detail: line };
    const words = INPUT_WORDS.find(([pattern]) => pattern.test(action))?.[1] ?? "Working in";
    return { text: `${words} ${appsText(task)}`, detail: line };
  }
  if (/^computer_use \{/.test(line)) {
    if (/"action":"capture"/.test(line)) return { text: `Looking at ${appsText(task)}`, detail: line };
    if (/"action":"list_apps"/.test(line)) return { text: "Looking at which apps are open", detail: line };
    return { text: `Working in ${appsText(task)}`, detail: line };
  }
  if (/^web_search\b/.test(line)) return { text: "Searching the web", detail: line };
  if (/^web_\w+ /.test(line)) return { text: hostIn(line) ? `Reading ${hostIn(line)}` : "Reading a web page", detail: line };
  return { text: line, detail: "" };
}

// The words on the Yes button. For a moment after a card appears Yes does nothing, so that a click or key press meant
// for something else can't start a task; the button says so instead of only being grey.
export const YES_LABEL = "Yes, start it";
export const YES_GUARD_LABEL = "Read first…";
export const YES_GUARD_HINT = "Yes works in a moment, so that a stray click can't start a task.";

export const YES_INSTALL_LABEL = "Yes, install and start";

// The first task of a server the plug-in started: the Yes also lets Agent OS run agents (level 1), and the button says so.
export const YES_FIRST_LABEL = "Yes, allow and start";
export const YES_FIRST_INSTALL_LABEL = "Yes, allow, install and start";

export function yesLabel(state: Pick<YesState, "why">, task?: Pick<TaskView, "install" | "firstTime">): string {
  if (state.why === "guard") return YES_GUARD_LABEL;
  if (task?.firstTime) return task.install ? YES_FIRST_INSTALL_LABEL : YES_FIRST_LABEL;
  return task?.install ? YES_INSTALL_LABEL : YES_LABEL;
}

export function stopLabel(stopping: boolean): string {
  return stopping ? "Stopping…" : "Stop";
}

// ---- Results ----------------------------------------------------------------------------------------------------

// What this window has seen: tasks it saw waiting or working, and the short results it still shows. Only a task the
// window saw is ever shown as a result, so opening the app later never greets the person with old answers.
export interface TrackState {
  seen: string[];
  results: { task: TaskView; until: number }[];
  dismissed: string[];
}

export const EMPTY_TRACK: TrackState = { seen: [], results: [], dismissed: [] };

const resultUntil = (task: TaskView, now: number) => (task.unconfirmed ? Number.POSITIVE_INFINITY : now + RESULT_MS);

export function trackTasks(state: TrackState, tasks: readonly TaskView[], now: number): TrackState {
  const seen = new Set(state.seen);
  const known = new Set([...state.results.map((r) => r.task.id), ...state.dismissed]);
  let results = state.results.filter((r) => r.until > now);
  let changed = results.length !== state.results.length;
  // "Not confirmed that it stopped" stays until the person dismisses it. When Hermes confirms later, the row says that instead.
  results = results.map((r) => {
    const latest = tasks.find((task) => task.id === r.task.id);
    if (!latest || (Boolean(latest.unconfirmed) === Boolean(r.task.unconfirmed) && Boolean(latest.holdsLock) === Boolean(r.task.holdsLock))) return r;
    changed = true;
    return { task: latest, until: resultUntil(latest, now) };
  });
  for (const task of tasks) {
    if (isWaiting(task) || isWorking(task) || isInstalling(task)) {
      if (!seen.has(task.id)) {
        seen.add(task.id);
        changed = true;
      }
      continue;
    }
    // One that keeps the lock shows even if this window never saw it at work: its buttons are the way out.
    if (isEnded(task) && (task.holdsLock ? !results.some((r) => r.task.id === task.id) : seen.has(task.id) && !known.has(task.id))) {
      results.push({ task, until: resultUntil(task, now) });
      known.add(task.id);
      changed = true;
    }
  }
  // An entry that has already left the visible list stays in `dismissed` so it never comes back.
  const dismissed = state.dismissed.slice();
  for (const r of state.results) if (r.until <= now && !dismissed.includes(r.task.id)) dismissed.push(r.task.id);
  if (!changed && dismissed.length === state.dismissed.length) return state;
  return { seen: [...seen], results, dismissed };
}

export function dismissResult(state: TrackState, id: string): TrackState {
  return {
    ...state,
    results: state.results.filter((r) => r.task.id !== id),
    dismissed: state.dismissed.includes(id) ? state.dismissed : [...state.dismissed, id]
  };
}

// A person who opened the answer is reading it: it stays until they dismiss it.
export function pinResult(state: TrackState, id: string): TrackState {
  return { ...state, results: state.results.map((r) => (r.task.id === id ? { ...r, until: Number.POSITIVE_INFINITY } : r)) };
}

// The result rows to draw, oldest first.
export function visibleResults(state: TrackState, now: number): TrackState["results"] {
  return state.results.filter((r) => r.until > now);
}

export interface ResultView {
  tone: "ok" | "neutral" | "warn";
  text: string;
  canShowAnswer: boolean;
}

const ENDED_FALLBACK: Record<string, string> = {
  declined: "You said No. Nothing was started.",
  expired: "Nobody answered in time, so nothing was started.",
  cancelled: "The app withdrew the question. Nothing was started.",
  failed: "The task did not finish.",
  stopped: "The task was stopped.",
  timed_out: "The task ran out of time and was stopped.",
  interrupted: "Agent OS was closed while the task worked. The work may be unfinished."
};
export const LOCK_HELD_TEXT =
  "Until this is settled, no other task can start and nothing can be opened wider in Agent OS. Press Stop again, or look at the app yourself: when nothing moves there any more, press “It has stopped”.";
// A task that is done, but a program it started still runs: the answer is already with the asking app; only the lock stays.
export const LOCK_HELD_PROGRAM_TEXT =
  "The answer is already with the app that asked. Until the program is ended, no other task can start and nothing can be opened wider in Agent OS. Press Stop to end it.";
export const NOT_CONFIRMED_TEXT = "Hermes has not confirmed that it stopped. It may still be working, so look at it yourself.";

export function resultView(task: TaskView): ResultView {
  if (task.state === "done" && !task.holdsLock) {
    const handed = handedOnText(task);
    return { tone: "ok", text: `${handed ? `${handed} ` : ""}Done. The answer went back to ${askerName(task)}.`, canShowAnswer: true };
  }
  // The server's note is written for the other app ("The person said No"); here the person reads it.
  const note = task.state === "declined" ? "" : task.note?.replace(/^The person pressed Stop in the Agent OS window\./, "You pressed Stop.");
  if (task.unconfirmed) return { tone: "warn", text: note || NOT_CONFIRMED_TEXT, canShowAnswer: Boolean(task.answer) };
  const tone = task.state === "declined" || task.state === "expired" || task.state === "cancelled" || task.state === "stopped" ? "neutral" : "warn";
  return { tone, text: note || ENDED_FALLBACK[task.state] || "The task ended.", canShowAnswer: Boolean(task.answer) };
}

// "web_search ×3, read_page ×1" for the tools the helper really used (from the event log, not its word).
export function toolsText(task: Pick<TaskView, "toolsUsed">): string {
  if (task.toolsUsed.length === 0) return "No tools were used.";
  return task.toolsUsed.map((t) => `${t.name} ×${t.count}`).join(", ");
}


// ---- A risky step of a full task (the helper asks, the person answers) --------------------------------------------------

export const STEP_YES_LABEL = "Yes, this once";
export const STEP_NO_LABEL = "No";
export const STEP_LIMIT_TEXT =
  "The helper controls the mouse, so these questions protect against its mistakes, not against a program that wants to get around them.";
const STEP_TERMINAL_NOTE = "Claude Code, Codex or anything else open there can be controlled too.";

// The question the person has not answered yet, if it is readable. Anything odd is no question (nothing to answer).
export function openStep(task: TaskView): NonNullable<TaskView["stepQuestion"]> | null {
  const q = task.stepQuestion as unknown;
  if (task.state !== "working" || !q || typeof q !== "object") return null;
  const v = q as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id || typeof v.text !== "string" || (v.kind !== "command" && v.kind !== "app")) return null;
  if (typeof v.expiresAt !== "string") return null;
  return q as NonNullable<TaskView["stepQuestion"]>;
}

// The tasks that wait for an answer to a step, the oldest question first. They count in the top bar like a new task's question.
export function stepQuestionTasks(tasks: readonly TaskView[]): TaskView[] {
  return tasks
    .filter((t) => openStep(t) !== null)
    .sort((a, b) => time(openStep(a)!.askedAt) - time(openStep(b)!.askedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// "Hermes wants to run a dangerous command", "... to use Terminal", "... to change something in System Settings". The app's name
// is a plain name (the server checked); the helper's own words are shown apart, quoted.
export function stepHeading(task: TaskView): string {
  const q = openStep(task);
  const who = helperName(task.agentNow ?? task.agent);
  if (!q || q.kind === "command") return `${who} wants to run a dangerous command`;
  if (q.group === "settings") return `${who} wants to change something in System Settings`;
  return `${who} wants to use ${q.app ? visibleText(q.app) : "another app"}`;
}

// The lines under the quoted text: for a terminal that other things can be controlled there, and always the honest limit.
export function stepNotes(task: TaskView): string[] {
  const q = openStep(task);
  return [...(q?.kind === "app" && q.group === "terminal" ? [STEP_TERMINAL_NOTE] : []), STEP_LIMIT_TEXT];
}

export function stepEndsText(q: { expiresAt: string }): string {
  const ends = clockTime(q.expiresAt);
  return ends ? `No answer until ${ends} means No` : "No answer means No";
}

export const stepKey = (task: Pick<TaskView, "id"> & { stepQuestion?: { id: string } | null }): string => `${task.id}:${task.stepQuestion?.id ?? ""}`;

export function stepAnnouncement(task: TaskView): string {
  return `A helper asks you about a step. ${stepHeading(task)}. It waits for your answer.`;
}

// Yes: off for 700 ms after the question shows (a click meant for the page below), off while an answer is on its way, and off
// after the end time (the question counts as No then). No is always possible except while an answer is on its way.
export function stepYesState(task: TaskView, shownAt: number, now: number, busy: boolean): { disabled: boolean; why: "guard" | "busy" | "ended" | null } {
  const q = openStep(task);
  if (!q || now >= time(q.expiresAt)) return { disabled: true, why: "ended" };
  if (busy) return { disabled: true, why: "busy" };
  if (guardLeftMs(shownAt, now) > 0) return { disabled: true, why: "guard" };
  return { disabled: false, why: null };
}

// ---- "Don't ask here again for apps with my key" ----------------------------------------------------------------

export const REMEMBER_KEY_LABEL = "Don't ask here again for apps with my key";
export const REMEMBER_KEY_NOTE = "The other app's own question is then the only one. You can take this back in Safety.";

// The tick is only offered on a question that came with the key the person made (never the local key). It is never ticked at first.
export function offersRememberKey(task: Pick<TaskView, "withKey" | "state">): boolean {
  return task.withKey === true && task.state === "waiting_for_yes";
}
