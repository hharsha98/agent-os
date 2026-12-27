// Handed tasks: a connected app (Claude Code, Codex, Cursor, ...) asks Agent OS to give a task to Hermes or OpenClaw.
// Nothing starts until the PERSON says Yes in the Agent OS window. This module is the whole life of such a task:
//
//   ask()    -> a question is put in front of the person (state "waiting_for_yes"). Nothing is started.
//   answer() -> No: "declined". Yes: every check is made AGAIN (things change in the minutes between), then the run
//               starts and the task is "working". Answers are handled one after another, so two quick clicks on Yes
//               can never start two runs.
//   one watcher per working task follows its run, keeps the last few progress lines, and at the end turns the run's
//               stored events into the answer, the tools it really used and an honest note.
//   stop()   -> withdraws a question, or stops the work.
//
// Why a Yes can be refused: the safety level may have dropped, machine control may have run out, the agent may be gone,
// an app may have been removed. And while a COMPUTER task works, no Yes of any kind can be given: the helper could be
// the one clicking it. The same flag (lock.js) also stops widening settings changes in the routes.
//
// Everything outside this file (the run manager, the adapters, the clock, the safety level, the app list) is injected,
// so the tests never start a real agent.
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import { ADAPTERS } from "../agents/index.js";
import { makeRunDir as defaultMakeRunDir } from "../agents/routes.js";
import { getExecutionGateStatus, isMachineControlActive } from "../execution-gate.js";
import { getMcpAccessStatus } from "../mcp-access.js";
import { getRunManager } from "../runs/run-manager.js";
import { withTaskLine } from "../runs/task-line.js";
import { printAlertLine } from "../sessions/signals.js";
import { appRefused, appRefusedMessage, cleanAppName, isBrowserApp, resolveApp as defaultResolveApp, resolvedAppRefused } from "./apps.js";
import { COMPUTER_TASK_LOCK_MESSAGE, setComputerTaskWorking } from "./lock.js";
import { createTaskStore, isOpenState, TASK_ID_PATTERN } from "./store.js";

export const TASK_AGENTS = ["hermes", "openclaw"];
// Agents that cannot be held to the apps named on the card, so a task is refused for every access. For now: OpenClaw.
export const AGENTS_THAT_CANNOT_LIMIT = ["openclaw"];
export const TASK_ACCESS = ["talk", "web", "computer"];
export const MAX_TASK_CHARS = 8000;
export const MAX_REASON_CHARS = 500;
export const MAX_WAITING = 5;
export const MAX_WORKING = 2;
export const MAX_ANSWER_CHARS = 20000;
export const LIST_LIMIT = 30;
export const EXPIRY_MS = 10 * 60 * 1000;
export const NO_NAME_CLIENT = "An app that gave no name";

const AGENT_NAMES = { hermes: "Hermes", openclaw: "OpenClaw" };
const ACTIVITY_LINES = 5;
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
  unconfirmed: "Hermes did not confirm that the work ended.",
  controlLost: "Machine control was switched off or ran out, so Agent OS stopped the helper.",
  cut: `\n\n[Agent OS cut this answer at ${MAX_ANSWER_CHARS} characters.]`
};

const YES_BLOCKED_BY_COMPUTER_TASK =
  "A helper is controlling this Mac right now. Answer when it is done, so it can't press Yes itself.";

// ---- small pure helpers (exported for the tests) ------------------------------------------------

function agentName(agent) {
  return AGENT_NAMES[agent] || agent;
}

// The sentences the card shows about where the task's content goes. Written here and only here, and part of the
// fingerprint, so the window cannot show a softer text than the one the Yes was given for.
export function warningsFor({ agent, access, apps = [] }) {
  const name = agentName(agent);
  if (access === "web") return [`The task goes to the AI model ${name} uses and to its web search service.`];
  if (access === "computer") {
    const lines = [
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
    .update(JSON.stringify([record.id, record.agent, record.task, record.access, apps, record.askedBy, record.reason, record.warnings]))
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
export function resultNote({ state, access, toolsUsed = [], unconfirmed = false, stoppedByPerson = false }) {
  const parts = [];
  if (state === "done") {
    parts.push(NOTES.notChecked);
    if (access === "web" && !toolsUsed.some((tool) => WEB_TOOL.test(tool.name))) parts.push(NOTES.noWeb);
    if (access === "computer" && !toolsUsed.some((tool) => COMPUTER_TOOL.test(tool.name))) parts.push(NOTES.noScreen);
  } else if (state === "failed") {
    parts.push("The helper did not finish, so there is no answer to rely on.");
  } else if (state === "stopped") {
    if (stoppedByPerson) parts.push(NOTES.personStopped);
    parts.push("The helper was stopped before it finished. Whatever it did before that may still be there.");
  } else if (state === "timed_out") {
    parts.push("The helper ran out of time and was stopped. Whatever it did before that may still be there.");
  } else if (state === "interrupted") {
    parts.push("Agent OS was closed while the helper worked. The work may be unfinished, so check it yourself before relying on it.");
  }
  if (unconfirmed && ["done", "failed", "stopped", "timed_out", "interrupted"].includes(state)) parts.push(NOTES.unconfirmed);
  return parts.join(" ");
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
  const machineControlActive = deps.machineControl || isMachineControlActive;
  const resolveApp = deps.resolveApp || defaultResolveApp;
  const platform = deps.platform || process.platform;
  const printAlert = deps.printAlert || printAlertLine;
  const packaged = deps.packaged || (() => process.env.AGENT_OS_PACKAGED === "1");
  const makeRunDir = deps.makeRunDir || defaultMakeRunDir;
  const lock = deps.lock || setComputerTaskWorking;
  const expiryMs = deps.expiryMs ?? EXPIRY_MS;
  const controlCheckMs = deps.controlCheckMs ?? 2000;
  const stopWaitMs = deps.stopWaitMs ?? STOP_WAIT_MS;

  const records = new Map(); // id -> plain record (what the store keeps)
  const lives = new Map(); // id -> things that must not be saved: timers, flags, the "ended" promise
  const listeners = new Set();
  let loaded = null;
  let answerQueue = Promise.resolve();

  const iso = (ms = now()) => new Date(ms).toISOString();

  function liveOf(id) {
    let live = lives.get(id);
    if (!live) {
      live = { expiryTimer: null, controlTimer: null, stopRequested: false, stoppedByPerson: false, controlLost: false };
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

  // The flag lock.js keeps: set exactly while a computer task is working, whichever way it ends.
  function syncLock() {
    let working = null;
    for (const record of records.values()) {
      if (record.access === "computer" && record.state === "working") working = record.id;
    }
    lock(working);
  }

  // The one place a record changes. Mutates now, then saves and tells whoever waits.
  function update(record, patch) {
    const before = record.state;
    Object.assign(record, patch);
    const live = liveOf(record.id);
    if (before === "waiting_for_yes" && record.state !== before && live.expiryTimer) {
      clearTimeout(live.expiryTimer);
      live.expiryTimer = null;
    }
    syncLock();
    if (!isOpenState(record.state)) {
      if (live.controlTimer) clearInterval(live.controlTimer);
      live.controlTimer = null;
      live.resolveEnded();
    }
    if (record.state !== before) for (const listener of [...listeners]) listener(record);
    return store.save(record).catch(() => {});
  }

  function expireIfDue(record) {
    if (record.state === "waiting_for_yes" && now() >= Date.parse(record.expiresAt)) {
      void update(record, { state: "expired", endedAt: iso(), note: NOTES.expired });
    }
  }

  // ---- what a Yes needs --------------------------------------------------------------------

  // Everything that can have changed since the question was asked. -> { blocked: null | {code, message}, detected }.
  async function checkYes(record) {
    const name = agentName(record.agent);
    const gate = await getGate();
    if (!gate || gate.level < 1) {
      return { blocked: { code: "execution_gate_off", message: "Agent OS is at Look only. In Agent OS, open Safety and choose level 1 (Run agents) first." } };
    }
    if (record.access === "computer") {
      if (platform !== "darwin") return { blocked: { code: "mac_only", message: "Controlling an app works only on a Mac for now." } };
      if (!(await machineControlActive())) {
        return {
          blocked: {
            code: "machine_control_off",
            message: "This task controls the Mac, so it needs level 2 (Machine control). In Agent OS, open Safety and turn machine control on, then answer Yes."
          }
        };
      }
    }
    const others = [...records.values()].filter((other) => other.id !== record.id && other.state === "working");
    if (others.some((other) => other.access === "computer")) {
      return { blocked: { code: "computer_task_working", message: YES_BLOCKED_BY_COMPUTER_TASK } };
    }
    if (others.length >= MAX_WORKING) {
      return { blocked: { code: "too_many_working", message: `${MAX_WORKING} helpers are already working. Answer when one of them is done.` } };
    }
    const adapter = adapters[record.agent];
    const detected = adapter ? await adapter.detect() : null;
    if (!detected?.installed) {
      return { blocked: { code: "agent_not_installed", message: `${name} is not installed on this computer, so nothing can be started.` } };
    }
    const support = limitSupport(adapter, detected, record.access);
    if (!support.ok) return { blocked: { code: "agent_cannot_limit", message: support.message } };
    for (const app of record.appsResolved || []) {
      const again = await resolveApp(app.name);
      if (!again || again.path !== app.path) {
        return { blocked: { code: "app_not_found", message: `${app.name} is no longer on this computer, so nothing can be started.` } };
      }
      // A link may have been changed to point at a program that was refused.
      if (resolvedAppRefused(again)) return { blocked: { code: "app_not_found", message: appRefusedMessage(app.name) } };
    }
    return { blocked: null, detected };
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
    const startedAt = record.startedAt ? Date.parse(record.startedAt) : NaN;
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
      endedAt: record.endedAt || null,
      elapsedSeconds: Number.isNaN(startedAt) ? 0 : Math.max(0, Math.floor((endedAt - startedAt) / 1000)),
      fingerprint: record.fingerprint,
      warnings: record.warnings || [],
      activity: record.activity || [],
      runId: record.runId || null,
      answer: record.answer ?? null,
      toolsUsed: record.toolsUsed || [],
      note: record.note || "",
      blockedBy
    };
  }

  async function view(record) {
    expireIfDue(record);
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
    return Promise.all([...open, ...done].slice(0, LIST_LIMIT).map(view));
  }

  // ---- asking -------------------------------------------------------------------------------

  async function ask({ agent, task, access, apps, reason, askedBy } = {}) {
    const allow = await getAccess();
    if (!allow?.allowStart) {
      return refuse("start_not_allowed", 'Handing a task over is off. In Agent OS, open Safety and turn on "Let connected apps start runs and ask for tasks".');
    }
    const gate = await getGate();
    if (!gate || gate.level < 1) {
      return refuse("execution_gate_off", "Agent OS is at Look only. In Agent OS, open Safety and choose level 1 (Run agents), then ask again.");
    }
    if (typeof agent !== "string" || !TASK_AGENTS.includes(agent)) {
      return refuse("invalid_agent", "The agent must be hermes or openclaw.");
    }
    const adapter = adapters[agent];
    const name = agentName(agent);
    const detected = adapter ? await adapter.detect() : null;
    if (!detected?.installed) {
      let other = null;
      for (const id of TASK_AGENTS) {
        if (id !== agent && adapters[id] && (await adapters[id].detect())?.installed) other = id;
      }
      return refuse(
        "agent_not_installed",
        `${name} is not installed on this computer, so nothing was started. ` +
          (other ? `${agentName(other)} is installed: you could ask the person if it should get the task instead.` : "Tell the person to install it in Agent OS first.")
      );
    }
    if (typeof access !== "string" || !TASK_ACCESS.includes(access)) {
      return refuse("invalid_access", "The access must be talk, web or computer.");
    }
    if (access === "computer" && platform !== "darwin") {
      return refuse("mac_only", "Controlling an app works only on a Mac for now. Use talk or web instead.");
    }
    const support = limitSupport(adapter, detected, access);
    if (!support.ok) return refuse("agent_cannot_limit", support.message);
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
    if (access !== "computer" && given.length > 0) {
      return refuse("invalid_apps", "Only a computer task can name apps. Leave the apps out for talk and web.");
    }
    for (const given_name of given) {
      const clean = cleanAppName(given_name);
      if (!clean) return refuse("invalid_apps", `"${oneLine(given_name, 60)}" is not a plain app name. Use the name as it shows in the Applications folder.`);
      if (appRefused(clean)) return refuse("invalid_apps", appRefusedMessage(clean));
      const found = await resolveApp(clean);
      if (!found) return refuse("app_not_found", `${clean} is not installed on this computer. Use the name as it shows in the Applications folder.`);
      if (resolvedAppRefused(found)) return refuse("invalid_apps", appRefusedMessage(found.name));
      if (!resolved.some((app) => app.path === found.path)) resolved.push(found);
    }
    // From here to the end there is no await: the count of waiting questions and the new one can never race.
    await ensureLoaded();
    const askedByText = typeof askedBy === "string" && askedBy.trim() ? askedBy.trim() : NO_NAME_CLIENT;
    const reasonText = typeof reason === "string" ? reason : "";
    const same = [...records.values()].find(
      (record) =>
        record.state === "waiting_for_yes" &&
        record.agent === agent &&
        record.task === task &&
        record.access === access &&
        record.askedBy === askedByText &&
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
      warnings: warningsFor({ agent, access, apps: resolved }),
      activity: [],
      runId: null,
      answer: null,
      toolsUsed: [],
      note: ""
    };
    record.fingerprint = fingerprintOf(record);
    records.set(record.id, record);
    const live = liveOf(record.id);
    live.expiryTimer = setTimeout(() => expireIfDue(record), Math.max(0, expiryMs) + 5);
    live.expiryTimer.unref?.();
    await store.save(record).catch(() => {});
    if (packaged()) {
      printAlert({ sessionId: `task:${record.id}`, agent: record.agentLabel, kind: "approval", text: `${askedByText} asks: ${oneLine(task, 120)}` });
    }
    return { ok: true, task: await view(record) };
  }

  // ---- answering ----------------------------------------------------------------------------

  function answer(id, input) {
    const turn = answerQueue.then(() => doAnswer(id, input || {}));
    answerQueue = turn.catch(() => {});
    return turn;
  }

  async function doAnswer(id, { answer: said, fingerprint } = {}) {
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
    const { blocked, detected } = await checkYes(record);
    if (blocked) return refuse(blocked.code, blocked.message);
    // From here to the state change there is no await.
    expireIfDue(record);
    if (record.state !== "waiting_for_yes") return refuse("not_waiting", "This question has expired. Nothing was started.");
    const adapter = adapters[record.agent];
    await update(record, { state: "working", startedAt: iso(), note: "" });
    let runDir = null;
    let run;
    try {
      runDir = await makeRunDir(record.agent);
      const plan = await adapter.buildTaskRun({
        taskId: record.id,
        task: record.task,
        access: record.access,
        apps: record.appsResolved.map((app) => ({ name: app.name, path: app.path })),
        detected,
        runDir
      });
      const planned = withTaskLine(plan, record.task);
      run = await runs().startRun({ ...planned, meta: { ...(planned.meta || {}), origin: "mcp-task" } });
    } catch (error) {
      if (runDir) await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
      const note =
        error?.code === "too_many_runs"
          ? "Agent OS already had 4 runs going, so nothing was started. Try again when one is done."
          : `${agentName(record.agent)} could not be started, so nothing was done.`;
      await update(record, { state: "failed", endedAt: iso(), note });
      return { ok: true, task: toView(record) };
    }
    await update(record, { runId: run.id });
    follow(record, run.id);
    if (liveOf(record.id).stopRequested) await runs().stopRun(run.id).catch(() => {});
    return { ok: true, task: toView(record) };
  }

  // ---- following one run --------------------------------------------------------------------

  function follow(record, runId) {
    const live = liveOf(record.id);
    const recent = [];
    const unsubscribe =
      runs().subscribe?.(runId, (event) => {
        const line = activityLine(event);
        if (!line) return;
        recent.push(line);
        record.activity = recent.slice(-ACTIVITY_LINES);
      }) || (() => {});
    if (record.access === "computer") {
      live.controlTimer = setInterval(async () => {
        if (live.controlLost || record.state !== "working") return;
        let still = false;
        try {
          still = await machineControlActive();
        } catch {
          still = false;
        }
        if (still || record.state !== "working") return;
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
      let events = [];
      try {
        events = (await runs().readEvents(runId, 0)) || [];
      } catch {
        events = [];
      }
      if (record.state === "working") await update(record, outcomeOf(record, live, meta, events));
    })().catch(async () => {
      if (record.state === "working") {
        await update(record, { state: "failed", endedAt: iso(), note: "Agent OS lost track of the helper, so there is no answer to rely on." });
      }
    });
  }

  // What the run's stored events say happened. The helper's own word counts for nothing here.
  function outcomeOf(record, live, meta, events) {
    const toolsUsed = toolsUsedFrom(events);
    const unconfirmed = events.some((event) => event?.type === "system" && /did not confirm/i.test(String(event.text || "")));
    const base = { endedAt: iso(), activity: lastActivity(events), toolsUsed, answer: null };
    const status = meta?.status;
    const result = [...events].reverse().find((event) => event?.type === "result");
    const text = typeof result?.text === "string" ? result.text.trim() : "";
    const outcome = result?.data?.outcome;
    const finish = (state, note) => ({ ...base, state, note });
    if (status === "succeeded") {
      if (!result || !text || (outcome !== undefined && outcome !== "completed")) {
        return finish("failed", resultNote({ state: "failed", access: record.access, toolsUsed, unconfirmed }));
      }
      return { ...finish("done", resultNote({ state: "done", access: record.access, toolsUsed, unconfirmed })), answer: cutAnswer(text) };
    }
    if (live.controlLost) return finish("stopped", NOTES.controlLost);
    const state = ["stopped", "timed_out", "interrupted"].includes(status) ? status : "failed";
    const note = resultNote({ state, access: record.access, toolsUsed, unconfirmed, stoppedByPerson: live.stoppedByPerson });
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
    } else if (record.state === "working") {
      const live = liveOf(record.id);
      live.stoppedByPerson = byPerson;
      if (record.runId) await runs().stopRun(record.runId).catch(() => {});
      else live.stopRequested = true;
      let timer;
      await Promise.race([live.ended, new Promise((resolve) => (timer = setTimeout(resolve, stopWaitMs)))]);
      clearTimeout(timer);
      if (record.state === "working") {
        await update(record, { state: "stopped", endedAt: iso(), note: resultNote({ state: "stopped", access: record.access, stoppedByPerson: byPerson }) });
      }
    }
    return toView(record);
  }

  // Resolves with the task's view when its state changes, or after `seconds`, or when `signal` aborts.
  async function waitForChange(id, { sinceState, seconds = 0, signal } = {}) {
    const record = await getRecord(id);
    if (!record) return null;
    expireIfDue(record);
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

  async function recover() {
    const changed = await store.recover(iso());
    loaded = null;
    records.clear();
    await ensureLoaded();
    syncLock();
    return changed.length;
  }

  return { ask, answer, get, list, stop, waitForChange, recover, COMPUTER_TASK_LOCK_MESSAGE };
}

let defaultManager = null;

export function getTaskManager() {
  if (!defaultManager) defaultManager = createTaskManager();
  return defaultManager;
}
