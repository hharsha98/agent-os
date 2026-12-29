// Handed tasks: a connected app (Claude Code, Codex, Cursor, ...) asks Agent OS to give a task to Hermes or OpenClaw.
// Nothing starts until the PERSON says Yes in the Agent OS window. This module is the whole life of such a task:
//
//   ask()    -> a question is put in front of the person (state "waiting_for_yes"). Nothing is started.
//   answer() -> No: "declined". Yes: every check is made AGAIN (things change in the minutes between), then the run
//               starts and the task is "working". Answers are handled one after another, so two quick clicks on Yes
//               can never start two runs.
//   a missing Hermes: the same Yes first installs it (state "installing", see helper-setup.js), then the run starts by itself.
//   one watcher per working task follows its run, keeps the last few progress lines, and at the end turns the run's
//               stored events into the answer, the tools it really used and an honest note.
//   stop()   -> withdraws a question, or stops the work.
//   "Yes for my key" (key-yes.js): when the person turned it on, a task that came with their own key starts at once, through the
//               same answer() with from "key". Never for the local key, and never for a task that needs the person.
//
// Why a Yes can be refused: the safety level may have dropped, app control may have been switched off, the agent may be gone,
// an app may have been removed. And while a COMPUTER task works, no Yes of any kind can be given: the helper could be
// the one clicking it. The same flag (lock.js) also stops widening settings changes in the routes.
//
// Everything outside this file (the run manager, the adapters, the clock, the safety level, the app list) is injected,
// so the tests never start a real agent.
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { ADAPTERS } from "../agents/index.js";
import * as agentsModule from "../agents/index.js";
import { makeRunDir as defaultMakeRunDir } from "../agents/routes.js";
import path from "node:path";
import { getExecutionGateStatus, isMachineControlActive, machineControlSwitchedOffCount, setExecutionGateStatus } from "../execution-gate.js";
import { getMcpAccessStatus, setMcpAllowStart } from "../mcp-access.js";
import { getAskSteps } from "./step-questions.js";
import { getShowWork } from "./show-work.js";
import { getWorkStrip } from "./work-strip.js";
import { bringBack, bundleOf, frontApp, quitApp, runningBundles, splitLeaveOpen } from "../agents/raise-app.js";
import { getKeyYes } from "./key-yes.js";
import { getFullAutonomy } from "./full-autonomy.js";
import { getPluginHost, isPluginStarted } from "../plugin-host.js";
import { readJson, runtimePaths, writeJson } from "../store.js";
import { getRunManager } from "../runs/run-manager.js";
import { withTaskLine } from "../runs/task-line.js";
import { printAlertLine } from "../sessions/signals.js";
import * as appsModule from "./apps.js";
import { cleanUpLeftovers } from "../agents/process-watch.js";
import { appRefused, appRefusedMessage, cleanAppName, isBrowserApp, resolveApp as defaultResolveApp, resolvedAppRefused } from "./apps.js";
import { getHelperSetup, installLines } from "./helper-setup.js";
import { COMPUTER_TASK_LOCK_MESSAGE, setComputerTaskWorking, UNCONFIRMED_LOCK_MESSAGE, usesScreen } from "./lock.js";
import {
  buildNotes,
  cleanHelperLine,
  failureMayHandOn,
  handedOnSentence,
  fullMayHandOnByItself,
  handOnWarning,
  helperName,
  MIN_LEFT_MS,
  openClawEndUnsure,
  otherHelper,
  quotedHelperText,
  splitStuck,
  stepRefused,
  strayTools,
  timeLeftMs
} from "./hand-on.js";
import { markHidden } from "../agents/visible-marks.js";
import { LEFTOVER_ENDED_LINE, LEFTOVER_STUCK_LINE, LEFTOVER_UNCHECKED_LINE } from "../agents/openclaw-leftover-lines.js";
import { NOT_CLEAN_SENTENCE } from "./clean-stop.js";
import { createPermissionFiles, dropChatPairings } from "./permission-files.js";
import { createTaskStore, holdsLock, isOpenState, TASK_ID_PATTERN } from "./store.js";

export const TASK_AGENTS = ["hermes", "openclaw"];
// Agents that cannot be held to the apps named on the card, so a task is refused for every access. None now: OpenClaw
// limits its tools through its own task settings (openclaw-task.js). The mechanism stays for the next agent that cannot.
export const AGENTS_THAT_CANNOT_LIMIT = [];
export const TASK_ACCESS = ["talk", "web", "computer", "full"];
export { usesScreen };
export const MAX_TASK_CHARS = 8000;
export const MAX_REASON_CHARS = 500;
export const MAX_WAITING = 5;
export const MAX_WORKING = 2;
export const MAX_ANSWER_CHARS = 20000;
export const LIST_LIMIT = 30;
export const EXPIRY_MS = 10 * 60 * 1000;
// A risky step of a full task (a dangerous command, System Settings ...): the person has this long to answer; no answer is No.
// Hermes itself waits 5 minutes, so Agent OS gives up a little earlier and the No is on record first.
export const STEP_QUESTION_MS = 4.5 * 60 * 1000;
// The whole command is shown (a longer one is refused by the runner as "too long to show"), with its line breaks.
const STEP_TEXT_MAX = 4000;
const STEP_ID_MAX = 100;
export const NO_NAME_CLIENT = "An app that gave no name";
// Said on the card (and so part of the fingerprint) for the very first task a server started by the plug-in is asked for,
// when "run agents" is still off: the Yes then also turns it on.
export const FIRST_TIME_WARNING = "First time: Yes also lets Agent OS run agents (level 1). You can turn that off under Safety.";

// Who wants to know that a new question has started to wait (the plug-in's server opens the page then).
const questionListeners = new Set();
function tellQuestionWaits(id) {
  for (const listener of [...questionListeners]) {
    try {
      listener(id);
    } catch {
      // a listener must never break asking
    }
  }
}
export function onQuestionWaiting(listener) {
  questionListeners.add(listener);
  return () => questionListeners.delete(listener);
}

// The first-time step, only for a server the plug-in started. "Done" is remembered in a small file, so a person who
// switches level 1 off later gets the normal refusal, not the first-time card again.
function defaultFirstTime() {
  const file = () => path.join(runtimePaths().config, "plugin-first-task.json");
  const markDone = () => writeJson(file(), { done: true, at: new Date().toISOString() });
  return {
    async pending() {
      if (!isPluginStarted()) return false;
      const saved = await readJson(file(), null);
      return saved?.done !== true;
    },
    markDone,
    // The window-only Yes: the switch for connected apps and level 1, then remembered. Level 2 is not touched: a computer task gets its own permission.
    async enable() {
      await setMcpAllowStart(true);
      await setExecutionGateStatus({ enabled: true, reason: "The first task handed over by the plug-in: the person said Yes." }, { updatedBy: "task-card" });
      await markDone();
    }
  };
}

const AGENT_NAMES = { hermes: "Hermes", openclaw: "OpenClaw" };

// What a full task may do with apps, and whether a helper has the screen in a full task, are decided next to the helper programs
// (apps.js, agents/). Until those answer, the strict reading holds: the old list of refused apps is "never", and only Hermes has the screen.
export function fullRuleOf(name) {
  if (typeof appsModule.fullAppRule === "function") return appsModule.fullAppRule(name);
  return appRefused(name) ? "never" : "free";
}
function resolvedFullRuleOf(app) {
  if (typeof appsModule.resolvedFullAppRule === "function") return appsModule.resolvedFullAppRule(app);
  return resolvedAppRefused(app) ? "never" : "free";
}
export function hasScreenFor(agent) {
  if (typeof agentsModule.fullHasScreen === "function") return agentsModule.fullHasScreen(agent) === true;
  return agent !== "openclaw";
}
const neverAppMessage = (name) => `${name} holds passwords or is Agent OS itself, so a helper can't use it.`;
export const ACTIVITY_LINES = 5;
const ACTIVITY_CHARS = 160;
// Longer than the time a helper gets to stop politely (gracefulStopMs in agents/hermes.js).
const STOP_WAIT_MS = 25000;

export const NOTES = {
  declined: "The person said No. Nothing was started.",
  expired: "Nobody answered within 10 minutes. Nothing was started.",
  cancelled: "Withdrawn before anyone answered.",
  personStopped: "The person pressed Stop in the Agent OS window.",
  notChecked: "Agent OS did not check this answer itself.",
  noWeb: "The helper did not open any web page, so the answer comes from memory.",
  noScreen: "The helper did not use the screen, so nothing was read from an app.",
  unconfirmed: "Hermes has not confirmed that it stopped. It may still be working, so look at it yourself.",
  controlLost: "App control was switched off in Agent OS, so the helper was stopped.",
  controlLostOnly: "App control was switched off in Agent OS.",
  switchedOff: "Agent OS was switched off from starting tasks while the next helper was starting, so it was stopped.",
  cannotCheck: "Agent OS could not check its own safety settings while the next helper was starting, so it was stopped.",
  laterConfirmed: "Hermes has confirmed that it is no longer working on it. Whatever it did before that may still be there.",
  restartConfirmed:
    "Agent OS was closed while the helper worked. Hermes has confirmed that it is no longer working on it. The work may be unfinished, so check it yourself before relying on it.",
  installStopped:
    "Hermes was being installed when this was stopped, and the task was not started. Whatever the installer already put on the computer may still be there: open Setup to see what is there.",
  longInstall: "The install took longer than 10 minutes. This task controls an app, so Agent OS asks again before it starts.",
  longInstallFull: "The install took longer than 10 minutes. This task has full access to this Mac, so Agent OS asks again before it starts.",
  detached: "A program that detached itself may still be running.",
  keysPutBack: "A program changed Agent OS's own permission files during this task. Agent OS put them back.",
  hermesAbsent: "Hermes is not running, so Agent OS could not check. Programs it started may still be running.",
  programsEnded: "The programs it started were ended.",
  programUnchecked: "Agent OS could not check whether a program it started is still running.",
  openclawEnded: (commands) => `Agent OS ended the programs OpenClaw left running: ${commands.map((command) => quotedHelperText(command, 60)).join(", ")}.`,
  openclawStuck: (command) =>
    `Agent OS could not end a program OpenClaw left running: ${quotedHelperText(command, 60)}. The lock stays until it is gone: end it yourself, then press "It has stopped".`,
  openclawUnchecked: 'Agent OS could not check for programs OpenClaw left running, so the lock stays. When you are sure none is left, press "It has stopped".',
  openclawGone: "The OpenClaw runner is gone, and no program of it shows as running any more.",
  programsUnchecked: "Agent OS could not check whether a program it started is still running.",
  programStillRuns: "That program still shows as running, so Agent OS can't tell that it has stopped. End it yourself first.",
  askBeforeOpenClaw: "With full access, Agent OS asks you again before OpenClaw takes over, because OpenClaw does not check commands for danger.",
  programUncheckedHold: "Agent OS could not check whether a program it started is still running. Press Stop to end it.",
  programRunning: (command) => `a program it started is still running: ${command}. Press Stop to end it.`,
  noModel: "Hermes is installed but has no AI model yet. Choose one in Setup, then answer Yes.",
  cut: `\n\n[Agent OS cut this answer at ${MAX_ANSWER_CHARS} characters.]`
};

const LONG_INSTALL_NOTE = NOTES.longInstall;
const YES_BLOCKED_BY_COMPUTER_TASK =
  "A helper is controlling this Mac right now. Answer when it is done, so it can't press Yes itself.";

// ---- small pure helpers (exported for the tests) ------------------------------------------------

function macOnlyMessage(access, withAdvice) {
  if (access === "full") return "Full access works only on a Mac for now. Use talk or web instead.";
  return `Controlling an app works only on a Mac for now.${withAdvice ? " Use talk or web instead." : ""}`;
}

function agentName(agent) {
  return AGENT_NAMES[agent] || agent;
}

// The helper that works on a task right now: after a hand-on, the second one.
const agentOf = (record) => record.agentNow || record.agent;
// Only a task that a helper really worked on can be followed by a new question.
const FOLLOWABLE = new Set(["done", "failed", "stopped", "timed_out", "interrupted"]);
export const MAX_WRONG_CHARS = 500;
// A fixed sentence: what the asking app wrote is shown like the task (quoted, behind a bar), never inside one of these.
export const FOLLOW_LINE = "This follows an earlier task whose answer was not good enough. What was wrong, in the app's words, is shown above.";
const followLine = () => FOLLOW_LINE;
// Every sentence on the card, in the order the person reads them. One place, so the card and the fingerprint never differ.
// `screenOf(agent)`: can this helper use the screen in a full task (the manager passes the answer of the helper programs).
function cardWarnings(record, { firstCard = record.firstTime === true, screenOf = hasScreenFor } = {}) {
  return [
    ...(firstCard ? [FIRST_TIME_WARNING] : []),
    ...(record.install ? record.install.lines : []),
    ...warningsFor({ agent: record.agent, access: record.access, apps: record.appsResolved, screen: screenOf(record.agent), askSteps: record.askSteps !== false, autonomy: record.autonomy === true }),
    ...(record.handOnTo
      ? [handOnWarning({ from: record.agent, to: record.handOnTo, access: record.access, fromScreen: screenOf(record.agent), toScreen: screenOf(record.handOnTo), askSteps: record.askSteps !== false, autonomy: record.autonomy === true })]
      : []),
    ...(record.follows ? [followLine()] : [])
  ];
}

// The Yes to a computer task is also the permission to control its apps: for this task, while it works, and nothing else.
// Level 2 (Machine control) stays off, so voice control and everything else that needs it stays closed. The sentence is on
// the card and in the chat's question and is part of the fingerprint, so nobody can say Yes without it.
export const ONE_TASK_CONTROL = "This allows app control for this one task only, until it ends (10 minutes at most). Stop ends it at once.";
// A full task: the same idea, for the whole Mac, with 30 minutes at most (4 hours with "Full autonomy": the helper then works without being watched).
export const ONE_TASK_FULL_TEXT = (name, autonomy = false) =>
  `This lets ${name} use this whole Mac for this one task, until it ends (${autonomy ? "4 hours" : "30 minutes"} at most): the web, your files, commands, and the screen, mouse and keyboard.`;
// An OpenClaw without the screen (an older setup): what the Yes allows is said differently for it, and truthfully.
export const ONE_TASK_FULL_TEXT_OPENCLAW =
  "This lets OpenClaw use this whole Mac for this one task, until it ends (30 minutes at most): the web, your files and commands. It can't use the screen, mouse or keyboard.";
const fullTextFor = (agent, screen = hasScreenFor(agent), autonomy = false) =>
  agent === "openclaw" && !screen
    ? autonomy
      ? ONE_TASK_FULL_TEXT_OPENCLAW.replace("30 minutes", "4 hours")
      : ONE_TASK_FULL_TEXT_OPENCLAW
    : ONE_TASK_FULL_TEXT(agentName(agent), autonomy);
// Either wording counts, whichever one the card was shown with: both say that this Yes is the permission for this one task.
const allowsOneTaskControl = (record) =>
  (record.access === "computer" && (record.warnings || []).includes(ONE_TASK_CONTROL)) ||
  (record.access === "full" &&
    [true, false].some((screen) => [true, false].some((autonomy) => (record.warnings || []).includes(fullTextFor(record.agent, screen, autonomy)))));

// The sentence that says what the helper can't use and what it asks about first: the same for both helpers.
export const FULL_APPS_LINE = "It can't use password apps or Agent OS itself. It asks you before it uses a terminal window, another AI app or System Settings.";
// "Don't ask me during a full task" is on (the person's own switch in Safety): this one sentence takes the place of the two above and of the
// sentence about Hermes's questions. Part of the card, so part of the fingerprint: the Yes is given for what it says.
export const NO_QUESTIONS_LINE =
  "It will not ask you again: it can delete files, run dangerous commands, change System Settings and use terminals and other AI apps on its own. You turned the questions off in Safety. It can't use password apps or Agent OS itself.";
// Hermes decides itself which commands are dangerous (live test 2026-12-28: its own check let `rm -rf` of a folder through), so the card says so.
export const HERMES_ASKS_LINE = "Hermes decides itself which commands are dangerous, and may delete files without asking. When it does ask, Agent OS asks you.";
// "Full autonomy" is on (Safety), for a full task. The ONE line of the card for it, in place of the long list of warnings. Part of the card, so
// part of the fingerprint: the Yes is given for what it says. (The same words are in src/ui/fullAutonomyShared.ts; a test keeps them equal.)
export const AUTONOMY_LINE =
  "Full autonomy is on: it works as if it were you, with every app, file, website you are signed in to, command and connection. It can send, buy, change and delete, and open places with passwords and keys. Agent OS does not check or ask in between. A bad web page or file could trick it. You can press Stop at any time. To restrict it, turn Full autonomy off under Safety.";
// The honest limit of those questions (also on the question itself, in the page): they are a brake, not a wall.
export const FULL_LIMIT_LINE = "The helper controls the mouse, so these questions protect against its mistakes, not against a program that wants to get around them.";

// The sentences the card shows about where the task's content goes. Written here and only here, and part of the
// fingerprint, so the window cannot show a softer text than the one the Yes was given for.
// `askSteps === false`: the questions are off (only a full task; an OpenClaw without the screen has no such questions anyway).
// `autonomy === true`: the person's switch "Full autonomy" is on (only a full task has it). The long warnings and the questions' sentences are
// then replaced by ONE line, because nothing is checked or asked.
export function warningsFor({ agent, access, apps = [], screen = hasScreenFor(agent), askSteps = true, autonomy = false }) {
  const name = agentName(agent);
  if (access === "web") return [`The task goes to the AI model ${name} uses and to its web search service.`];
  if (access === "full" && autonomy === true) {
    const lines = [fullTextFor(agent, screen, true), AUTONOMY_LINE, `What it reads, in files and on ${agent === "openclaw" && !screen ? "web pages" : "the screen"}, goes to the AI model ${agentName(agent)} uses.`];
    for (const app of apps) {
      const appName = typeof app === "string" ? app : app.name;
      if (isBrowserApp(appName)) lines.push(`${appName} is a browser: the helper can see and use every website you are signed in to there.`);
    }
    return lines;
  }
  if (access === "full") {
    const quiet = askSteps === false && !(agent === "openclaw" && !screen);
    const lines = [
      fullTextFor(agent, screen),
      agent === "openclaw"
        ? "It can read, change and delete your files, and use websites you are signed in to. A web page or file could try to mislead it. It does not check commands for danger first, and nothing stops it from opening places that hold keys or passwords. When it is done, Agent OS ends the programs it left running, even if the task asked to keep one."
        : `It can read, change and delete your files, and use websites you are signed in to. A web page or file could try to mislead it.${quiet ? "" : ` ${HERMES_ASKS_LINE}`}`,
      // An OpenClaw without the screen has neither the app questions nor a mouse: its card says only what is true for it.
      ...(agent === "openclaw" && !screen ? [] : quiet ? [NO_QUESTIONS_LINE] : [FULL_APPS_LINE, FULL_LIMIT_LINE]),
      `What it reads, in files and on ${agent === "openclaw" && !screen ? "web pages" : "the screen"}, goes to the AI model ${name} uses.`
    ];
    for (const app of apps) {
      const appName = typeof app === "string" ? app : app.name;
      if (isBrowserApp(appName)) lines.push(`${appName} is a browser: the helper can see and use every website you are signed in to there.`);
    }
    return lines;
  }
  if (access === "computer") {
    const lines = [
      ONE_TASK_CONTROL,
      `Pictures and text of the app's window go to the AI model ${name} uses, and so do the names of the other open windows.`
    ];
    for (const app of apps) {
      const appName = typeof app === "string" ? app : app.name;
      if (isBrowserApp(appName)) lines.push(`${appName} is a browser: the helper can see and use every website you are signed in to there.`);
    }
    return lines;
  }
  return [`The task goes to the AI model ${name} uses.`];
}

export function fingerprintOf(record) {
  const apps = (record.appsResolved || []).map((app) => ({ name: app.name, path: app.path }));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([record.id, record.agent, record.task, record.access, apps, record.askedBy, record.reason, record.warnings, ...(record.handOnTo ? [record.handOnTo] : []), ...(record.follows ? [record.follows, record.notes, record.whatWasWrong ?? null] : [])]))
    .digest("hex");
}

function oneLine(text, max) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

// One short line for an event the person may want to see: a tool, a question Hermes asked, or some text.
export function activityLine(event) {
  if (!event || typeof event !== "object") return "";
  if (event.type === "tool") return oneLine(event.text || event.name || "", ACTIVITY_CHARS);
  if (event.type === "approval") return oneLine(`${event.allowed ? "Allowed" : `Refused${event.why ? ` (${event.why})` : ""}`}: ${event.text || ""}`, ACTIVITY_CHARS);
  if (event.type === "text") return oneLine(event.text, ACTIVITY_CHARS);
  // A step done without a question (the person's switch in Safety); the runner wrote the whole line, at most 300 characters.
  if (event.type === "system" && (event.data?.withoutAsking === true || event.data?.withoutAskingMore === true)) return oneLine(event.text, 300);
  if (event.type === "ask") return oneLine(`Asked you about a step: ${cleanHelperLine(event.text, 120)}`, ACTIVITY_CHARS);
  if (event.type === "asked") {
    if (event.by === "person") return event.allowed ? "You allowed a step." : "You said No to a step.";
    return event.by === "timeout" ? "No answer came in time, so a step was not done." : "A step was not done, because the task was stopped.";
  }
  return "";
}

export function lastActivity(events, count = ACTIVITY_LINES) {
  return (events || []).map(activityLine).filter(Boolean).slice(-count);
}

export function toolsUsedFrom(events) {
  const counts = new Map();
  for (const event of events || []) {
    if (event?.type !== "tool") continue;
    const name = String(event.name || "").trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

const WEB_TOOL = /web|browse|search|fetch|crawl|scrape|http|url/i;
const COMPUTER_TOOL = /computer/i;

// The one honest sentence or two about how a task ended. From the event log, never from the helper's own word.
export function resultNote({ state, access, toolsUsed = [], unconfirmed = false, stoppedByPerson = false, leftover = null, leftoverUnchecked = false, agent = "hermes", endedPrograms = [], moreCouldNotEnd = 0, terminalUsed = [], terminalPrograms = [], stepsNotAllowed = 0 }) {
  const parts = [];
  // A full task: a command it started that still runs is said, never ended by Agent OS by itself (the task may have asked for it).
  // While it is listed, the lock stays; the person reads what to do (Stop ends it).
  // OpenClaw's runner ends such programs itself; what it could not end, or could not check, is said in its own words.
  const openclaw = agent === "openclaw";
  const programs =
    access !== "full"
      ? ""
      : typeof leftover === "string"
        ? openclaw
          ? NOTES.openclawStuck(leftover)
          : NOTES.programRunning(leftover)
        : leftoverUnchecked
          ? openclaw
            ? NOTES.openclawUnchecked
            : NOTES.programUncheckedHold
          : "";
  const sayPrograms = () => (openclaw ? programs : programs.charAt(0).toUpperCase() + programs.slice(1));
  if (state === "done") {
    parts.push(NOTES.notChecked);
    if (programs) parts.push(openclaw ? programs : `It is done, but ${programs}`);
    if (access === "web" && !toolsUsed.some((tool) => WEB_TOOL.test(tool.name))) parts.push(NOTES.noWeb);
    if (access === "computer" && !toolsUsed.some((tool) => COMPUTER_TOOL.test(tool.name))) parts.push(NOTES.noScreen);
  } else if (state === "failed") {
    parts.push("The helper did not finish, so there is no answer to rely on.");
    if (programs) parts.push(sayPrograms());
  } else if (state === "stopped") {
    if (stoppedByPerson) parts.push(NOTES.personStopped);
    // "Stopped" is said only when it is known. Otherwise the sentence about the missing confirmation follows below.
    parts.push(unconfirmed ? "Agent OS told the helper to stop." : "The helper was stopped before it finished. Whatever it did before that may still be there.");
    if (programs) parts.push(sayPrograms());
  } else if (state === "timed_out") {
    parts.push(unconfirmed ? "The helper ran out of time." : "The helper ran out of time and was stopped. Whatever it did before that may still be there.");
    if (programs) parts.push(sayPrograms());
  } else if (state === "interrupted") {
    parts.push("Agent OS was closed while the helper worked. The work may be unfinished, so check it yourself before relying on it.");
  }
  if (access === "full" && openclaw && endedPrograms.length) parts.push(NOTES.openclawEnded(endedPrograms));
  if (access === "full" && moreCouldNotEnd > 0) parts.push(`${moreCouldNotEnd} more programs could not be ended; Agent OS can't look at them.`);
  if (access === "full" && terminalUsed.length) parts.push(`The helper typed into ${terminalUsed.join(" and ")}. Agent OS can't see or stop what runs there.`);
  for (const program of access === "full" ? terminalPrograms : []) parts.push(`A program in a terminal is still running: ${program}. It may be yours or the helper's; Agent OS does not end it.`);
  if (access === "full" && stepsNotAllowed > 0) parts.push(`${stepsNotAllowed} ${stepsNotAllowed === 1 ? "step was" : "steps were"} not allowed.`);
  if (unconfirmed && ["done", "failed", "stopped", "timed_out", "interrupted"].includes(state)) parts.push(NOTES.unconfirmed);
  // Hermes's list does not show a program that detached itself (nohup, setsid), so the end is never claimed to be clean.
  if (access === "full" && (["stopped", "timed_out", "interrupted", "failed"].includes(state) || (state === "done" && unconfirmed))) parts.push(NOTES.detached);
  return parts.join(" ");
}

// A full task's run: the command Hermes still lists as running when the run ended (or that this could not be checked).
// Only Hermes lists them; OpenClaw reports nothing of the kind, and nothing is invented for it.
const PID_SUFFIX = / \[pid (\d{1,10}), ([^\]]{1,60})\]$/;
const MORE_LINE = /^… and (\d{1,6}) more$/;
export function programsLeftIn(events, agent = "hermes", meta = null) {
  // Every command that could not be ended is kept: { command, pid, start } (pid and start only when the runner's line carries them;
  // they are for the later check, never shown). `more`: how many were beyond the runner's list of 20 (they can't be looked at).
  const found = [];
  let more = 0;
  let unchecked = false;
  let ended = [];
  // Both helpers' runners tell what they found as events with data (leftover / pid / start, leftoverUnchecked, endedProgram,
  // moreCouldNotEnd). OpenClaw's text is never read for it, except in a run stored by an older version (no marker, no new event).
  const data = events.filter((event) => event?.type === "system" && event.data && typeof event.data === "object").map((event) => event.data);
  const hasNew = data.some((one) => typeof one.leftover === "string" || one.leftoverUnchecked === true || typeof one.endedProgram === "string" || one.moreCouldNotEnd !== undefined);
  for (const one of data) {
    if (typeof one.leftover === "string") {
      const exact = Number.isInteger(one.pid);
      // A wrapper (the shell around a command) is kept for the later Stop, but never worded.
      found.push({ command: oneLine(one.leftover, 60), ...(exact ? { pid: one.pid, start: String(one.start ?? "") } : {}), ...(exact && one.wrapper === true ? { wrapper: true } : {}) });
    }
    if (typeof one.endedProgram === "string") ended.push(oneLine(one.endedProgram, 60));
    if (Number.isInteger(one.moreCouldNotEnd) && one.moreCouldNotEnd > 0) more += one.moreCouldNotEnd;
  }
  unchecked = data.some((one) => one.leftoverUnchecked === true);
  if (agent === "openclaw" && !hasNew && meta?.structuredEvents !== true) {
    // A run stored by an older version: OpenClaw's task runner said it on stderr, in fixed sentences.
    const lines = events.filter((event) => event?.type === "line" && typeof event.text === "string").map((event) => event.text);
    for (const line of lines.filter((text) => text.startsWith(LEFTOVER_STUCK_LINE))) {
      const rest = line.slice(LEFTOVER_STUCK_LINE.length).trim();
      const moreHit = MORE_LINE.exec(rest);
      if (moreHit) {
        more += Number(moreHit[1]);
        continue;
      }
      const tail = PID_SUFFIX.exec(rest);
      found.push({ command: oneLine(tail ? rest.slice(0, tail.index) : rest, 60), ...(tail ? { pid: Number(tail[1]), start: tail[2] } : {}) });
    }
    unchecked = lines.some((line) => line.trim() === LEFTOVER_UNCHECKED_LINE);
    ended = lines.filter((line) => line.startsWith(LEFTOVER_ENDED_LINE)).map((line) => oneLine(line.slice(LEFTOVER_ENDED_LINE.length), 60));
  }
  // A log that was cut (the run manager's size limit) may have lost exactly the lines that matter: nothing is known then.
  if (meta?.truncated === true) unchecked = true;
  // A terminal window the helper typed into: what runs there is not visible. A program that is still there is only named.
  const terminals = [];
  const programs = [];
  for (const event of events) {
    if (event?.type === "system" && typeof event.data?.terminalUsed === "string") {
      const app = cleanAppName(event.data.terminalUsed);
      if (app && !terminals.includes(app)) terminals.push(app);
      if (typeof event.data.program === "string" && event.data.program.trim()) programs.push(cleanHelperLine(event.data.program, 60));
    }
  }
  return {
    leftover: found.length ? (found.find((entry) => entry.wrapper !== true) || found[0]).command : null,
    leftovers: found.slice(0, 20),
    moreCouldNotEnd: more,
    leftoverUnchecked: unchecked,
    endedPrograms: ended,
    terminalUsed: terminals,
    terminalPrograms: programs.slice(0, 5)
  };
}

// Did the work in Hermes really end? The helper program ending proves nothing: Hermes works in its own background program.
// "yes" only when Hermes said so or gave its result; "unknown" when it had a session and nothing says that it ended.
export function workEnded(meta, events) {
  const said = [...events].reverse().find((event) => event?.type === "system" && /^Hermes (confirmed the work has|did not confirm)/i.test(String(event.text || "")));
  if (said) return /^Hermes confirmed/i.test(said.text) ? "yes" : "unknown";
  if (events.some((event) => event?.type === "result")) return "yes";
  return sessionIdOf(meta, events) ? "unknown" : "yes"; // no session: Hermes never got the task
}

function sessionIdOf(meta, events = []) {
  return meta?.sessionId || events.find((event) => typeof event?.sessionId === "string" && event.sessionId)?.sessionId || "";
}

function cutAnswer(text) {
  return text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}${NOTES.cut}` : text;
}

function equalStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const refuse = (error, message) => ({ ok: false, error, message });

// ---- the manager --------------------------------------------------------------------------------

export function createTaskManager(deps = {}) {
  const runs = () => deps.runManager || getRunManager();
  const adapters = deps.adapters || { hermes: ADAPTERS.hermes, openclaw: ADAPTERS.openclaw };
  const store = deps.store || createTaskStore();
  const now = deps.now || (() => Date.now());
  const getGate = deps.gate || getExecutionGateStatus;
  const getAccess = deps.access || getMcpAccessStatus;
  // "Don't ask me during a full task": true = the helper asks (the public default). Read when the card is made and again when a helper starts.
  const readAskSteps = deps.askSteps || getAskSteps;
  // "Full autonomy" (tasks/full-autonomy.js): off unless the person turned it on. Read when the card is made and again when the helper starts.
  const readFullAutonomy = deps.fullAutonomy || getFullAutonomy;
  // "Show the work" (Safety): the app a helper uses comes to the front and a strip at the top says what it does. On by default, macOS only.
  // A test run never reads the real setting; a test that wants it gives `showWork`.
  const readShowWork = deps.showWork || (() => (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT ? false : getShowWork()));
  const strip = () => deps.workStrip || getWorkStrip();
  const readFrontApp = deps.frontApp || (() => frontApp({ platform }));
  const putBack = deps.bringBack || ((bundle) => bringBack(bundle, { platform }));
  const putBackMs = deps.putBackMs ?? 3500;
  // The apps that run now (a Set of ".app" folders, or null when unknown), and a polite request to quit one. Tests give fakes.
  const inTestRun = process.env.NODE_ENV === "test" || Boolean(process.env.NODE_TEST_CONTEXT);
  const readRunning = deps.runningBundles || (inTestRun ? async () => null : () => runningBundles({ platform }));
  const quitOne = deps.quitApp || (inTestRun ? async () => false : (bundle) => quitApp(bundle, { platform }));
  const quitWaitMs = deps.quitWaitMs ?? 800;
  // Never closed, whatever happened: Finder, and the program Agent OS itself runs in.
  const neverClosed = new Set(["/System/Library/CoreServices/Finder.app", bundleOf(process.execPath)].filter(Boolean));
  // "Yes for my key" (tasks/key-yes.js): off unless the person turned it on. Read when a task from the person's own key is asked, and again at the Yes.
  const readKeyYes = deps.keyYes || getKeyYes;
  const machineControlActive = deps.machineControl || isMachineControlActive;
  const switchedOffCount = deps.machineControlSwitchedOffCount || machineControlSwitchedOffCount;
  const resolveApp = deps.resolveApp || defaultResolveApp;
  const platform = deps.platform || process.platform;
  const printAlert = deps.printAlert || printAlertLine;
  const packaged = deps.packaged || (() => process.env.AGENT_OS_PACKAGED === "1");
  const makeRunDir = deps.makeRunDir || defaultMakeRunDir;
  const lock = deps.lock || setComputerTaskWorking;
  const expiryMs = deps.expiryMs ?? EXPIRY_MS;
  const controlCheckMs = deps.controlCheckMs ?? 2000;
  const stepMs = deps.stepQuestionMs ?? STEP_QUESTION_MS;
  const fullRule = deps.fullAppRule || fullRuleOf;
  const resolvedFullRule = deps.resolvedFullAppRule || resolvedFullRuleOf;
  // Can this helper use the screen in a full task? Its own adapter says so (taskSupport(.., "full").screen), learned when a question is
  // asked and kept on the task record; until then the strict reading (only Hermes) holds. A test may give `fullHasScreen`.
  const screenCache = new Map();
  const hasScreen = deps.fullHasScreen || ((agent) => (screenCache.has(agent) ? screenCache.get(agent) : hasScreenFor(agent)));
  async function learnScreen(agent) {
    if (deps.fullHasScreen || !agent) return;
    try {
      const adapter = adapters[agent];
      const detected = adapter ? await adapter.detect() : null;
      const support = detected?.installed && typeof adapter.taskSupport === "function" ? adapter.taskSupport(detected, "full") : null;
      if (support && typeof support.screen === "boolean") screenCache.set(agent, support.screen);
    } catch {
      // unknown stays strict
    }
  }
  const stopWaitMs = deps.stopWaitMs ?? STOP_WAIT_MS;
  // Everything about installing a missing helper lives in helper-setup.js; a test gives a fake one.
  const helperSetup = deps.helperSetup || getHelperSetup();
  const offerTtlMs = deps.offerTtlMs ?? 30000;
  const modelTtlMs = deps.modelTtlMs ?? 5000;
  const firstTime = deps.firstTime || defaultFirstTime();
  // Is a program with this id still running? Only for "has the OpenClaw task runner gone" after a restart. A test gives a fake.
  const processAlive =
    deps.processAlive ||
    ((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error?.code === "EPERM";
      }
    });
  // Does a program with this command still show in the list of programs of this Mac? Used only to show that a program OpenClaw
  // left running (and Agent OS could not end) is gone. When the list can't be read, the answer is "yes, still".
  const commandStillRuns =
    deps.commandStillRuns ||
    ((command) =>
      new Promise((resolve) => {
        const needle = String(command ?? "").replace(/…$/, "").trim();
        if (!needle) return resolve(true);
        execFile("ps", ["-axo", "command="], { maxBuffer: 16 * 1024 * 1024, timeout: 5000 }, (error, stdout) => {
          if (error) return resolve(true);
          const own = "ps -axo command=";
          resolve(String(stdout).split("\n").some((line) => line.includes(needle) && line.trim() !== own));
        });
      }));
  // Is THIS program (process number AND start time) still there? A reused process number has another start time, so it is not it.
  // When the look fails, the answer is "yes, still" (closed when unsure).
  const programAlive =
    deps.programAlive ||
    ((pid, start) =>
      new Promise((resolve) => {
        execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, timeout: 5000 }, (error, stdout) => {
          if (error) return resolve(error.code === 1 ? false : true);
          resolve(String(stdout).replace(/\s+/g, " ").trim() === String(start).replace(/\s+/g, " ").trim());
        });
      }));
  // Does any program that could not be ended still run? The list is checked one by one (by pid and start time when known, else by
  // the command text); an old record holds just one string.
  async function leftoversStillRun(record) {
    return listStillRuns(Array.isArray(record.leftoverCommands) && record.leftoverCommands.length ? record.leftoverCommands : typeof record.leftoverCommand === "string" ? [{ command: record.leftoverCommand }] : []);
  }
  async function listStillRuns(list) {
    for (const entry of list) {
      const running = Number.isInteger(entry.pid) && entry.start ? await programAlive(entry.pid, entry.start) : await commandStillRuns(entry.command);
      if (running) return true;
    }
    return false;
  }
  // Ends programs by exact pid and start time (SIGTERM, a wait, SIGKILL). A test gives a fake.
  const endPrograms = deps.endPrograms || ((entries) => cleanUpLeftovers(entries, {}));
  // A Hermes task with its own settings can't list or stop its commands. The programs the runner told (pid AND start time, all of them, nothing
  // unchecked, nothing beyond the list) are then the only thing that can be ended or checked. -> the list, or null when they are not all known.
  function knownPrograms(record, late = null) {
    let list = Array.isArray(record.leftoverCommands) ? record.leftoverCommands : [];
    let unchecked = record.leftoverUnchecked === true;
    let more = Number(record.leftoverMore) || 0;
    if (!list.length && !unchecked && late?.events) {
      const found = programsLeftIn(late.events, "hermes", late.meta ?? null);
      list = found.leftovers;
      unchecked = found.leftoverUnchecked;
      more = found.moreCouldNotEnd;
    }
    const exact = list.length > 0 && list.every((entry) => Number.isInteger(entry?.pid) && entry.pid > 1 && typeof entry.start === "string" && entry.start !== "");
    return exact && !unchecked && more === 0 ? list : null;
  }
  const pluginRefusal = deps.pluginRefusal || (() => getPluginHost()?.refusal() ?? null);
  // The files that decide who may answer or what may start are held steady while a full task holds the lock (permission-files.js).
  let defaultPermission = null;
  const permission = () => {
    if (deps.permissionFiles) return deps.permissionFiles;
    const configDir = runtimePaths().config;
    if (!defaultPermission || (defaultPermission.configDir !== configDir && !defaultPermission.isHeld())) defaultPermission = createPermissionFiles({ configDir });
    return defaultPermission;
  };
  // After a restart of Agent OS during a full task the files may already hold a program's changes. So what lets others in is
  // closed: every chat pairing goes (syncLock) and "let apps start" is switched off (here).
  const restartDrop = deps.restartDrop || (() => setMcpAllowStart(false));

  const records = new Map(); // id -> plain record (what the store keeps)
  const lives = new Map(); // id -> things that must not be saved: timers, flags, the "ended" promise
  const listeners = new Set();
  let loaded = null;
  let answerQueue = Promise.resolve();
  // The one install that may run at a time: { jobId, ids: Set of task ids waiting on it, cancelled, install }.
  let installRun = null;
  const offerCache = new Map(); // agent -> { at, value }
  const modelCache = new Map(); // agent -> { at, value }

  const iso = (ms = now()) => new Date(ms).toISOString();

  function liveOf(id) {
    let live = lives.get(id);
    if (!live) {
      live = { expiryTimer: null, controlTimer: null, stepTimer: null, stopRequested: false, stopCalled: false, stoppedByPerson: false, controlLost: false, switchedOff: false, offsAtStart: null, showWork: false, frontAtStart: null, lastRaised: null, runningAtStart: null, raisedAll: new Set(), leaveOpen: false };
      live.ended = new Promise((resolve) => {
        live.resolveEnded = resolve;
      });
      lives.set(id, live);
    }
    return live;
  }

  function ensureLoaded() {
    if (!loaded) {
      loaded = store
        .list()
        .then((all) => {
          for (const record of all) if (!records.has(record.id)) records.set(record.id, record);
          syncLock({ restart: true });
        })
        .catch(() => {});
    }
    return loaded;
  }

  async function getRecord(id) {
    if (typeof id !== "string" || !TASK_ID_PATTERN.test(id)) return null;
    await ensureLoaded();
    return records.get(id) || (await store.get(id));
  }

  // THE ONE PLACE the lock (lock.js) is set, and so the one place it can open. Every change of a task goes through update(),
  // and update() ends here. A full task that holds the lock keeps Agent OS's permission files steady; right BEFORE the lock
  // opens they are compared and put back (permission-files.js). When something can't be put back, the lock stays.
  // `restart`: the very first look after Agent OS started. If a full task still holds then, the chat pairings are dropped first
  // and what is left is remembered, so a key written after the restart does not outlive the lock either.
  let fullHolderId = null; // the last full task that held: it gets the note when something was put back
  let retryTimer = null;
  function syncLock({ restart = false } = {}) {
    const working = [];
    const unconfirmed = [];
    for (const record of records.values()) {
      if (usesScreen(record.access) && record.state === "working") working.push(record);
      else if (holdsLock(record)) unconfirmed.push(record);
    }
    // A full task that holds the lock decides what the lock refuses (lock.js), so it comes first.
    const isFull = (record) => record.access === "full";
    const holder = working.find(isFull) || unconfirmed.find(isFull) || working[0] || unconfirmed[0] || null;
    let touched = null;
    if (holder && isFull(holder)) {
      fullHolderId = holder.id;
      if (!permission().isHeld()) {
        if (restart) dropChatPairings(permission().configDir);
        permission().remember();
        if (restart) void Promise.resolve(restartDrop()).catch(() => {});
      }
    } else if (permission().isHeld()) {
      const result = permission().release();
      if (!result.ok) {
        // Something could not be put back: the lock stays (closed when unsure), and this is tried again soon.
        lock(fullHolderId, { unconfirmed: true, access: "full" });
        if (!retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            syncLock();
          }, 2000);
          retryTimer.unref?.();
        }
        return null;
      }
      if (result.changed.length) {
        touched = records.get(fullHolderId) || null;
        if (touched) touched.note = [touched.note, NOTES.keysPutBack].filter(Boolean).join(" ");
      }
    }
    lock(holder?.id ?? null, { unconfirmed: holder !== null && !working.includes(holder), access: holder?.access });
    return touched;
  }

  // The one place a record changes. Mutates now, then saves and tells whoever waits.
  function update(record, patch) {
    const before = record.state;
    Object.assign(record, patch);
    const live = liveOf(record.id);
    // A risky-step question belongs to a task that works. Whatever ends, restarts or hands on the work closes it.
    if (record.stepQuestion && record.state !== "working") dropStep(record);
    if (before === "waiting_for_yes" && record.state !== before && live.expiryTimer) {
      clearTimeout(live.expiryTimer);
      live.expiryTimer = null;
    }
    const touched = syncLock();
    if (!isOpenState(record.state)) {
      if (live.controlTimer) clearInterval(live.controlTimer);
      live.controlTimer = null;
      live.resolveEnded();
    }
    if (record.state !== before) {
      for (const listener of [...listeners]) listener(record);
      if (before === "working") workOver(record, live);
    }
    // The note about put-back files may belong to another task than the one that changed (the last full one).
    if (touched && touched !== record) void store.save(touched).catch(() => {});
    return store.save(record).catch(() => {});
  }

  // ---- "Show the work": the strip at the top of the screen, and back to where the person was ---------------------------

  // Is the switch on, and is this a Mac? Read once per task (turning it off in the middle does not change a task that runs).
  async function showWorkNow() {
    if (platform !== "darwin") return false;
    return (await Promise.resolve().then(readShowWork).catch(() => false)) === true;
  }

  // The task is no longer working. The strip says how it ended. When the task ended normally (not stopped by the person, not failed),
  // after a moment (so the answer can be read first):
  //   - an app the task opened itself (it was not running at the start) is asked to quit, politely: an app with unsaved work asks the
  //     person, nothing is lost. An app that was already open stays. When the start list could not be read, nothing is closed.
  //   - then the app that was in front at the start comes back, but only if an app the helper raised is still in front: when the
  //     person has moved on, nothing is switched.
  // "Leave open: yes" as the last line of the answer (the helper's own word that the person should still see the app) closes and switches nothing.
  function workOver(record, live) {
    if (!live.showWork) return;
    try {
      strip().end(record.id, { state: record.state });
    } catch {
      // the strip never touches a task
    }
    const raised = new Set(live.raisedAll);
    const before = live.runningAtStart;
    const to = live.frontAtStart;
    const keepOpen = live.leaveOpen === true;
    live.lastRaised = null;
    live.raisedAll = new Set();
    if (record.state !== "done" || raised.size === 0 || keepOpen || live.stoppedByPerson || live.stopCalled) return;
    const timer = setTimeout(async () => {
      try {
        // An app another task still uses is not closed under it.
        const usedElsewhere = (bundle) => [...lives.entries()].some(([id, other]) => id !== record.id && other.showWork && records.get(id)?.state === "working" && (other.raisedAll.has(bundle) || other.runningAtStart?.has(bundle)));
        const toClose = before instanceof Set ? [...raised].filter((bundle) => !before.has(bundle) && bundle !== to && !neverClosed.has(bundle) && !usedElsewhere(bundle)) : [];
        let asked = 0;
        for (const bundle of toClose) {
          if ((await Promise.resolve().then(() => quitOne(bundle)).catch(() => false)) === true) asked += 1;
        }
        if (asked > 0) {
          await new Promise((resolve) => {
            const wait = setTimeout(resolve, quitWaitMs);
            wait.unref?.();
          });
          // An app that is still there (it asks about unsaved work): the person is busy with it, so nothing is switched.
          const still = await Promise.resolve().then(readRunning).catch(() => null);
          if (!(still instanceof Set) || toClose.some((bundle) => still.has(bundle))) return;
        }
        if (!to) return;
        const now = await readFrontApp();
        if (now?.bundle && now.bundle !== to && raised.has(now.bundle)) await putBack(to);
      } catch {
        // nothing is switched when unsure
      }
    }, putBackMs);
    timer.unref?.();
  }

  // ---- a risky step the helper asks about (full tasks only) ----------------------------------------------------------

  // Tells whoever waits for a change of this task (get_task with waitSeconds) that a question appeared or went.
  function notifyChange(record) {
    for (const listener of [...listeners]) listener(record);
  }

  // The question is closed WITHOUT telling the runner (the run is over, or the person's answer was just sent).
  function dropStep(record) {
    const live = liveOf(record.id);
    if (live.stepTimer) clearTimeout(live.stepTimer);
    live.stepTimer = null;
    if (!record.stepQuestion) return false;
    record.stepQuestion = null;
    notifyChange(record);
    return true;
  }

  // No answer is No: the runner is told so (it also has a timer of its own; this one is the server's side).
  function sendStepAnswer(record, id, allow) {
    try {
      return runs().sendToRun?.(record.runId, { type: "answer", id, allow }) === true;
    } catch {
      return false;
    }
  }

  // `timerFired`: the question's own timer ran out (the clock is not asked again then).
  function expireStepIfDue(record, { timerFired = false } = {}) {
    const question = record.stepQuestion;
    if (!question) return;
    if (!timerFired && record.state === "working" && now() < Date.parse(question.expiresAt)) return;
    const stillRuns = record.state === "working";
    if (stillRuns) record.stepEnded = { id: question.id, text: stepEndSentence(record, "timeout") };
    dropStep(record);
    if (stillRuns) sendStepAnswer(record, question.id, false);
    void store.save(record).catch(() => {});
  }

  // What a runner's "ask" event may become: a plain, short, one-line question. Anything odd is not a question at all.
  function cleanQuestion(event) {
    const id = event.id;
    if (typeof id !== "string" || id.length < 1 || id.length > STEP_ID_MAX || /[\u0000-\u001f\u007f]/.test(id)) return null;
    if (event.kind !== "command" && event.kind !== "app") return null;
    if (typeof event.text !== "string") return null;
    // Hidden characters become visible marks (the one shared function), and a text over the limit is never cut: it is not a question.
    // A command is cut as before (the runner already says No to one over 4,000); an app question is never cut: it is not a question.
    let text = markHidden(event.text).replace(/[ ]+\n/g, "\n").trim();
    if (text.length > STEP_TEXT_MAX) {
      if (event.kind === "app") return null;
      text = `${text.slice(0, STEP_TEXT_MAX - 1)}…`;
    }
    if (!text) return null;
    // The app's name is used in a sentence on the page ("wants to use <app>"), so it must look like a plain app name.
    const app = event.kind === "app" ? cleanAppName(event.app) : null;
    // terminal / settings / other: the runner says which kind of app it is, so the page can use the right words.
    const group = event.kind === "app" && (event.group === "terminal" || event.group === "settings") ? event.group : null;
    return { id, kind: event.kind, text, app: app || null, group };
  }

  // The words that say what the helper wants: Agent OS's own, the helper's text is shown apart (quoted).
  const stepTitle = (record, question) => {
    const who = agentName(agentOf(record));
    if (question.kind === "command") return `${who} wants to run a dangerous command`;
    if (question.group === "settings") return `${who} wants to change something in System Settings`;
    return `${who} wants to use ${question.app || "another app"}`;
  };

  function stepEndSentence(record, by) {
    const who = agentName(agentOf(record));
    if (by === "too_late") return `It was too late: ${who} had already gone on without this step.`;
    if (by === "timeout") return "Nobody answered in time, so this step was not done.";
    if (by === "nobody_there") return "Nobody answered the last two questions, so Agent OS did not wait for more: this step was not done.";
    if (by === "other_step") return `${who} went on with another step, so this question ended and the step was not done.`;
    if (by === "stopped") return "The task was stopped, so this step was not done.";
    // These come from the runner WITHOUT an ask event before them: the step is counted and this is the last one shown.
    if (by === "no_time") return `${who} waits too short for an answer (approvals.timeout in its settings), so Agent OS could not ask you: this step was not done.`;
    if (by === "no_look") return `Agent OS could not look at what ${who} has running, so it could not tell whether to ask you: this step was not done.`;
    if (by === "too_long") return "The command was too long to show you completely, so this step was not done.";
    if (by === "limit") return `${who} asked about more than 10 steps in this task, so this step was not done.`;
    return null;
  }

  // The run's own events "ask" and "asked". `seen` holds the ids of this run: an id is never opened twice.
  function onStepEvent(record, runId, seen, event) {
    if (record.access !== "full" || record.state !== "working" || record.runId !== runId) return;
    if (event?.type === "ask") {
      if (record.stepQuestion) return; // one question at a time: the one the person sees stays
      const question = cleanQuestion(event);
      // A question that can't be shown whole is No at once, not left to run out.
      if (!question && typeof event.id === "string" && typeof event.text === "string" && event.kind === "app" && markHidden(event.text).length > STEP_TEXT_MAX) sendStepAnswer(record, event.id, false);
      if (!question || seen.has(question.id)) return;
      seen.add(question.id);
      const askedMs = now();
      // The runner knows how long Hermes itself waits and says when the question ends; Agent OS never waits longer than that.
      const given = Date.parse(event.expiresAt);
      const endsMs = Number.isFinite(given) && given > askedMs ? Math.min(given, askedMs + stepMs) : askedMs + stepMs;
      record.stepQuestion = { ...question, askedAt: iso(askedMs), expiresAt: iso(endsMs) };
      const live = liveOf(record.id);
      if (live.stepTimer) clearTimeout(live.stepTimer);
      const asked = question.id;
      live.stepTimer = setTimeout(() => {
        if (record.stepQuestion?.id === asked) expireStepIfDue(record, { timerFired: true });
      }, Math.max(0, endsMs - askedMs) + 5);
      live.stepTimer.unref?.();
      void store.save(record).catch(() => {});
      notifyChange(record);
      // As visible as a new task's question: the page is brought forward, and the packaged app prints its alert.
      tellQuestionWaits(record.id);
      if (packaged()) printAlert({ sessionId: `task:${record.id}`, agent: record.agentLabel, kind: "approval", text: `${stepTitle(record, question)}. Open Agent OS to answer.` });
    } else if (event?.type === "asked") {
      if (event.allowed !== true) record.stepsNotAllowed = (record.stepsNotAllowed || 0) + 1;
      // Said plainly, for the last question: why it ended without the step being done (not when the person said No themselves).
      const sentence = event.allowed === true ? null : stepEndSentence(record, event.by);
      if (typeof event.id === "string") record.stepEnded = sentence ? { id: event.id, text: sentence } : null;
      if (record.stepQuestion && event.id === record.stepQuestion.id) dropStep(record);
      void store.save(record).catch(() => {});
      notifyChange(record);
    } else if (event?.type === "system" && typeof event.data?.terminalUsed === "string") {
      // The helper typed into a terminal window: what runs there is not visible to Agent OS. Remembered, once per app.
      const app = cleanAppName(event.data.terminalUsed);
      if (app && !(record.terminalUsed || []).includes(app)) record.terminalUsed = [...(record.terminalUsed || []), app].slice(0, 10);
    }
  }

  function expireIfDue(record) {
    if (record.state === "waiting_for_yes" && now() >= Date.parse(record.expiresAt)) {
      void update(record, { state: "expired", endedAt: iso(), note: NOTES.expired });
    }
  }

  function armExpiry(record) {
    const live = liveOf(record.id);
    if (live.expiryTimer) clearTimeout(live.expiryTimer);
    live.expiryTimer = setTimeout(() => expireIfDue(record), Math.max(0, expiryMs) + 5);
    live.expiryTimer.unref?.();
  }

  // Can a missing helper be installed? Remembered for a short while (the list is polled every 2 s and the check looks at the
  // network); `fresh` asks again. Only Hermes is ever offered.
  async function currentOffer(agent, { fresh = false } = {}) {
    if (agent !== "hermes") return { ok: false, code: "agent_not_installed", message: "Only Hermes can be installed for a task." };
    const cached = offerCache.get(agent);
    if (!fresh && cached && now() - cached.at < offerTtlMs) return cached.value;
    const value = await helperSetup.offer(agent, { refresh: fresh });
    offerCache.set(agent, { at: now(), value });
    return value;
  }

  // Hermes needs an AI model (or sign-in) before it can do anything. Remembered for a few seconds: the check starts a process.
  async function modelReady(agent, detected) {
    const cached = modelCache.get(agent);
    if (cached && now() - cached.at < modelTtlMs) return cached.value;
    const value = (await helperSetup.hasModel(agent, detected)) !== false;
    modelCache.set(agent, { at: now(), value });
    return value;
  }

  // ---- what a Yes needs --------------------------------------------------------------------

  // Everything that can have changed since the question was asked. -> { blocked: null | {code, message}, detected }.
  async function checkYes(record, { fresh = false } = {}) {
    const name = agentName(record.agent);
    const gate = await getGate();
    // The first task of a plug-in server is the one case where this Yes turns level 1 on itself (doAnswer does it).
    if ((!gate || gate.level < 1) && record.firstTime !== true) {
      return { blocked: { code: "execution_gate_off", message: "Agent OS is at Look only. In Agent OS, open Safety and choose level 1 (Run agents) first." } };
    }
    if (usesScreen(record.access)) {
      if (platform !== "darwin") return { blocked: { code: "mac_only", message: macOnlyMessage(record.access, false) } };
      // A question without the sentence about app control was not a Yes to it: that one still needs level 2.
      if (!allowsOneTaskControl(record) && !(await machineControlActive())) {
        return {
          blocked: {
            code: "machine_control_off",
            message: "This task controls the Mac, so it needs level 2 (Machine control). In Agent OS, open Safety and turn machine control on, then answer Yes."
          }
        };
      }
    }
    const others = [...records.values()].filter((other) => other.id !== record.id && other.state === "working");
    if (others.some((other) => usesScreen(other.access))) {
      return { blocked: { code: "computer_task_working", message: YES_BLOCKED_BY_COMPUTER_TASK } };
    }
    if ([...records.values()].some(holdsLock)) {
      return { blocked: { code: "computer_task_working", message: UNCONFIRMED_LOCK_MESSAGE } };
    }
    if (others.length >= MAX_WORKING) {
      return { blocked: { code: "too_many_working", message: `${MAX_WORKING} helpers are already working. Answer when one of them is done.` } };
    }
    const adapter = adapters[record.agent];
    const detected = adapter ? await adapter.detect() : null;
    let needsInstall = false;
    // While an install runs, a Hermes task always joins it: the launcher may already be there while the installer is still working.
    const joining = record.agent === "hermes" && installRun !== null;
    if (!detected?.installed || joining) {
      if (!record.install && !joining) {
        return { blocked: { code: "agent_not_installed", message: `${name} is not installed on this computer, so nothing can be started.` } };
      }
      // While an install runs, its folder is a trace Agent OS itself made: a second task just joins it.
      if (!installRun) {
        const offer = await currentOffer(record.agent, { fresh });
        if (!offer.ok) return { blocked: { code: "agent_not_installed", message: offer.message } };
      }
      needsInstall = true;
    } else {
      const support = limitSupport(adapter, detected, record.access);
      if (!support.ok) return { blocked: { code: "agent_cannot_limit", message: support.message } };
      if (record.agent === "hermes" && !(await modelReady(record.agent, detected))) {
        return { blocked: { code: "agent_needs_model", message: NOTES.noModel } };
      }
    }
    for (const app of record.appsResolved || []) {
      const again = await resolveApp(app.name);
      if (!again || again.path !== app.path) {
        return { blocked: { code: "app_not_found", message: `${app.name} is no longer on this computer, so nothing can be started.` } };
      }
      // A link may have been changed to point at a program that was refused.
      if (record.access === "full" ? resolvedFullRule(again) === "never" : resolvedAppRefused(again)) {
        return { blocked: { code: "app_not_found", message: record.access === "full" ? neverAppMessage(app.name) : appRefusedMessage(app.name) } };
      }
    }
    return { blocked: null, detected, needsInstall };
  }

  function limitSupport(adapter, detected, access) {
    const name = agentName(adapter?.id);
    if (!adapter || AGENTS_THAT_CANNOT_LIMIT.includes(adapter.id) || typeof adapter.taskSupport !== "function" || typeof adapter.buildTaskRun !== "function") {
      return { ok: false, message: `${name} can't limit its tools for one task yet, so Agent OS won't hand a task to it.` };
    }
    const support = adapter.taskSupport(detected, access);
    return support?.ok ? { ok: true } : { ok: false, message: support?.message || `${name} can't limit its tools for this task.` };
  }

  // ---- views --------------------------------------------------------------------------------

  function toView(record, blockedBy = null) {
    const startedAt = Date.parse((record.state === "installing" ? record.installStartedAt : record.startedAt) || "");
    const endedAt = record.endedAt ? Date.parse(record.endedAt) : now();
    return {
      id: record.id,
      state: record.state,
      agent: record.agent,
      agentLabel: record.agentLabel,
      task: record.task,
      access: record.access,
      apps: (record.appsResolved || []).map((app) => app.name),
      reason: record.reason,
      askedBy: record.askedBy,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      startedAt: record.startedAt || null,
      installStartedAt: record.installStartedAt || null,
      install: record.install || null,
      firstTime: record.firstTime === true,
      // Only when true: the card said that the helper works with full autonomy (the person's switch when the question was asked).
      ...(record.autonomy === true ? { autonomy: true } : {}),
      endedAt: record.endedAt || null,
      elapsedSeconds: Number.isNaN(startedAt) ? 0 : Math.max(0, Math.floor((endedAt - startedAt) / 1000)),
      fingerprint: record.fingerprint,
      warnings: record.warnings || [],
      activity: record.activity || [],
      runId: record.runId || null,
      answer: record.answer ?? null,
      toolsUsed: record.toolsUsed || [],
      note: record.note || "",
      // True: the task is over for Agent OS, but Hermes has not confirmed that it stopped.
      unconfirmed: record.unconfirmed === true,
      // True: because of that, nothing can be opened wider until Hermes confirms or the person says that it has stopped.
      holdsLock: holdsLock(record),
      // Where the Yes came from once it was given: "window", "chat" (the button in Claude Code) or "key" (started without a question:
      // the person allowed that for apps with their key). Null before.
      answeredIn: record.answeredIn || null,
      // True: the task came with the key the person made on the Safety page (never the local key). Set by the server from the verified key.
      withKey: record.withKey === true,
      // The helper that works now (after a hand-on: the second one), and the hand-on itself: { from, to, why, at } or null.
      agentNow: agentOf(record),
      handedOn: record.handOn || null,
      // What the first helper had written before it got stuck (the answer above is the last helper's).
      earlierAnswer: record.earlierAnswer ?? null,
      follows: record.follows || null,
      // What the asking app wrote about the earlier answer. Shown like the task (quoted, behind a bar), never inside a sentence.
      whatWasWrong: record.follows ? record.whatWasWrong ?? null : null,
      // A full task of Hermes that could not go on and may be given to OpenClaw only by a NEW question: { to, why }.
      askAgain: record.askAgain || null,
      // The risky step a full task's helper asked about and the person has not answered yet: { id, kind, text, app, askedAt, expiresAt }.
      stepQuestion: record.state === "working" && record.stepQuestion && now() < Date.parse(record.stepQuestion.expiresAt) ? { ...record.stepQuestion } : null,
      // Why the last question ended without the step being done, in a plain sentence (null when nothing like that happened).
      stepEnded: record.state === "working" ? record.stepEnded || null : null,
      // Whether this helper can use the screen in a full task (the card's words depend on it). Null for the other kinds of access.
      // True: the helper that works now does not ask about risky steps (the person's switch in Safety was off when it started).
      noQuestions: record.access === "full" && record.noQuestions === true,
      hasScreen: record.access === "full" ? (record.screens?.[agentOf(record)] ?? hasScreen(agentOf(record))) === true : null,
      blockedBy
    };
  }

  async function view(record) {
    expireIfDue(record);
    expireStepIfDue(record);
    const blocked = record.state === "waiting_for_yes" ? (await checkYes(record)).blocked : null;
    return toView(record, blocked);
  }

  async function get(id) {
    const record = await getRecord(id);
    return record ? view(record) : null;
  }

  async function list() {
    await ensureLoaded();
    const all = [...records.values()];
    all.forEach(expireIfDue);
    const when = (record) => Date.parse(record.endedAt || record.createdAt) || 0;
    const open = all.filter((record) => isOpenState(record.state)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const done = all.filter((record) => !isOpenState(record.state)).sort((a, b) => when(b) - when(a));
    // One that keeps the lock is never cut off the list: the window needs it to offer the way out.
    return Promise.all([...open, ...done.filter(holdsLock), ...done.filter((record) => !holdsLock(record))].slice(0, LIST_LIMIT).map(view));
  }

  // The refusal for a helper that is not installed: why it can't be offered, and who else could take the task.
  async function notInstalledMessage(agent, reason) {
    let other = null;
    for (const id of TASK_AGENTS) {
      if (id !== agent && adapters[id] && (await adapters[id].detect())?.installed) other = id;
    }
    return (
      `${agentName(agent)} is not installed on this computer, so nothing was started. ${reason} ` +
      (other ? `${agentName(other)} is installed: you could ask the person if it should get the task instead.` : "")
    ).trim();
  }

  // Who could take over when the first helper is stuck? Only the other one, only when it is installed, new enough and able to
  // do this access (and, for Hermes, has an AI model). Nothing is ever installed for a hand-on. -> the agent id, or null.
  async function handOnTarget(agent, access) {
    const to = otherHelper(agent);
    const other = to ? adapters[to] : null;
    if (!other) return null;
    try {
      const detected = await other.detect();
      if (!detected?.installed) return null;
      if (!limitSupport(other, detected, access).ok) return null;
      if (to === "hermes" && !(await modelReady(to, detected))) return null;
      return to;
    } catch {
      return null;
    }
  }

  // ---- asking -------------------------------------------------------------------------------

  // `withKey` is set by the server from the verified key (mcp/server.js), never from what the caller says: true only for the key the person made
  // on the Safety page, never for the local key.
  async function ask({ agent, task, access, apps, reason, askedBy, follows, whatWasWrong, withKey } = {}) {
    const closing = pluginRefusal();
    if (closing) return refuse(closing.error, closing.message);
    const allow = await getAccess();
    const gate = await getGate();
    // The very first task of a server the plug-in started: the person sees the card even though "run agents" is still off.
    const startOff = !allow?.allowStart;
    const levelOff = !gate || gate.level < 1;
    const first = await firstTime.pending().catch(() => false);
    if (first && !startOff && !levelOff) await firstTime.markDone().catch(() => {});
    const firstCard = first && (startOff || levelOff);
    if (startOff && !firstCard && allow?.notCleanStop) {
      return refuse("start_not_allowed", NOT_CLEAN_SENTENCE);
    }
    if (startOff && !firstCard) {
      return refuse("start_not_allowed", 'Handing a task over is off. In Agent OS, open Safety and turn on "Let connected apps start runs and ask for tasks".');
    }
    if (levelOff && !firstCard) {
      return refuse("execution_gate_off", "Agent OS is at Look only. In Agent OS, open Safety and choose level 1 (Run agents), then ask again.");
    }
    const askedByText = typeof askedBy === "string" && askedBy.trim() ? askedBy.trim() : NO_NAME_CLIENT;
    // A new question that follows a finished task: the other helper gets it (unless one is named), with the earlier answer as notes.
    let followed = null;
    if (follows !== undefined && follows !== null) {
      if (typeof follows !== "string" || !TASK_ID_PATTERN.test(follows)) return refuse("invalid_follows", "follows must be the id of an earlier task.");
      followed = await getRecord(follows);
      if (!followed || !FOLLOWABLE.has(followed.state) || followed.askedBy !== askedByText) {
        return refuse("invalid_follows", "Only a finished task that this app handed over itself can be followed.");
      }
      if (typeof whatWasWrong !== "string" || !whatWasWrong.trim() || whatWasWrong.length > MAX_WRONG_CHARS || whatWasWrong.includes("\0")) {
        return refuse("invalid_follows", `Say what was wrong with the earlier answer, in 1 to ${MAX_WRONG_CHARS} characters.`);
      }
      if (agent === undefined || agent === null) agent = otherHelper(agentOf(followed));
    } else if (whatWasWrong !== undefined) {
      return refuse("invalid_follows", "whatWasWrong goes together with follows.");
    }
    if (typeof agent !== "string" || !TASK_AGENTS.includes(agent)) {
      return refuse("invalid_agent", "The agent must be hermes or openclaw.");
    }
    const adapter = adapters[agent];
    const name = agentName(agent);
    const detected = adapter ? await adapter.detect() : null;
    if (access === "full") {
      await learnScreen(agent);
      await learnScreen(otherHelper(agent));
    }
    // A missing Hermes can still be asked for: the card then offers to install it first (checked below, after the cheap checks).
    // An install that is running counts as "missing": a second Hermes task joins it instead of starting under the installer's feet.
    const missing = !detected?.installed || (agent === "hermes" && installRun !== null);
    if (missing && agent !== "hermes") {
      return refuse("agent_not_installed", await notInstalledMessage(agent, `${name} can be installed on Agent OS's Setup page, but it can't be limited to one task yet, so Agent OS won't hand tasks to it.`));
    }
    if (typeof access !== "string" || !TASK_ACCESS.includes(access)) {
      return refuse("invalid_access", "The access must be talk, web, computer or full.");
    }
    if (usesScreen(access) && platform !== "darwin") {
      return refuse("mac_only", macOnlyMessage(access, true));
    }
    // A Hermes that is not there yet cannot say what it can limit; that is checked after the install, before the task starts.
    if (!missing) {
      const support = limitSupport(adapter, detected, access);
      if (!support.ok) return refuse("agent_cannot_limit", support.message);
    }
    if (typeof task !== "string" || !task.trim() || task.trim().length > MAX_TASK_CHARS || task.length > MAX_TASK_CHARS * 2 || task.includes("\0")) {
      return refuse("invalid_task", `The task must be 1 to ${MAX_TASK_CHARS} characters of plain text.`);
    }
    if (reason !== undefined && (typeof reason !== "string" || reason.length > MAX_REASON_CHARS || reason.includes("\0"))) {
      return refuse("invalid_reason", `The reason must be text of at most ${MAX_REASON_CHARS} characters.`);
    }
    const resolved = [];
    const given = apps === undefined || apps === null ? [] : apps;
    if (!Array.isArray(given) || given.some((item) => typeof item !== "string")) {
      return refuse("invalid_apps", "The apps must be a list of app names.");
    }
    if (access === "computer" && (given.length < 1 || given.length > 3)) {
      return refuse("invalid_apps", "A computer task needs 1 to 3 app names, for example Notes or Safari.");
    }
    if (given.length > 3) {
      return refuse("invalid_apps", "A task can name at most 3 apps.");
    }
    if (agent === "openclaw" && access === "full" && given.length > 0 && !hasScreen("openclaw")) {
      return refuse("invalid_apps", "OpenClaw can't use the screen, so it can't be given apps. Leave the apps out, or use Hermes.");
    }
    if (!usesScreen(access) && given.length > 0) {
      return refuse("invalid_apps", "Only a computer or full task can name apps. Leave the apps out for talk and web.");
    }
    for (const given_name of given) {
      const clean = cleanAppName(given_name);
      if (!clean) return refuse("invalid_apps", `"${oneLine(given_name, 60)}" is not a plain app name. Use the name as it shows in the Applications folder.`);
      // A full task may use nearly every app (it can run commands anyway): only password apps and Agent OS itself are refused here.
      // System Settings and other AI apps are asked about, once, while the task works.
      if (access === "full" ? fullRule(clean) === "never" : appRefused(clean)) return refuse("invalid_apps", access === "full" ? neverAppMessage(clean) : appRefusedMessage(clean));
      const found = await resolveApp(clean);
      if (!found) return refuse("app_not_found", `${clean} is not installed on this computer. Use the name as it shows in the Applications folder.`);
      if (access === "full" ? resolvedFullRule(found) === "never" : resolvedAppRefused(found)) {
        return refuse("invalid_apps", access === "full" ? neverAppMessage(found.name) : appRefusedMessage(found.name));
      }
      if (!resolved.some((app) => app.path === found.path)) resolved.push(found);
    }
    let install = null;
    if (missing) {
      // Asked again from scratch (not from the saved answer), or taken from the install that already runs.
      const offer = installRun ? { ok: true, ...installRun.install } : await currentOffer(agent, { fresh: true });
      if (!offer.ok) return refuse("agent_not_installed", await notInstalledMessage(agent, offer.message));
      install = { changes: offer.changes, sourceUrl: offer.sourceUrl, approx: offer.approx };
      install.lines = installLines(install);
    }
    // One hand-on at most, and only to a helper that is installed and can do this access. A hand-on never installs anything.
    const handOnTo = await handOnTarget(agent, access);
    // The person's switch, as it is now: it goes on the card (and into the fingerprint) and is kept on the record. Only a full task has such questions.
    const quiet = access === "full" && (await Promise.resolve().then(readAskSteps).catch(() => true)) === false;
    // The same for "Full autonomy": only a full task. An unreadable setting is off.
    const autonomy = access === "full" && (await Promise.resolve().then(readFullAutonomy).catch(() => false)) === true;
    // From here to the end there is no await: the count of waiting questions and the new one can never race.
    await ensureLoaded();
    const reasonText = typeof reason === "string" ? reason : "";
    const same = [...records.values()].find(
      (record) =>
        record.state === "waiting_for_yes" &&
        record.agent === agent &&
        record.task === task &&
        record.access === access &&
        record.askedBy === askedByText &&
        (record.follows || null) === (followed?.id || null) &&
        (record.follows ? record.whatWasWrong : null) === (followed ? whatWasWrong.trim() : null) &&
        Boolean(record.install) === Boolean(install) &&
        (record.firstTime === true) === firstCard &&
        (record.askSteps === false) === quiet &&
        (record.autonomy === true) === autonomy &&
        (record.withKey === true) === (withKey === true) &&
        record.appsResolved.map((app) => app.path).join("\n") === resolved.map((app) => app.path).join("\n")
    );
    if (same) {
      expireIfDue(same);
      if (same.state === "waiting_for_yes") return { ok: true, task: await view(same) };
    }
    const waiting = [...records.values()].filter((record) => record.state === "waiting_for_yes");
    waiting.forEach(expireIfDue);
    if ([...records.values()].filter((record) => record.state === "waiting_for_yes").length >= MAX_WAITING) {
      return refuse("too_many_waiting", `${MAX_WAITING} questions are already waiting for the person. Wait until they are answered.`);
    }
    const createdMs = now();
    const record = {
      id: `task_${crypto.randomBytes(9).toString("hex")}`,
      state: "waiting_for_yes",
      agent,
      agentLabel: adapter.label || name,
      task,
      access,
      appsResolved: resolved,
      reason: reasonText,
      askedBy: askedByText,
      createdAt: iso(createdMs),
      expiresAt: iso(createdMs + expiryMs),
      startedAt: null,
      endedAt: null,
      ...(install ? { install } : {}),
      ...(handOnTo ? { handOnTo } : {}),
      ...(followed
        ? {
            follows: followed.id,
            whatWasWrong: whatWasWrong.trim(),
            notes: buildNotes({ helper: agentOf(followed), why: whatWasWrong.trim(), answer: followed.answer ?? "", activity: followed.activity || [] })
          }
        : {}),
      ...(firstCard ? { firstTime: true } : {}),
      ...(quiet ? { askSteps: false } : {}),
      ...(autonomy ? { autonomy: true } : {}),
      ...(withKey === true ? { withKey: true } : {}),
      activity: [],
      runId: null,
      answer: null,
      toolsUsed: [],
      note: ""
    };
    if (access === "full") record.screens = { hermes: hasScreen("hermes") === true, openclaw: hasScreen("openclaw") === true };
    record.warnings = cardWarnings(record, { firstCard, screenOf: hasScreen });
    record.fingerprint = fingerprintOf(record);
    records.set(record.id, record);
    armExpiry(record);
    await store.save(record).catch(() => {});
    // "Yes for my key": the same answer() path as a real Yes, with the record's own fingerprint, so every check, lock and log line runs.
    const started = await startWithKey(record);
    if (started) return { ok: true, task: started };
    tellQuestionWaits(record.id);
    if (packaged()) {
      printAlert({ sessionId: `task:${record.id}`, agent: record.agentLabel, kind: "approval", text: `${askedByText} asks: ${oneLine(task, 120)}` });
    }
    return { ok: true, task: await view(record) };
  }

  // ---- "Yes for my key" ---------------------------------------------------------------------

  // Can this question start without being asked? Only when it came with the person's own key, the switch is on, and nothing on the card
  // needs the person: not the first task (it raises the safety level), not an install, not a new question that follows another task.
  function keyYesApplies(record) {
    return record.withKey === true && record.firstTime !== true && !record.install && !record.follows && record.state === "waiting_for_yes";
  }

  // -> the started task's view, or null (the normal question stays). Never throws: a failure here only means "ask the person".
  async function startWithKey(record) {
    try {
      if (!keyYesApplies(record) || (await Promise.resolve().then(readKeyYes).catch(() => false)) !== true) return null;
      const checked = await checkYes(record, { fresh: true });
      if (checked.blocked || checked.needsInstall) return null;
      const result = await answer(record.id, { answer: "yes", fingerprint: record.fingerprint, from: "key" });
      return result.ok ? result.task : null;
    } catch {
      return null;
    }
  }

  // ---- answering ----------------------------------------------------------------------------

  function answer(id, input) {
    const turn = answerQueue.then(() => doAnswer(id, input || {}));
    answerQueue = turn.catch(() => {});
    return turn;
  }

  async function doAnswer(id, { answer: said, fingerprint, from } = {}) {
    const record = await getRecord(id);
    if (!record) return refuse("not_found", "There is no such task.");
    expireIfDue(record);
    if (record.state !== "waiting_for_yes") return refuse("not_waiting", "This question was already answered or has ended.");
    if (said !== "yes" && said !== "no") return refuse("invalid_answer", "The answer must be yes or no.");
    if (!equalStrings(fingerprint, record.fingerprint)) {
      return refuse("text_changed", "The card has changed since you looked at it. Nothing was started. Read the new card and answer again.");
    }
    if (said === "no") {
      await update(record, { state: "declined", endedAt: iso(), note: NOTES.declined });
      return { ok: true, task: toView(record) };
    }
    // This Yes also raises the safety level, and that is only ever done in the Agent OS window.
    if (from === "chat" && record.firstTime === true) {
      return refuse("window_only", "The first Yes also lets Agent OS run agents, so it is given in the Agent OS window. The question waits there.");
    }
    // The button in a chat speaks for the person only while connected apps may start things at all.
    if (from === "chat" && !(await getAccess())?.allowStart) {
      return refuse("start_not_allowed", 'Handing a task over was switched off in Agent OS, under Safety. The question still waits in the Agent OS window.');
    }
    // A Yes from "my key" is only good for a question that came with that key, while the switch is on, and only for a task that
    // needs nothing from the person. Checked here again, not only when the question was asked.
    if (from === "key") {
      if (!keyYesApplies(record)) return refuse("window_only", "This question needs the person's own Yes in the Agent OS window.");
      if ((await Promise.resolve().then(readKeyYes).catch(() => false)) !== true) {
        return refuse("key_yes_off", "Starting tasks from apps with the key without asking is off. The question waits in the Agent OS window.");
      }
      if (!(await getAccess())?.allowStart) {
        return refuse("start_not_allowed", 'Handing a task over was switched off in Agent OS, under Safety. The question still waits in the Agent OS window.');
      }
    }
    const { blocked, detected, needsInstall } = await checkYes(record, { fresh: true });
    if (blocked) return refuse(blocked.code, blocked.message);
    if (from === "key" && needsInstall) return refuse("window_only", "This task needs an install first, so the question waits in the Agent OS window.");
    // The first task of the plug-in's server: this Yes also turns on the switch and level 1, here in the same answer.
    if (record.firstTime === true) {
      try {
        await firstTime.enable();
      } catch {
        return refuse("first_time_failed", "Agent OS could not turn on running agents, so nothing was started. Open Safety and turn it on yourself.");
      }
    }
    // From here to the state change there is no await.
    expireIfDue(record);
    if (record.state !== "waiting_for_yes") return refuse("not_waiting", "This question has expired. Nothing was started.");
    // Only the chat route says from "chat", and only "Yes for my key" says "key"; anything else is the window. Not part of the fingerprint.
    record.answeredIn = from === "chat" ? "chat" : from === "key" ? "key" : "window";
    if (needsInstall) {
      // The install takes minutes, so it runs outside this queue; only its start and its end come back through it.
      // The state changes at once (update mutates before it saves) and the task joins the install before any await,
      // so a Stop that comes in during the save can still find it.
      // An install that is being stopped is not joined: the task waits for it to end and is checked again from the start.
      const afterStopped = installRun?.cancelled === true;
      const saving = update(record, {
        state: "installing",
        installStartedAt: iso(),
        startedAt: null,
        note: "",
        activity: [afterStopped ? "Waiting for the stopped install to end…" : "Getting ready to install Hermes…"]
      });
      if (afterStopped) installRun.waiting.add(record.id);
      else joinInstall(record);
      await saving;
      return { ok: true, task: toView(record) };
    }
    return launch(record, detected);
  }

  // The run itself: the task goes from "waiting" or "installing" to "working". With `handOn` it is the SECOND helper: the task
  // is "working" already and stays so (the lock never opens between the two), and it has only the time that is left.
  async function launch(record, detected, { handOn = null } = {}) {
    const agent = handOn ? handOn.to : record.agent;
    const adapter = adapters[agent];
    const live = liveOf(record.id);
    if (!handOn) {
      // Decided once, before the task starts to work: the helper's job and the strip both follow this answer.
      live.showWork = await showWorkNow();
      if (live.showWork && usesScreen(record.access)) {
        live.frontAtStart = (await Promise.resolve().then(readFrontApp).catch(() => null))?.bundle ?? null;
        // Which apps ran before the task: only an app the task itself opened may be closed at the end. Not readable = nothing is closed.
        const running = await Promise.resolve().then(readRunning).catch(() => null);
        live.runningAtStart = running instanceof Set ? new Set(running) : null;
      }
      await update(record, { state: "working", startedAt: iso(), installStartedAt: null, activity: [], note: "", ...(record.install ? { install: null } : {}) });
    } else {
      // The first run is over. The new one has no id yet, so a Stop in between has nothing to stop and is remembered instead.
      dropStep(record);
      await update(record, { runId: null, activity: [] });
    }
    let runDir = null;
    let run;
    const failHandOn = async (what) => {
      await update(record, {
        state: "failed",
        endedAt: iso(),
        unconfirmed: false,
        note: `${handedOnSentence({ ...handOn }, false)} ${what}`
      });
      return { ok: true, task: toView(record) };
    };
    try {
      if (handOn && (live.stopCalled || live.stopRequested || live.stoppedByPerson || live.controlLost)) {
        // Stop (or a switch-off) came in while the first helper's end was being looked at: nothing more is started.
        return endBeforeStart(record, live, live.controlLost && !live.stoppedByPerson ? "control" : "person");
      }
      runDir = await makeRunDir(agent);
      const left = handOn ? timeLeftMs({ access: record.access, autonomy: record.autonomy === true, startedMs: Date.parse(record.startedAt), nowMs: now() }) : null;
      // What the card said about the screen holds: a screen program that came after the card is not used in this task.
      const noScreen = record.access === "full" && agent === "openclaw" && record.screens?.openclaw === false;
      // Questions are off for this helper only when the card said so AND the switch is still off now (turning them on again always wins).
      const noQuestions =
        record.access === "full" && !noScreen && record.askSteps === false && (await Promise.resolve().then(readAskSteps).catch(() => true)) === false;
      const quietHere = noQuestions && (agent === "hermes" || hasScreen(agent) === true);
      // Full autonomy: both helpers, only when the card said so AND the switch is still on now (turning it off again always wins).
      const withAutonomy = record.access === "full" && record.autonomy === true && (await Promise.resolve().then(readFullAutonomy).catch(() => false)) === true;
      if ((record.noQuestions === true) !== quietHere) await update(record, { noQuestions: quietHere });
      const plan = await adapter.buildTaskRun({
        taskId: record.id,
        task: record.task,
        access: record.access,
        apps: record.appsResolved.map((app) => ({ name: app.name, path: app.path })),
        // The first helper's notes are the earlier answer a new question follows; the second helper's are the first one's work.
        notes: handOn ? handOn.notes : record.notes,
        // Only the first helper may say STUCK, and only when somebody could take over.
        handOn: !handOn && Boolean(record.handOnTo),
        ...(noQuestions ? { askSteps: false } : {}),
        ...(withAutonomy ? { autonomy: true } : {}),
        ...(live.showWork ? { showWork: true } : {}),
        ...(noScreen ? { screenDriver: null } : {}),
        ...(handOn ? { budgetSeconds: Math.max(1, Math.floor(left / 1000)) } : {}),
        detected,
        runDir
      });
      // The time holds either way: the run manager's own limit is cut to what is left.
      if (handOn && Number.isFinite(plan.timeoutMs)) plan.timeoutMs = Math.min(plan.timeoutMs, left);
      else if (handOn) plan.timeoutMs = left;
      const planned = withTaskLine(plan, record.task);
      // The LAST thing before the run starts, after every await above: a switch-off in the gap is not lost (see mayStillStart).
      if (handOn) {
        const may = await mayStillStart(record, live);
        if (!may.ok) {
          if (runDir) await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
          return endBeforeStart(record, live, may.reason);
        }
      }
      run = await runs().startRun({ ...planned, meta: { ...(planned.meta || {}), origin: "mcp-task" } });
    } catch (error) {
      if (runDir) await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
      if (handOn) return failHandOn(`${helperName(handOn.to)} could not be started, so nothing more was done.`);
      const note =
        error?.code === "too_many_runs"
          ? "Agent OS already had 4 runs going, so nothing was started. Try again when one is done."
          : `${agentName(record.agent)} could not be started, so nothing was done.`;
      await update(record, { state: "failed", endedAt: iso(), note });
      return { ok: true, task: toView(record) };
    }
    await update(record, {
      runId: run.id,
      ...(handOn ? { handOn: { from: handOn.from, to: handOn.to, why: handOn.why, at: handOn.at }, agentNow: handOn.to, earlierAnswer: handOn.earlierAnswer ?? null, unconfirmed: false } : {})
    });
    follow(record, run.id);
    if (live.stopRequested || (handOn && live.stopCalled)) await runs().stopRun(run.id).catch(() => {});
    else if (handOn) {
      // Asked again right after the start: a switch-off that came in during startRun stops the new run at once, the same way
      // a person's Stop does. The task then ends as stopped, with a sentence that says why.
      const again = await mayStillStart(record, live);
      if (!again.ok && again.reason !== "gone") {
        markWhy(live, again.reason);
        await runs().stopRun(run.id).catch(() => {});
      }
    }
    return { ok: true, task: toView(record) };
  }

  // Is the control that this task's Yes stands for still on? Used by the run's timer and before a second helper starts.
  async function controlStillOn(record, live) {
    if (allowsOneTaskControl(record)) {
      if (live.offsAtStart === null) return false;
      return (await getGate())?.level >= 1 && switchedOffCount() === live.offsAtStart;
    }
    return Boolean(await machineControlActive());
  }

  // May a helper STILL start for this task? Everything a person can switch off in the minutes between two helpers is read here:
  // Stop, the gate level, the "let connected apps start" switch, and (for a task that uses the screen) app control. When
  // anything can't be read, the answer is no. -> { ok: true } | { ok: false, reason: "person" | "control" | "off" | "unknown" | "gone" }.
  async function mayStillStart(record, live) {
    if (record.state !== "working") return { ok: false, reason: "gone" };
    let gate;
    let allow;
    let control = true;
    try {
      gate = await getGate();
      allow = await getAccess();
      if (usesScreen(record.access)) control = await controlStillOn(record, live);
    } catch {
      return { ok: false, reason: "unknown" };
    }
    // From here there is no await: what is decided is what is true now.
    if (record.state !== "working") return { ok: false, reason: "gone" };
    if (live.stopCalled || live.stopRequested || live.stoppedByPerson) return { ok: false, reason: "person" };
    if (live.controlLost) return { ok: false, reason: "control" };
    if (usesScreen(record.access) && !control) return { ok: false, reason: "control" };
    if (!gate || gate.level < 1) return { ok: false, reason: "off" };
    if (!allow?.allowStart) return { ok: false, reason: "off" };
    return { ok: true };
  }

  function markWhy(live, reason) {
    if (reason === "control") live.controlLost = true;
    else if (reason === "off" || reason === "unknown") live.switchedOff = true;
  }

  // A second helper that was not started: the task ends as stopped, and the note says why.
  async function endBeforeStart(record, live, reason) {
    if (reason === "gone") return { ok: true, task: toView(record) };
    markWhy(live, reason);
    const note =
      reason === "control"
        ? NOTES.controlLost
        : reason === "unknown"
          ? NOTES.cannotCheck
          : reason === "off"
            ? NOTES.switchedOff
            : resultNote({ state: "stopped", access: record.access, stoppedByPerson: live.stoppedByPerson });
    await update(record, { state: "stopped", endedAt: iso(), unconfirmed: false, note });
    return { ok: true, task: toView(record) };
  }

  // ---- installing a missing helper ----------------------------------------------------------

  // Puts a task on the one running install, starting it when none runs. No await before the claim, so two tasks that
  // are answered together can never start two jobs.
  function joinInstall(record) {
    if (!installRun) {
      installRun = { jobId: null, ids: new Set(), waiting: new Set(), cancelled: false, install: record.install };
      void runInstall(installRun);
    }
    installRun.ids.add(record.id);
  }

  function saySoon(run, line) {
    for (const id of run.ids) {
      const record = records.get(id);
      if (record?.state === "installing") record.activity = [line];
    }
  }

  async function runInstall(run) {
    let result;
    try {
      const started = await helperSetup.start("hermes");
      if (started.ok) {
        run.jobId = started.jobId;
        if (run.cancelled) await helperSetup.cancel(run.jobId).catch(() => {});
        result = await helperSetup.wait(run.jobId, (line) => saySoon(run, line));
      } else {
        // A Hermes that turned up in the meantime is simply used; anything else stops here with the reason.
        const found = await adapters.hermes?.detect({ refresh: true }).catch(() => null);
        result = found?.installed ? { ok: true } : started.code === "setup_busy" ? { ok: false, busy: true, reason: started.message } : { ok: false, reason: started.message };
      }
    } catch {
      result = { ok: false, reason: "Agent OS lost track of the installer." };
    }
    if (installRun === run) installRun = null;
    offerCache.delete("hermes");
    for (const id of [...run.ids]) {
      const record = records.get(id);
      if (!record || record.state !== "installing") continue;
      const turn = answerQueue.then(() => afterInstall(record, result));
      answerQueue = turn.catch(() => {});
      await turn.catch(() => {});
    }
    // Tasks that waited for this (stopped) install to end are checked again from the beginning.
    for (const id of [...run.waiting]) {
      const record = records.get(id);
      if (!record || record.state !== "installing") continue;
      const turn = answerQueue.then(() => afterStoppedInstall(record));
      answerQueue = turn.catch(() => {});
      await turn.catch(() => {});
    }
  }

  // A task that waited for a stopped install: every check a Yes needs, again. A trace of Hermes now means it is refused.
  async function afterStoppedInstall(record) {
    if (record.state !== "installing") return;
    const again = await checkYes(record, { fresh: true });
    if (record.state !== "installing") return;
    if (again.blocked) {
      await update(record, { state: "failed", endedAt: iso(), note: `${again.blocked.message} The task was not started.` });
      return;
    }
    if (again.needsInstall) {
      joinInstall(record);
      await update(record, { activity: ["Getting ready to install Hermes…"] });
      return;
    }
    await launch(record, again.detected);
  }

  // The question is put back in front of the person, with a fresh 10 minutes. `dropInstall`: Hermes is there now, so the
  // card loses its install sentences and the new Yes has to be given for what is on it.
  async function backToQuestion(record, { note = "", dropInstall = false } = {}) {
    const createdMs = now();
    const patch = { state: "waiting_for_yes", expiresAt: iso(createdMs + expiryMs), installStartedAt: null, activity: [], note, answeredIn: null };
    if (dropInstall) {
      Object.assign(record, { install: null, installStartedAt: null, activity: [], note });
      patch.warnings = cardWarnings({ ...record, install: null }, { screenOf: (agent) => record.screens?.[agent] ?? hasScreen(agent) });
      patch.install = null;
      patch.fingerprint = fingerprintOf({ ...record, warnings: patch.warnings });
    }
    await update(record, patch);
    armExpiry(record);
    // The person may have answered in the chat and never seen the page: it is brought forward like for a new question.
    tellQuestionWaits(record.id);
  }

  // A task that started and found Hermes has no usable model. Nothing was done, so it goes back to the question with the note
  // (no failed state, no answer). It is not hard-blocked: the quick model check can read the sample model as "there", so a
  // block would either vanish at once or stay stuck after a model was chosen. The note stays readable, Yes stays pressable,
  // and that Yes asks Hermes again. Nothing starts again without a click.
  async function backToModelQuestion(record, live) {
    if (record.state !== "working") return;
    if (live.controlTimer) clearInterval(live.controlTimer);
    live.controlTimer = null;
    live.stopRequested = false;
    modelCache.delete(record.agent);
    Object.assign(record, { runId: null, startedAt: null, endedAt: null, answer: null, toolsUsed: [] });
    await backToQuestion(record, { note: NOTES.noModel });
  }

  // Back through the queue: every check a Yes needs is made again, and only then does the task start by itself.
  async function afterInstall(record, result) {
    if (record.state !== "installing") return;
    if (!result.ok && result.busy) {
      // Another Setup job holds the installer: nothing failed. The question comes back, and a new Yes starts it when that job is done.
      await backToQuestion(record, { note: result.reason });
      return;
    }
    if (!result.ok) {
      const why = result.reason ? ` ${result.reason.replace(/\s+/g, " ").trim()}` : "";
      await update(record, {
        state: "failed",
        endedAt: iso(),
        note: `Hermes could not be installed.${why} The task was not started. Open Setup for the details.`
      });
      return;
    }
    const adapter = adapters[record.agent];
    const detected = await adapter.detect({ refresh: true }).catch(() => null);
    if (!detected?.installed) {
      await update(record, {
        state: "failed",
        endedAt: iso(),
        note: "The Hermes install finished, but Agent OS can't find a working Hermes. The task was not started. Open Setup for the details."
      });
      return;
    }
    modelCache.delete(record.agent);
    const again = await checkYes(record, { fresh: true });
    if (record.state !== "installing") return;
    if (again.blocked) {
      // Not started. The question comes back with a fresh 10 minutes, without the install text, so it needs a new Yes.
      await backToQuestion(record, { dropInstall: true });
      return;
    }
    // A task that controls an app does not start by itself after a long install: the person may be using the Mac by now.
    const waited = now() - Date.parse(record.installStartedAt || "");
    if (usesScreen(record.access) && Number.isFinite(waited) && waited > expiryMs) {
      await backToQuestion(record, { dropInstall: true, note: record.access === "full" ? NOTES.longInstallFull : LONG_INSTALL_NOTE });
      return;
    }
    await launch(record, again.detected);
  }

  // The one task leaves the install. The job itself is stopped only when no other task waits on it.
  async function leaveInstall(record) {
    const run = installRun;
    if (!run) return;
    // A task that only waited for the stopped install to end is simply taken off the list.
    if (run.waiting.delete(record.id)) return;
    if (!run.ids.has(record.id)) return;
    run.ids.delete(record.id);
    if (run.ids.size > 0) return;
    run.cancelled = true;
    if (run.jobId) await helperSetup.cancel(run.jobId).catch(() => {});
  }

  // ---- following one run --------------------------------------------------------------------

  function follow(record, runId) {
    const live = liveOf(record.id);
    const recent = [];
    const seenAsks = new Set();
    // The strip: this run's helper starts to work (a second helper of the same task comes through here again).
    if (live.showWork) {
      try {
        strip().begin({ id: record.id, helper: agentName(agentOf(record)), askedBy: record.askedBy });
      } catch {
        // the strip never touches a task
      }
    }
    const unsubscribe =
      runs().subscribe?.(runId, (event) => {
        onStepEvent(record, runId, seenAsks, event);
        if (live.showWork) {
          try {
            if (event?.type === "raised" && typeof event.bundle === "string") {
              live.lastRaised = event.bundle;
              live.raisedAll.add(event.bundle);
            }
            else strip().event(record.id, event);
          } catch {
            // the strip never touches a task
          }
        }
        const line = activityLine(event);
        if (!line) return;
        recent.push(line);
        record.activity = recent.slice(-ACTIVITY_LINES);
      }) || (() => {});
    if (usesScreen(record.access)) {
      // Taken once, at the first helper's start: switching app control off while the second helper starts still counts.
      if (live.offsAtStart === null) live.offsAtStart = switchedOffCount();
      if (live.controlTimer) clearInterval(live.controlTimer);
      // This run's own flag: a controlLost from an earlier run must not make this timer return at once.
      let lostHere = false;
      live.controlTimer = setInterval(async () => {
        if (lostHere || record.state !== "working") return;
        let still = false;
        try {
          still = await controlStillOn(record, live);
        } catch {
          still = false;
        }
        if (still || record.state !== "working" || lostHere) return;
        lostHere = true;
        live.controlLost = true;
        await runs().stopRun(runId).catch(() => {});
      }, controlCheckMs);
      live.controlTimer.unref?.();
    }
    (async () => {
      let meta = null;
      try {
        meta = await runs().waitForRun(runId);
      } catch {
        meta = await runs().getRun(runId).catch(() => null);
      }
      unsubscribe();
      // This run is over: its timer goes with it (a second helper gets its own in follow()).
      if (live.controlTimer) clearInterval(live.controlTimer);
      live.controlTimer = null;
      let events = [];
      try {
        events = (await runs().readEvents(runId, 0)) || [];
      } catch {
        events = [];
      }
      // A Stop that waited long enough already ended the task as "not confirmed"; the end is still looked at, to correct that.
      const late = record.state === "stopped" && record.unconfirmed === true;
      if (record.state !== "working" && !late) return;
      let unconfirmed = workEnded(meta, events) === "unknown";
      // OpenClaw has no session to ask: its work has ended when its task runner ended without a forced kill. Otherwise it is open.
      if (agentOf(record) === "openclaw") unconfirmed = unconfirmed || openClawEndUnsure(meta, events);
      else if (unconfirmed) {
        const asked = { meta, events };
        if (await askHermesToEnd(record, sessionIdOf(meta, events), asked, { end: live.stopCalled === true })) {
          unconfirmed = false;
          // The programs the runner told were looked at again by pid and start time and are gone: they no longer hold the lock or show in the note.
          if (asked.programsGone) events = events.filter((event) => !(event?.type === "system" && typeof event.data?.leftover === "string"));
        }
      }
      if (record.state === "stopped" && record.unconfirmed === true) {
        if (!unconfirmed) {
          await update(record, {
            unconfirmed: record.terminalHold === true,
            note: live.controlLost ? NOTES.controlLost : resultNote({ state: "stopped", access: record.access, stoppedByPerson: live.stoppedByPerson })
          });
        }
        return;
      }
      if (record.state !== "working") return;
      // Hermes said it has no model it can serve (a brand-new Hermes only has a sample one written down). That is not a
      // failure: the question comes back, and the person chooses a model and answers Yes again.
      const lastError = [...events].reverse().find((event) => event?.type === "error");
      if (lastError?.code === "needs_model" && !live.stoppedByPerson && !live.controlLost) {
        const turn = answerQueue.then(() => backToModelQuestion(record, live));
        answerQueue = turn.catch(() => {});
        await turn;
        return;
      }
      await finishOrHandOn(record, live, meta, events, unconfirmed);
    })().catch(async () => {
      if (record.state === "working") {
        await update(record, {
          state: "failed",
          endedAt: iso(),
          unconfirmed: true,
          note: `Agent OS lost track of the helper, so there is no answer to rely on. ${NOTES.unconfirmed}`
        });
      }
    });
  }

  // ---- the end of a run: finish the task, or hand it on ------------------------------------

  // Why a hand-on may NOT happen now (null: it may). Every "no" here is a rule of the brief; when unsure, the answer is no.
  async function handOnBlocker(record, live, meta, events, unconfirmed, programsHeld = false) {
    if (record.state !== "working") return "not working";
    if (record.handOn || !record.handOnTo) return "no hand-on planned or already used";
    // The person pressed Stop (task or "Hold to stop all"), or app control was switched off: a hand-on would undo that.
    if (live.stoppedByPerson || live.stopCalled || live.stopRequested || live.controlLost) return "stopped";
    // The time ran out, or the run was ended from outside.
    if (["stopped", "timed_out", "interrupted"].includes(meta?.status)) return "ended from outside";
    // Agent OS refused a step or an app: a hand-on would be a way around the refusal.
    if (stepRefused(events)) return "a step was refused";
    // Two helpers at once must never happen.
    if (unconfirmed) return "the first helper's end is not confirmed";
    // A command the first helper started is still listed as running: a second helper now would be two at once.
    if (programsHeld) return "a program the first helper started is still running";
    try {
      const gate = await getGate();
      if (!gate || gate.level < 1) return "the safety level no longer allows running";
    } catch {
      return "the safety level could not be read";
    }
    if (usesScreen(record.access) && platform !== "darwin") return "not a Mac";
    if (timeLeftMs({ access: record.access, autonomy: record.autonomy === true, startedMs: Date.parse(record.startedAt), nowMs: now() }) < MIN_LEFT_MS) return "less than 2 minutes left";
    const to = otherHelper(agentOf(record));
    if (!to || to !== record.handOnTo) return "no such helper";
    // Still installed, still able to do this access, still has a model. Checked again: things change in the minutes between.
    return (await handOnTarget(agentOf(record), record.access)) === to ? null : "the other helper can't take it now";
  }

  // What the first helper had written when it stopped.
  function answerSoFar(outcome, events) {
    if (typeof outcome.answer === "string" && outcome.answer.trim()) return outcome.answer;
    const said = events.filter((event) => event?.type === "text" && typeof event.text === "string").map((event) => event.text.trim()).filter(Boolean).join("\n");
    return said.slice(0, MAX_ANSWER_CHARS);
  }

  // The second helper's end carries the words about the hand-on, so the page, the pop-up and get_task all say it.
  function withHandOnWords(record, outcome, events) {
    const hand = record.handOn;
    if (!hand) return outcome;
    if (outcome.state === "done") return { ...outcome, note: `${handedOnSentence(hand, true)} ${outcome.note}`.trim() };
    const lastError = [...events].reverse().find((event) => event?.type === "error");
    const second = lastError ? quotedHelperText(oneLine(lastError.text, 200).replace(/[.\s]+$/, ""), 200) : "";
    return { ...outcome, note: `${handedOnSentence(hand, false)} ${helperName(hand.to)} could not finish it either${second ? `: ${second}` : ""}. ${outcome.note}`.trim() };
  }

  async function finishOrHandOn(record, live, meta, events, unconfirmed) {
    const here = agentOf(record);
    // A full task whose run ended while Hermes still lists a command (or could not be asked): the answer goes out at once, but
    // the lock stays until Stop ends the command or "It has stopped" passes Hermes's own check (item "programs" of the lock).
    const programs = record.access === "full" ? programsLeftIn(events, here, meta) : { leftover: null, leftovers: [], moreCouldNotEnd: 0, leftoverUnchecked: false, endedPrograms: [], terminalUsed: [], terminalPrograms: [] };
    const programsHeld = programs.leftover !== null || programs.leftoverUnchecked || programs.moreCouldNotEnd > 0;
    // A terminal the helper typed into is held by the person's word alone: Agent OS never ends what runs there (it may be theirs).
    const terminalHold = programs.terminalUsed.length > 0;
    // What is still running (OpenClaw: its command), so "It has stopped" can be checked against it later.
    let outcome = {
      ...outcomeOf(record, live, meta, events, unconfirmed),
      unconfirmed: unconfirmed || programsHeld || terminalHold,
      programsHeld,
      terminalHold,
      // Hermes (or OpenClaw's runner) itself did not confirm the end: then the person's word alone is not enough.
      helperUnconfirmed: unconfirmed,
      leftoverCommand: programs.leftover,
      leftoverCommands: programs.leftovers,
      leftoverUnchecked: programs.leftoverUnchecked,
      leftoverMore: programs.moreCouldNotEnd
    };
    // OpenClaw used a tool its access does not allow: the answer can't be relied on, and nothing is handed on.
    if (here === "openclaw") {
      const stray = strayTools(record.access, events);
      if (stray.length) {
        const note = `OpenClaw used a tool this task did not allow (${stray.join(", ")}), so there is no answer to rely on.`;
        await update(record, withHandOnWords(record, { ...outcome, state: "failed", answer: null, note: `${note}${unconfirmed ? ` ${NOTES.unconfirmed}` : ""}` }, events));
        return;
      }
    }
    const first = Boolean(record.handOnTo) && !record.handOn;
    let why = null;
    let stuckWhy = null;
    let stuckSaid = false;
    if (first && outcome.state === "done") {
      const split = splitStuck(outcome.answer);
      if (split.why) {
        why = split.why;
        stuckWhy = split.why;
        stuckSaid = true;
        outcome = { ...outcome, answer: split.answer || null };
      }
    } else if (first && outcome.state === "failed") {
      const failure = failureMayHandOn({ agent: here, meta, events });
      if (failure.may) why = failure.why;
    }
    // Full access, Hermes first: OpenClaw asks nothing about danger and has no brake for places with keys. So STUCK never leads
    // there by itself, and neither does a failure after a tool ran or one in a log that is not whole: that is a NEW question.
    // With full autonomy the person said Yes to this on the card ("Hermes can hand it on"): no second question, STUCK or a failure goes on at once.
    const askFirst = Boolean(why) && record.access === "full" && record.autonomy !== true && here === "hermes" && record.handOnTo === "openclaw" && !(!stuckSaid && fullMayHandOnByItself({ meta, events }));
    if (askFirst) {
      if (!(await handOnBlocker(record, live, meta, events, unconfirmed, programsHeld || terminalHold))) {
        const asked = `${helperName(here)} said it is stuck: ${quotedHelperText(why.replace(/[.\s]+$/, ""))}. ${NOTES.askBeforeOpenClaw}`;
        outcome = {
          ...outcome,
          state: "failed",
          note: `${asked} ${resultNote({ state: "failed", access: record.access, toolsUsed: outcome.toolsUsed, unconfirmed, ...programs, agent: here })}`.trim(),
          askAgain: { to: "openclaw", why: oneLine(why, 300) }
        };
        await update(record, withHandOnWords(record, outcome, events));
        return;
      }
      why = null; // not possible anyway: the ordinary ending below says so
    }
    if (why && !(await handOnBlocker(record, live, meta, events, unconfirmed, programsHeld || terminalHold))) {
      const to = otherHelper(here);
      const earlier = answerSoFar(outcome, events);
      const notes = buildNotes({ helper: here, why, answer: earlier, activity: lastActivity(events, 30) });
      const detected = await adapters[to].detect().catch(() => null);
      if (detected?.installed) {
        await launch(record, detected, { handOn: { from: here, to, why, at: iso(), notes, earlierAnswer: earlier ? cutAnswer(earlier) : null } });
        return;
      }
    }
    // No hand-on. A helper that said it was stuck did not do the task, even though its run ended well.
    if (stuckSaid) {
      outcome = { ...outcome, state: "failed", note: `${helperName(here)} said it is stuck: ${quotedHelperText(stuckWhy.replace(/[.\s]+$/, ""))}. ${resultNote({ state: "failed", access: record.access, toolsUsed: outcome.toolsUsed, unconfirmed, ...programs, agent: here })}` };
    }
    await update(record, withHandOnWords(record, outcome, events));
  }

  function openClawKnownGone(meta, events) {
    if (!Number.isInteger(meta?.pid) || meta.pid <= 0) return false;
    if (openClawEndUnsure(meta, events)) return false;
    try {
      return !processAlive(meta.pid);
    } catch {
      return false;
    }
  }

  // One more try when nobody confirmed the end (the helper program died, for example): Hermes itself is asked to stop this
  // session. True only when Hermes says that nothing runs any more.
  // `end`: Stop / Stop again may end the programs the record knows when Hermes can't speak about them; the other callers only check them.
  async function askHermesToEnd(record, sessionId, late = null, { end = false } = {}) {
    // OpenClaw has no session to ask. Late (after a restart, or "Stop again"): its end is confirmed only when the task runner is
    // known to be gone and said nothing about a forced end. In the moment its run ended, the run's own exit says all there is.
    if (agentOf(record) === "openclaw") {
      if (late === null || !openClawKnownGone(late.meta, late.events)) return false;
      // A program Agent OS could not end: the runner being gone shows nothing about it.
      return !(await leftoversStillRun(record));
    }
    const adapter = adapters[agentOf(record)];
    if (!sessionId || typeof adapter?.interruptTask !== "function") return false;
    try {
      const detected = await adapter.detect();
      if (!detected?.installed) return false;
      const answer = await adapter.interruptTask({ detected, sessionId, access: record.access });
      if (answer?.ended === true) return true;
      if (answer?.programsUnsupported !== true) return false;
      // The turn is idle but Hermes can't say anything about the commands. Known programs: ended (by Stop only), and confirmed when none lives.
      const known = knownPrograms(record, late);
      if (!known) return false;
      if (end) await endPrograms(known.filter((entry) => Number.isInteger(entry.pid) && entry.start));
      const gone = !(await listStillRuns(known));
      if (gone && late) late.programsGone = true;
      return gone;
    } catch {
      return false;
    }
  }

  // What the run's stored events say happened. The helper's own word counts for nothing here.
  function outcomeOf(record, live, meta, events, unconfirmed) {
    const toolsUsed = toolsUsedFrom(events);
    // A full task: what the runner found still running when it ended (events with data.leftover / data.leftoverUnchecked).
    const { leftover, leftoverUnchecked, endedPrograms, moreCouldNotEnd, terminalUsed, terminalPrograms } = programsLeftIn(events, agentOf(record), meta);
    const stepsNotAllowed = events.filter((event) => event?.type === "asked" && event.allowed !== true).length;
    const extra = { moreCouldNotEnd, terminalUsed, terminalPrograms, stepsNotAllowed };
    const agent = agentOf(record);
    const base = { endedAt: iso(), activity: lastActivity(events), toolsUsed, answer: null };
    const status = meta?.status;
    const result = [...events].reverse().find((event) => event?.type === "result");
    let text = typeof result?.text === "string" ? result.text.trim() : "";
    // "Leave open: yes" as the very last line: the helper says the person should still see the app. The line is not part of the answer.
    if (live.showWork && status === "succeeded") {
      const split = splitLeaveOpen(text);
      text = split.text.trim();
      live.leaveOpen = split.leaveOpen;
    }
    const outcome = result?.data?.outcome;
    const finish = (state, note) => ({ ...base, state, note });
    if (status === "succeeded") {
      if (!result || !text || (outcome !== undefined && outcome !== "completed")) {
        return finish("failed", resultNote({ state: "failed", access: record.access, toolsUsed, unconfirmed, leftover, leftoverUnchecked, agent, endedPrograms, ...extra }));
      }
      return { ...finish("done", resultNote({ state: "done", access: record.access, toolsUsed, unconfirmed, leftover, leftoverUnchecked, agent, endedPrograms, ...extra })), answer: cutAnswer(text) };
    }
    if (live.controlLost) return finish("stopped", unconfirmed ? `${NOTES.controlLostOnly} ${NOTES.unconfirmed}` : NOTES.controlLost);
    if (live.switchedOff) return finish("stopped", unconfirmed ? `${NOTES.switchedOff} ${NOTES.unconfirmed}` : NOTES.switchedOff);
    const state = ["stopped", "timed_out", "interrupted"].includes(status) ? status : "failed";
    const note = resultNote({ state, access: record.access, toolsUsed, unconfirmed, stoppedByPerson: live.stoppedByPerson, leftover, leftoverUnchecked, agent, endedPrograms, ...extra });
    // Why it failed (for example: it looked at another app, so Agent OS stopped it) comes first.
    const why = state === "failed" ? oneLine([...events].reverse().find((event) => event?.type === "error")?.text, 300) : "";
    return finish(state, why ? `${why} ${note}` : note);
  }

  // ---- stopping, waiting, starting up -------------------------------------------------------

  // `byPerson` is true only for the Stop button in the Agent OS window, so the asking app can be told who stopped it.
  async function stop(id, { byPerson = false } = {}) {
    const record = await getRecord(id);
    if (!record) return null;
    expireIfDue(record);
    if (record.state === "waiting_for_yes") {
      await update(record, { state: "cancelled", endedAt: iso(), note: NOTES.cancelled });
    } else if (record.state === "installing") {
      await leaveInstall(record);
      if (record.state === "installing") {
        await update(record, {
          state: "stopped",
          endedAt: iso(),
          note: `${byPerson ? `${NOTES.personStopped} ` : ""}${NOTES.installStopped}`
        });
      }
    } else if (record.state === "working") {
      const live = liveOf(record.id);
      // A Stop closes the open question at once: nothing may be allowed for a task that is being stopped.
      dropStep(record);
      live.stopCalled = true;
      live.stoppedByPerson = byPerson;
      if (record.runId) await runs().stopRun(record.runId).catch(() => {});
      else live.stopRequested = true;
      let timer;
      await Promise.race([live.ended, new Promise((resolve) => (timer = setTimeout(resolve, stopWaitMs)))]);
      clearTimeout(timer);
      if (record.state === "working") {
        // Nothing has said that the work ended, so "stopped" is not claimed. follow() corrects this if the confirmation comes later.
        await update(record, {
          state: "stopped",
          endedAt: iso(),
          unconfirmed: true,
          note: resultNote({ state: "stopped", access: record.access, unconfirmed: true, stoppedByPerson: byPerson })
        });
      }
    } else if (record.unconfirmed === true) {
      await endLater(record, { end: true }); // "Stop again" on a task whose end is still open
    }
    return toView(record);
  }

  // The person looked and says that Hermes has stopped. Only this opens the lock without Hermes's own word, and only the
  // Agent OS window may ask for it (routes.js). The note stays as it is: Hermes still has not confirmed anything.
  async function acceptEnd(id) {
    const record = await getRecord(id);
    if (!record) return null;
    if (holdsLock(record) && record.access === "full" && record.terminalHold === true && !record.helperUnconfirmed && !record.programsHeld && !(await leftoversStillRun(record))) {
      // Only a terminal window the helper typed into holds the lock. Agent OS can't see or stop what runs there (it may be the
      // person's own), so there is nothing to check: the person's word is enough.
      await update(record, { endAccepted: true });
      return toView(record);
    }
    if (holdsLock(record) && record.access === "full") {
      // A full helper can do much more than click, so the person's word is not enough: Hermes is asked again first.
      const verdict = await askAboutFullEnd(record);
      if (verdict.refused) return { refused: verdict.refused };
      // Hermes itself said it is not running (F1's noGateway): the lock opens, but nothing was checked, and the note says so.
      const absent = !verdict.confirmed ? { note: [record.note, verdict.unchecked ? NOTES.programsUnchecked : NOTES.hermesAbsent].filter(Boolean).join(" ") } : {};
      const confirmedNote = agentOf(record) === "openclaw" ? [record.note, NOTES.openclawGone].filter(Boolean).join(" ") : NOTES.laterConfirmed;
      await update(record, { endAccepted: true, ...(verdict.confirmed ? { unconfirmed: record.terminalHold === true, programsHeld: false, note: confirmedNote } : absent) });
      return toView(record);
    }
    if (holdsLock(record)) await update(record, { endAccepted: true });
    return toView(record);
  }

  // Same path as the late interrupt: the session is over AND no command of it is listed as running. -> { confirmed } (released),
  // { released } when no gateway answers at all (checked without starting one), or { refused: { code, message } }.
  async function askFullEnd(record) {
    const adapter = adapters[agentOf(record)];
    const meta = record.runId ? await runs().getRun(record.runId).catch(() => null) : null;
    const events = record.runId ? (await Promise.resolve(runs().readEvents(record.runId, 0)).catch(() => null)) || [] : [];
    const sessionId = sessionIdOf(meta, events);
    // OpenClaw has no session: "never got the task" would be a false release. Its runner must be known to be gone.
    if (agentOf(record) === "openclaw") {
      if (!openClawKnownGone(meta, events)) return { ended: false, error: "no answer" };
      // The runner is gone. A program Agent OS could not end must show as gone too: only then can its end be shown.
      if (await leftoversStillRun(record)) return { ended: false };
      return { ended: true };
    }
    if (!sessionId) return { ended: true }; // Hermes never got the task
    if (typeof adapter?.interruptTask !== "function") return { ended: false, error: "no answer" };
    try {
      const detected = await adapter.detect();
      // "Not installed" proves nothing: Hermes may still run. Only Hermes's own "gateway absent" (noGateway, from the
      // interrupt) or its own "ended" opens the lock.
      if (!detected?.installed) return { ended: false, error: "no answer" };
      return (await adapter.interruptTask({ detected, sessionId, access: "full" })) || { ended: false, error: "no answer" };
    } catch {
      return { ended: false, error: "no answer" };
    }
  }

  async function askAboutFullEnd(record) {
    const answer = await askFullEnd(record);
    if (answer.ended === true) return { confirmed: true };
    if (answer.noGateway === true) return { confirmed: false };
    // The turn is idle, but Hermes can't say anything about the commands (a task with its own settings). The record's own list decides: known
    // programs are checked (never ended here); not known = the person's word, with the note that nothing was checked.
    if (answer.programsUnsupported === true) {
      const known = knownPrograms(record, null);
      // Known only in part: one that is known and still lives keeps the lock too.
      if (!known && !(await leftoversStillRun(record))) return { confirmed: false, unchecked: true };
      return !known || (await listStillRuns(known)) ? { refused: { code: "program_still_running", message: NOTES.programStillRuns } } : { confirmed: true };
    }
    if (answer.error || answer.ended === undefined) {
      return { refused: { code: "hermes_no_answer", message: `${helperName(agentOf(record))} did not answer, so Agent OS can't tell. Quit ${helperName(agentOf(record))}, then press this again.` } };
    }
    if (agentOf(record) === "openclaw") return { refused: { code: "program_still_running", message: NOTES.programStillRuns } };
    return { refused: { code: "hermes_still_working", message: "Hermes says it is still working on this. Press Stop again." } };
  }

  // ---- the person's answer to a risky step -----------------------------------------------------------------------------

  // Only the Agent OS page calls this (through routes.js, and a Yes only from the window itself). No tool of a connected app can:
  // nothing in server/runtime/mcp/ knows this function. Answers go one at a time, so one question is answered once.
  let stepQueue = Promise.resolve();
  function answerStep(id, input) {
    const turn = stepQueue.then(() => doAnswerStep(id, input || {}));
    stepQueue = turn.catch(() => {});
    return turn;
  }

  async function doAnswerStep(id, { questionId, allow } = {}) {
    const record = await getRecord(id);
    if (!record) return refuse("not_found", "There is no such task.");
    if (record.state !== "working") return refuse("not_working", "This task is not working, so there is nothing to answer.");
    if (allow !== true && allow !== false) return refuse("invalid_answer", "The answer must be Yes or No.");
    expireStepIfDue(record);
    const question = record.stepQuestion;
    if (!question && record.stepEnded && record.stepEnded.id === questionId) return refuse("question_ended", record.stepEnded.text);
    if (!question || record.access !== "full") return refuse("no_question", "No step is waiting for an answer. It may have run out, or been answered already.");
    if (typeof questionId !== "string" || questionId !== question.id) return refuse("no_such_question", "That is not the question that is waiting now. Read the page again.");
    if (allow) {
      // A Yes lets the helper do something it asked about, so everything that makes a task start is looked at again.
      const live = liveOf(record.id);
      let gate;
      let control;
      try {
        gate = await getGate();
        control = await controlStillOn(record, live);
      } catch {
        return refuse("cannot_check", "Agent OS could not check its safety settings, so it can't pass a Yes on. Press No, or try again.");
      }
      // From here to the send there is no await: what is decided is what is true now.
      if (record.state !== "working" || record.stepQuestion?.id !== question.id) return refuse("no_question", "That question is not waiting any more.");
      if (live.stopCalled || live.stopRequested || live.stoppedByPerson || live.controlLost) {
        return refuse("stopping", "This task is being stopped, so nothing more is allowed. Press No.");
      }
      if (!gate || gate.level < 1) return refuse("execution_gate_off", "Agent OS is at Look only, so a Yes can't be passed on. In Safety choose level 1 (Run agents), or press No.");
      if (!control) return refuse("control_off", "App control was switched off for this task, so a Yes can't be passed on. Press No.");
      if (now() >= Date.parse(question.expiresAt)) return refuse("question_expired", "The time for this question ran out. It counts as No.");
    }
    const sent = sendStepAnswer(record, question.id, allow);
    if (allow && !sent) {
      return refuse("could_not_send", `Agent OS could not reach ${agentName(agentOf(record))} to pass your answer on. The question is still open: try again, or press No.`);
    }
    // A No is always possible. If the line could not be sent, the helper's own timer ends the question as No.
    dropStep(record);
    await store.save(record).catch(() => {});
    return { ok: true, task: toView(record), delivered: sent };
  }

  // Resolves with the task's view when its state changes, or after `seconds`, or when `signal` aborts.
  async function waitForChange(id, { sinceState, seconds = 0, signal } = {}) {
    const record = await getRecord(id);
    if (!record) return null;
    expireIfDue(record);
    expireStepIfDue(record);
    const since = sinceState ?? record.state;
    if (record.state === since && isOpenState(record.state) && seconds > 0 && !signal?.aborted) {
      await new Promise((resolve) => {
        let timer = null;
        const done = () => {
          clearTimeout(timer);
          listeners.delete(listener);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const listener = (changed) => {
          if (changed.id === id) done();
        };
        listeners.add(listener);
        signal?.addEventListener("abort", done, { once: true });
        timer = setTimeout(done, seconds * 1000);
      });
    }
    return view(record);
  }

  // Before the server answers its first request: a task that still keeps the lock must keep it from the first moment on.
  async function load() {
    await ensureLoaded();
  }

  async function recover() {
    const changed = await store.recover(iso());
    loaded = null;
    records.clear();
    await ensureLoaded();
    syncLock();
    // Not waited for: Agent OS must not start slower because Hermes is slow or gone.
    void (async () => {
      const now = new Set(changed.map((task) => task.id));
      // Also older ones that still keep the lock: a restart must not leave it closed when Hermes can answer by now.
      const open = [...records.values()].filter((record) => record.unconfirmed === true && (now.has(record.id) || holdsLock(record)));
      for (const record of open) await endLater(record).catch(() => {});
    })();
    return changed.length;
  }

  // Asks Hermes once more to stop a task whose end is not confirmed, and corrects the note when it confirms. Used by "Stop
  // again" and at the start of Agent OS: the task's own helper stops Hermes when Agent OS goes away, but it may have died too.
  async function endLater(record, { end = false } = {}) {
    const meta = await runs().getRun(record.runId).catch(() => null);
    const events = (await Promise.resolve(runs().readEvents(record.runId, 0)).catch(() => null)) || [];
    if (!(await askHermesToEnd(record, sessionIdOf(meta, events), { meta, events }, { end }))) return;
    if (record.unconfirmed !== true || record.terminalHold === true) return; // confirmed by another way meanwhile, or held by a terminal
    const by = record.note?.startsWith(NOTES.personStopped) ? `${NOTES.personStopped} ` : "";
    const note =
      record.state === "interrupted"
        ? NOTES.restartConfirmed
        : record.note?.startsWith(NOTES.controlLostOnly)
          ? NOTES.controlLost
          : record.state === "done"
          ? `${resultNote({ state: "done", access: record.access, toolsUsed: record.toolsUsed })}${record.programsHeld ? ` ${NOTES.programsEnded}` : ""}`
          : `${by}${NOTES.laterConfirmed}`;
    await update(record, { unconfirmed: false, programsHeld: false, note });
  }

  // For list_agents: could a helper that is not on this computer be installed after the person's Yes? Remembered for a
  // short while; a slow check says no rather than making the list wait.
  async function canBeInstalled(agent) {
    if (agent !== "hermes" || !adapters[agent]) return false;
    try {
      const detected = await adapters[agent].detect();
      if (detected?.installed) return false;
      let timer;
      const offer = await Promise.race([currentOffer(agent), new Promise((resolve) => (timer = setTimeout(() => resolve(null), 4000)))]);
      clearTimeout(timer);
      return offer?.ok === true;
    } catch {
      return false;
    }
  }

  return { ask, answer, answerStep, get, list, stop, acceptEnd, load, waitForChange, recover, canBeInstalled, COMPUTER_TASK_LOCK_MESSAGE };
}

let defaultManager = null;

export function getTaskManager() {
  if (!defaultManager) defaultManager = createTaskManager();
  return defaultManager;
}
