// Fakes for the handed-task tests: a run manager that never starts a program, adapters that only say what they would
// do, and a task manager wired to them. Nothing here starts a real agent or opens a real app.
// A helper, not a test file: the runner only runs test/*.test.js.
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createTaskManager } from "../../server/runtime/tasks/manager.js";
import { createPermissionFiles } from "../../server/runtime/tasks/permission-files.js";
import { createTaskStore } from "../../server/runtime/tasks/store.js";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(predicate, { timeoutMs = 5000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error("timed out waiting for condition");
}

// Starts nothing. `emit` adds an event to a run, `finish` ends it.
export function fakeRunManager() {
  const runs = new Map();
  let counter = 0;
  const api = {
    started: [],
    stopped: [],
    failNext: null,
    // What the server wrote to a runner's open input (sendToRun). `sendResult` false (or a function) makes the pipe fail.
    sent: [],
    sendResult: true,
    sendToRun(id, object) {
      api.sent.push([id, object]);
      return typeof api.sendResult === "function" ? api.sendResult(id, object) : api.sendResult;
    },
    async startRun(plan) {
      if (api.failNext) {
        const error = api.failNext;
        api.failNext = null;
        throw error;
      }
      counter += 1;
      const id = `run_fake_${counter}`;
      const entry = { meta: { id, status: "running" }, events: [], subs: new Set(), waiters: [] };
      runs.set(id, entry);
      api.started.push({ id, plan });
      return { ...entry.meta };
    },
    subscribe(id, fn) {
      const entry = runs.get(id);
      entry?.subs.add(fn);
      return () => entry?.subs.delete(fn);
    },
    waitForRun(id) {
      const entry = runs.get(id);
      if (entry.meta.status !== "running") return Promise.resolve({ ...entry.meta });
      return new Promise((resolve) => entry.waiters.push(resolve));
    },
    async readEvents(id) {
      return [...runs.get(id).events];
    },
    async getRun(id) {
      return { ...runs.get(id).meta };
    },
    async stopRun(id) {
      api.stopped.push(id);
      api.finish(id, "stopped");
      return { ...runs.get(id).meta };
    },
    emit(id, event) {
      const entry = runs.get(id);
      const full = { seq: entry.events.length, t: new Date().toISOString(), stream: "stdout", ...event };
      entry.events.push(full);
      for (const sub of entry.subs) sub(full);
    },
    // `meta` adds what a real run's record would hold (exitCode, signal, pid ...).
    finish(id, status, events = [], meta = {}) {
      const entry = runs.get(id);
      if (entry.meta.status !== "running") return;
      for (const event of events) api.emit(id, event);
      Object.assign(entry.meta, meta);
      entry.meta.status = status;
      for (const waiter of entry.waiters.splice(0)) waiter({ ...entry.meta });
    }
  };
  return api;
}

// A helper-setup that installs nothing. By default it offers nothing (so a missing Hermes is refused as before); a test
// sets `offerResult` to an ok offer. `startCalls` records every call to start(): the only thing it can ever be given is
// the agent name. `finish(result)` ends the fake job, `hasModelResult` says whether Hermes has a model.
export function fakeHelperSetup() {
  let release = null;
  const api = {
    offerResult: { ok: false, code: "agent_not_installed", message: "Hermes can't be installed here." },
    offers: [],
    startCalls: [],
    cancelCalls: [],
    hasModelResult: true,
    startResult: null,
    onStart: null,
    async offer(agent, options) {
      api.offers.push([agent, options]);
      return api.offerResult;
    },
    async start(...args) {
      api.startCalls.push(args);
      if (api.onStart) await api.onStart();
      return api.startResult || { ok: true, jobId: `job_fake_${api.startCalls.length}` };
    },
    wait(jobId, onProgress) {
      onProgress?.("The official Hermes installer is running…");
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    async cancel(jobId) {
      api.cancelCalls.push(jobId);
      api.finish({ ok: false, cancelled: true, reason: "The install was cancelled." });
    },
    async hasModel() {
      return api.hasModelResult;
    },
    isWaiting: () => release !== null,
    finish(result) {
      const done = release;
      release = null;
      done?.(result);
    }
  };
  return api;
}

export function fakeAdapter(id, label, { installed = true, support = () => ({ ok: true }), withTask = true } = {}) {
  const adapter = {
    id,
    label,
    builds: [],
    detected: { installed, path: `/fake/${id}`, version: "1", features: {} },
    async detect() {
      return adapter.detected;
    },
    ...(withTask
      ? {
          taskSupport: (detected, access) => support(detected, access),
          async buildTaskRun(args) {
            adapter.builds.push(args);
            if (adapter.buildError) throw adapter.buildError;
            return { agentId: id, command: "/fake/run", args: [], cwd: args.runDir, kind: "agent" };
          }
        }
      : {})
  };
  return adapter;
}

// A task manager on fakes. `env` is changed by a test to change what the person's Agent OS says.
export async function makeTaskStack(overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-tasks-"));
  const env = { level: 1, allowStart: true, machine: true, offs: 0, clock: Date.now(), alerts: [], locks: [], restartDrops: 0 };
  // The permission files a full task holds steady live in this folder, never in the real Agent OS folder.
  const configDir = path.join(dir, "config");
  await mkdir(configDir, { recursive: true });
  // The switches (questions, key, show the work) are read from the Agent OS folder: a test without its own never reads the person's.
  process.env.AGENT_OS_HOME ??= dir;
  const runManager = fakeRunManager();
  const hermes = fakeAdapter("hermes", "Hermes Agent");
  // `openclawTasks: true`: OpenClaw can be handed tasks (like the real one: not for the screen). Off by default.
  const { openclawTasks = false, ...managerOverrides } = overrides;
  const openclaw = fakeAdapter("openclaw", "OpenClaw", {
    withTask: openclawTasks,
    support: (_detected, access) => (access === "computer" ? { ok: false, code: "agent_cannot_see_screen", message: "OpenClaw can't control the screen here. Hermes can." } : { ok: true })
  });
  const apps = {
    notes: { name: "Notes", path: "/Applications/Notes.app", realName: "Notes" },
    safari: { name: "Safari", path: "/Applications/Safari.app", realName: "Safari" },
    mail: { name: "Mail", path: "/Applications/Mail.app", realName: "Mail" },
    maps: { name: "Maps", path: "/Applications/Maps.app", realName: "Maps" },
    terminal: { name: "Terminal", path: "/System/Applications/Utilities/Terminal.app", realName: "Terminal" },
    sneaky: { name: "Sneaky", path: "/Applications/Sneaky.app", realName: "Terminal" },
    // For a full task: a password app (never), System Settings (asked about while it works), and a link that is really a password app.
    "keychain access": { name: "Keychain Access", path: "/System/Applications/Utilities/Keychain Access.app", realName: "Keychain Access" },
    "system settings": { name: "System Settings", path: "/System/Applications/System Settings.app", realName: "System Settings" },
    sneakier: { name: "Sneakier", path: "/Applications/Sneakier.app", realName: "Passwords" }
  };
  const helperSetup = fakeHelperSetup();
  const permissionFiles = createPermissionFiles({ configDir });
  const manager = createTaskManager({
    helperSetup,
    runManager,
    adapters: { hermes, openclaw },
    store: createTaskStore({ dir: path.join(dir, "tasks") }),
    now: () => env.clock,
    gate: async () => ({ level: env.level }),
    access: async () => ({ allowStart: env.allowStart }),
    machineControl: async () => env.machine,
    machineControlSwitchedOffCount: () => env.offs,
    resolveApp: async (name) => apps[String(name).toLowerCase()] || null,
    platform: "darwin",
    printAlert: (payload) => env.alerts.push(payload),
    packaged: () => true,
    makeRunDir: async () => mkdtemp(path.join(dir, "run-")),
    controlCheckMs: 20,
    stopWaitMs: 500,
    permissionFiles,
    restartDrop: async () => {
      env.restartDrops += 1;
    },
    ...managerOverrides
  });
  return { dir, configDir, permissionFiles, env, runManager, hermes, openclaw, apps, manager, helperSetup };
}

// Both helpers can take a task: the way a hand-on is set up in the tests.
export const makeHandOnStack = (overrides = {}) => makeTaskStack({ openclawTasks: true, ...overrides });

export const ASK = { agent: "hermes", task: "Say hi", access: "talk", askedBy: "Claude Code" };
