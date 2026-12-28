// The engine behind every agent run: spawns a validated plan, streams and
// stores its output, and stops the whole process tree cleanly. This module
// never accepts a raw command from HTTP — routes.js only lists/reads/stops.
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { containsBlockedFlag } from "../agent-flags.js";
import { childEnv } from "../live-chat.js";
import { killProcessTree, spawnTracked } from "../process-tree.js";
import { programLaunch, redactSecretShapes, redactText, withSiblingNodePath } from "../safety.js";
import {
  appendRunEventLine,
  countRunEvents,
  listRunIds,
  readRunEvents,
  readRunMeta,
  readRunPrompt,
  runsDir,
  writeRunMeta,
  writeRunPrompt
} from "./run-store.js";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set(["queued", "running"]);
// Kept when the log is full, within a reserve of their own (the log of a run is cut at its output limit).
const KEEP_EVENT_TYPES = new Set(["ask", "asked", "result", "error"]);
const KEEP_RESERVE_BYTES = 256 * 1024;
// A run in any of these states will never change again.
export const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "stopped", "timed_out", "interrupted"]);
// How often waitForRun() re-checks as a safety net, in case the "end" event
// was missed (a run owned by another process never sends one to us at all).
const WAIT_POLL_MS = 500;
// What a plan may put on its run's metadata (plan.meta): which brain paid for
// it, the task it was given, which run it continues, and (only the exact words "mcp" or "mcp-task") that a connected
// app started it. Nothing else is copied.
const PLAN_META_KEYS = ["brain", "task", "continuedFrom", "origin", "structuredEvents"];
// The only origins a plan may record: a run started by a connected app (server/runtime/mcp/server.js), and a task a
// connected app handed over that the person said Yes to (server/runtime/tasks/manager.js).
const ALLOWED_ORIGINS = new Set(["mcp", "mcp-task"]);
// How long the "before stop" step of a plan may take, and (when everything is shutting down) how long the polite
// wait for the program to end by itself may take. Shutting down must stay quick.
const BEFORE_STOP_MS = 5000;
const SHUTDOWN_BEFORE_STOP_MS = 2000;
const SHUTDOWN_GRACE_MS = 3000;
// What annotateRun() may change on a finished run.
const ANNOTATE_KEYS = ["continuedBy"];

function invalidPlanError(message) {
  const error = new Error(message);
  error.code = "invalid_plan";
  return error;
}

function generateRunId() {
  return `run_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
}

function clampTimeoutMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, parsed);
}

// Every plan.redact string of length 6+ is treated as a secret; shorter
// strings are too likely to appear in ordinary output.
function redactSecrets(text, redact = []) {
  let out = String(text ?? "");
  for (const secret of redact) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

function quoteArg(value) {
  return /\s/.test(value) ? JSON.stringify(value) : value;
}

// Matches SGR/cursor escape codes and OSC sequences a CLI may emit for
// colour or a terminal title; stripped before redaction/parsing so neither
// ever has to deal with them.
// The OSC part excludes \x1b too: with only \x07 excluded, a long line of repeated "ESC ]" and no BEL made every start scan to
// the end (quadratic, 33 s at 400 KB), freezing the server.
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*\x07/g;

// A line with no newline is flushed as a line once it reaches this size, so a program that never prints one cannot grow
// the buffer without limit.
const MAX_PARTIAL_LINE_CHARS = 1024 * 1024;

// A progress bar redraws a line with \r instead of \n; only the text after
// the last \r is what was actually left on screen.
function stripAnsi(line) {
  const withoutEscapes = String(line ?? "").replace(ANSI_PATTERN, "");
  const parts = withoutEscapes.split("\r");
  return parts[parts.length - 1];
}

// Exported so routes that only preview a plan (never spawning it) can show
// the same redacted string the run itself would record.
export function buildCommandPreview(plan) {
  const raw = [plan.command, ...plan.args].map(quoteArg).join(" ");
  return redactSecrets(redactText(raw, plan.redact || []), plan.redact || []);
}

async function validatePlan(plan) {
  if (!plan || typeof plan !== "object") throw invalidPlanError("A run plan is required.");
  if (!path.isAbsolute(String(plan.command || ""))) {
    throw invalidPlanError("plan.command must be an absolute path.");
  }
  if (!Array.isArray(plan.args) || !plan.args.every((arg) => typeof arg === "string")) {
    throw invalidPlanError("plan.args must be an array of strings.");
  }
  if (!plan.cwd || typeof plan.cwd !== "string") {
    throw invalidPlanError("plan.cwd is required.");
  }
  let stat;
  try {
    stat = await fs.stat(plan.cwd);
  } catch {
    throw invalidPlanError("plan.cwd does not exist.");
  }
  if (!stat.isDirectory()) throw invalidPlanError("plan.cwd must be a directory.");
}

function blockedFlagError() {
  const error = new Error("Refused: the run arguments contain a blocked flag.");
  error.code = "blocked_flag";
  return error;
}

// A bare "-f" is too generic for the shared substring list in agent-flags.js
// (it would match unrelated flags on other CLIs), but for Cursor Agent's
// binaries it specifically means "force allow commands unless explicitly
// denied" - the same bypass "--force" already blocks. Checked as an exact
// argument, and only for these two binaries, so nothing else is affected.
const FORCE_BYPASS_BINARIES = new Set(["agent", "cursor-agent"]);

export function hasCursorForceFlag(plan) {
  if (!FORCE_BYPASS_BINARIES.has(path.basename(String(plan.command || "")))) return false;
  return plan.args.some((arg) => arg === "-f" || arg === "--force");
}

function tooManyRunsError() {
  const error = new Error("Too many runs are already active.");
  error.code = "too_many_runs";
  return error;
}

export function createRunManager({ maxConcurrent = 4, maxOutputBytes = 5 * 1024 * 1024 } = {}) {
  // In-memory state for runs this process owns; disk is the source of truth
  // for everything else (other processes' runs, runs from before a restart).
  const runs = new Map();

  function countActive() {
    let count = 0;
    for (const state of runs.values()) {
      if (ACTIVE_STATUSES.has(state.meta.status)) count += 1;
    }
    return count;
  }

  // Chains every write for a given run onto one promise so concurrent
  // stdout/stderr chunks can never interleave seq numbers or jsonl writes.
  function enqueue(state, task) {
    state.queue = state.queue.then(task, task);
    return state.queue;
  }

  function broadcast(state, event) {
    for (const listener of state.subscribers) {
      try {
        listener(event);
      } catch {
        // a bad subscriber must not break the run
      }
    }
  }

  async function persistMeta(state) {
    await writeRunMeta(state.dir, state.meta);
  }

  async function appendEvent(state, partial) {
    return enqueue(state, async () => {
      // The lines that matter are kept even when the log is full (a question to the person and how it ended, the answer, an
      // error, a note that a terminal was used): losing them would hide what happened. They have a small reserve of their own.
      const keep = KEEP_EVENT_TYPES.has(partial?.type) || Boolean(partial?.data?.terminalUsed || partial?.data?.leftover || partial?.data?.leftoverUnchecked || partial?.data?.endedProgram || partial?.data?.moreCouldNotEnd);
      if (state.truncated && !keep) return null;
      const event = { seq: state.nextSeq, t: new Date().toISOString(), ...partial };
      state.nextSeq += 1;
      const line = `${JSON.stringify(event)}\n`;
      const bytes = Buffer.byteLength(line);
      if (keep && state.storedBytes + bytes > maxOutputBytes + KEEP_RESERVE_BYTES) return null;
      if (!keep && state.storedBytes + bytes > maxOutputBytes) {
        state.truncated = true;
        state.meta.truncated = true;
        const notice = {
          seq: state.nextSeq,
          t: new Date().toISOString(),
          stream: "system",
          type: "system",
          text: "Output limit reached; further output for this run is not stored."
        };
        state.nextSeq += 1;
        const noticeLine = `${JSON.stringify(notice)}\n`;
        await appendRunEventLine(state.dir, state.meta.id, noticeLine);
        state.storedBytes += Buffer.byteLength(noticeLine);
        broadcast(state, notice);
        return notice;
      }
      await appendRunEventLine(state.dir, state.meta.id, line);
      state.storedBytes += bytes;
      broadcast(state, event);
      return event;
    });
  }

  function accumulateUsage(state, evt) {
    if (evt?.type !== "usage") return;
    const usage = state.meta.usage || (state.meta.usage = {});
    if (typeof evt.costUsd === "number") usage.costUsd = (usage.costUsd || 0) + evt.costUsd;
    if (typeof evt.inputTokens === "number") usage.inputTokens = (usage.inputTokens || 0) + evt.inputTokens;
    if (typeof evt.outputTokens === "number") usage.outputTokens = (usage.outputTokens || 0) + evt.outputTokens;
    // Not a total: how big the conversation was at the last answer (the last one wins).
    if (typeof evt.lastInputTokens === "number") usage.lastInputTokens = evt.lastInputTokens;
  }

  // A `system` event may name the model the agent used; keep it on the run's
  // meta so the Runs page and the Team Room can show it.
  function noteModel(state, evt) {
    if (evt?.type === "system" && typeof evt.model === "string" && evt.model.trim()) {
      state.meta.model = evt.model.trim().slice(0, 120);
    }
  }

  // Other facts an agent reports that a screen (or a later run) needs without
  // reading the whole transcript:
  //   system.sessionId / apiKeySource -> meta.sessionId / meta.apiKeySource
  //   limit                           -> meta.limit {kind, message, resetsAt?} (the first one)
  //   setup with warning:"near_limit" -> meta.nearLimit = true
  function noteFacts(state, evt) {
    if (evt?.type === "system") {
      if (typeof evt.sessionId === "string" && evt.sessionId) state.meta.sessionId = evt.sessionId.slice(0, 80);
      if (typeof evt.apiKeySource === "string" && evt.apiKeySource) state.meta.apiKeySource = evt.apiKeySource.slice(0, 40);
    } else if (evt?.type === "limit" && !state.meta.limit) {
      state.meta.limit = {
        kind: String(evt.kind || "usage_limit").slice(0, 40),
        message: String(evt.message || "").slice(0, 200),
        ...(typeof evt.resetsAt === "string" && evt.resetsAt ? { resetsAt: evt.resetsAt.slice(0, 40) } : {})
      };
    } else if (evt?.type === "setup" && evt.warning === "near_limit") {
      state.meta.nearLimit = true;
    }
  }

  async function appendParsedEvents(state, events, stream) {
    for (const evt of events) {
      accumulateUsage(state, evt);
      noteModel(state, evt);
      noteFacts(state, evt);
      await appendEvent(state, { stream, ...evt });
    }
  }

  async function processLine(state, plan, rawLine, stream) {
    const cleaned = stripAnsi(rawLine);
    // The literal strings of plan.redact first, then the key shapes (sk-..., ghp_..., Bearer ...) on every line, so a
    // key no plan knew about (an update job has none) is not saved or shown as the program printed it.
    const redacted = redactSecretShapes(redactSecrets(cleaned, plan.redact || []));
    const parsed = typeof plan.parseLine === "function" ? plan.parseLine(redacted, stream) : null;
    if (parsed === false) return; // parseLine asked to drop this line entirely
    const events = Array.isArray(parsed) && parsed.length ? parsed : [{ type: "line", text: redacted }];
    await appendParsedEvents(state, events, stream);
  }

  // Buffers partial lines per stream so a chunk boundary mid-line never
  // splits an event; whatever remains unterminated is flushed on exit.
  function attachOutputHandlers(state, plan, child) {
    let stdoutBuf = "";
    let stderrBuf = "";

    child.stdout?.on("data", (chunk) => {
      const text = stdoutBuf + chunk.toString("utf8");
      const lines = text.split("\n");
      stdoutBuf = lines.pop();
      // Cut at exactly the cap: how much one read brings differs by system (64 KB on Linux).
      while (stdoutBuf.length >= MAX_PARTIAL_LINE_CHARS) {
        lines.push(stdoutBuf.slice(0, MAX_PARTIAL_LINE_CHARS));
        stdoutBuf = stdoutBuf.slice(MAX_PARTIAL_LINE_CHARS);
      }
      for (const line of lines) processLine(state, plan, line, "stdout").catch(() => {});
    });
    child.stderr?.on("data", (chunk) => {
      const text = stderrBuf + chunk.toString("utf8");
      const lines = text.split("\n");
      stderrBuf = lines.pop();
      while (stderrBuf.length >= MAX_PARTIAL_LINE_CHARS) {
        lines.push(stderrBuf.slice(0, MAX_PARTIAL_LINE_CHARS));
        stderrBuf = stderrBuf.slice(MAX_PARTIAL_LINE_CHARS);
      }
      for (const line of lines) processLine(state, plan, line, "stderr").catch(() => {});
    });

    return {
      // `ending` ({ exitCode, signal }) is what is known about how the process
      // ended; it is absent when the process could not be started at all.
      async flush(ending = {}) {
        if (stdoutBuf) await processLine(state, plan, stdoutBuf, "stdout");
        if (stderrBuf) await processLine(state, plan, stderrBuf, "stderr");
        // For output that only makes sense as a whole (OpenClaw prints one
        // JSON document over many lines): the plan may turn everything it
        // collected into events once the output has ended. Best-effort.
        if (typeof plan.onOutputEnd === "function") {
          let events = null;
          try {
            events = await plan.onOutputEnd(ending);
          } catch {
            events = null;
          }
          if (Array.isArray(events) && events.length) {
            for (const evt of events) {
              const redacted = evt && typeof evt.text === "string" ? { ...evt, text: redactSecrets(evt.text, plan.redact || []) } : evt;
              await appendParsedEvents(state, [redacted], "stdout");
            }
          }
        }
      }
    };
  }

  async function finishRun(state, { status, exitCode = null, signal = null, error = null }) {
    if (state.timeoutHandle) {
      clearTimeout(state.timeoutHandle);
      state.timeoutHandle = null;
    }
    // Write the exit event before flipping the status: anyone who sees a
    // terminal status can then rely on the log being complete.
    await appendEvent(state, { stream: "system", type: "system", text: `Exited with code ${exitCode}` });
    state.meta.status = status;
    state.meta.exitCode = exitCode;
    state.meta.signal = signal;
    state.meta.endedAt = new Date().toISOString();
    if (error) state.meta.error = error;
    // Best-effort plan cleanup (e.g. an adapter deleting its query or
    // settings file) runs BEFORE the terminal status is saved and announced,
    // so anyone who sees "ended" can rely on the temp files being gone.
    // Never allowed to throw: cleanup failing must not affect run status.
    if (typeof state.plan?.onExit === "function") {
      try {
        await state.plan.onExit(state.meta);
      } catch {
        // cleanup is best-effort only
      }
    }
    await enqueue(state, () => persistMeta(state));
    await enqueue(state, () => {
      broadcast(state, { type: "end", status: state.meta.status });
    });
  }

  async function startRun(plan) {
    await validatePlan(plan);
    if (countActive() >= maxConcurrent) throw tooManyRunsError();
    if (plan.args.some((arg) => containsBlockedFlag(arg))) throw blockedFlagError();
    if (hasCursorForceFlag(plan)) throw blockedFlagError();

    const dir = await runsDir();
    const id = generateRunId();
    const commandPreview = buildCommandPreview(plan);
    const meta = {
      id,
      agentId: plan.agentId || null,
      kind: plan.kind || "agent",
      title: plan.title || "",
      status: "queued",
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      exitCode: null,
      signal: null,
      pid: null,
      cwd: plan.cwd,
      commandPreview,
      truncated: false,
      usage: {},
      error: null
    };
    // plan.meta: the few things an adapter may record on its run (see PLAN_META_KEYS).
    if (plan.meta && typeof plan.meta === "object") {
      for (const key of PLAN_META_KEYS) {
        if (key === "origin" && !ALLOWED_ORIGINS.has(plan.meta[key])) continue;
        if (plan.meta[key] !== undefined) meta[key] = plan.meta[key];
      }
    }
    const state = {
      meta,
      dir,
      plan,
      subscribers: new Set(),
      nextSeq: 0,
      storedBytes: 0,
      truncated: false,
      child: null,
      timeoutHandle: null,
      queue: Promise.resolve()
    };
    // Resolves once the exit has been fully recorded, so stop() can mean
    // "stopped and logged" rather than "signal sent".
    state.done = new Promise((resolve) => {
      state.markDone = () => {
        state.over = true;
        resolve();
      };
    });
    runs.set(id, state);
    await persistMeta(state);
    // plan.taskPrompt: the task text, in a private file of its own, so a run
    // that stops at a plan limit can be continued. Best-effort.
    if (typeof plan.taskPrompt === "string" && plan.taskPrompt) {
      await writeRunPrompt(dir, id, plan.taskPrompt.slice(0, 20000)).catch(() => {});
    }

    const env = withSiblingNodePath(plan.command, childEnv(process.env, plan.env || {}));
    const stdinMode = typeof plan.stdin === "string" ? "pipe" : "ignore";

    let child;
    try {
      // An npm .cmd shim on Windows starts as the program it points at (no shell); anything else is as it was.
      const launch = programLaunch(plan.command, plan.args, { env });
      child = spawnTracked(launch.command, launch.args, {
        cwd: plan.cwd,
        env,
        stdio: [stdinMode, "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      await finishRun(state, { status: "failed", error: error?.message || "Failed to start the process." });
      return { ...state.meta };
    }

    state.child = child;
    meta.pid = child.pid;
    meta.status = "running";
    meta.startedAt = new Date().toISOString();
    // Everything up to the listeners below must stay synchronous: a fast
    // process can exit while we await disk writes, and "close" fires only
    // once, so a listener attached after an await can miss it and leave the
    // run "running" forever. Queue the writes now (keeping "Started" first
    // in the log) and await them only after the listeners are attached.
    const startWrites = Promise.all([
      enqueue(state, () => persistMeta(state)),
      appendEvent(state, { stream: "system", type: "system", text: `Started ${commandPreview}` }),
      // Plain-English heads-ups from the adapter (for example "this version
      // can't limit its tools"), recorded right after "Started".
      ...(Array.isArray(plan.notices) ? plan.notices : [])
        .filter((notice) => typeof notice === "string" && notice.trim())
        .map((notice) => appendEvent(state, { stream: "system", type: "system", text: notice.trim().slice(0, 400) }))
    ]);

    const output = attachOutputHandlers(state, plan, child);

    // Only flag the timeout here; the status flips to "timed_out" in the close
    // handler, once the process tree is really gone and output is flushed.
    state.timeoutHandle = setTimeout(() => {
      state.timedOut = true;
      appendEvent(state, { stream: "system", type: "system", text: "Run timed out." }).catch(() => {});
      endChild(state).catch(() => {});
    }, clampTimeoutMs(plan.timeoutMs));

    // Node emits "error" (not a thrown exception) for failures like a
    // missing executable; "close" may never follow in that case, so both
    // paths finish the run, guarded so only the first one settles it.
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      output.flush().catch(() => {});
      finishRun(state, { status: "failed", error: error?.message || "Process error." })
        .catch(() => {})
        .finally(() => state.markDone());
    });

    // An event-listener's returned promise is never awaited by Node, so any
    // rejection here (e.g. the run folder was removed) would be an unhandled
    // rejection that can crash the server. Storage failures are contained and
    // subscribers are still told the run ended.
    child.once("close", async (code, signal) => {
      if (settled) return;
      settled = true;
      try {
        await output.flush({ exitCode: code, signal });
      } catch {
        // output storage is best-effort once the process has exited
      }
      const status = state.timedOut
        ? "timed_out"
        : state.meta.status === "stopped"
          ? "stopped"
          : code === 0
            ? "succeeded"
            : "failed";
      try {
        await finishRun(state, { status, exitCode: code, signal });
      } catch {
        state.meta.status = status;
        broadcast(state, { type: "end", status });
      } finally {
        state.markDone();
      }
    });

    if (stdinMode === "pipe") {
      child.stdin.on("error", () => {
        // the child may exit before reading its input; that is not our error
      });
      child.stdin.write(plan.stdin);
      // plan.keepStdinOpen: the program reads its job from the first line and treats the pipe closing as "stop".
      if (!plan.keepStdinOpen) child.stdin.end();
    }

    await startWrites.catch(() => {});

    return { ...meta };
  }

  // Writes one JSON line on the open input pipe of a running run (how the server answers a question a runner asked).
  // Only for a run that is still going AND kept its input open (plan.keepStdinOpen). Any trouble is false, never a crash.
  function sendToRun(id, object) {
    const state = runs.get(id);
    if (!state || !ACTIVE_STATUSES.has(state.meta.status) || !state.plan?.keepStdinOpen) return false;
    const child = state.child;
    const pipe = child?.stdin;
    if (!child || child.exitCode !== null || child.signalCode !== null || !pipe || pipe.destroyed || pipe.writableEnded) return false;
    if (!object || typeof object !== "object" || Array.isArray(object)) return false;
    try {
      const line = `${JSON.stringify(object)}\n`;
      pipe.write(line);
      return true;
    } catch {
      return false;
    }
  }

  async function stopRun(id) {
    const state = runs.get(id);
    if (!state) {
      const dir = await runsDir();
      return readRunMeta(dir, id);
    }
    if (!ACTIVE_STATUSES.has(state.meta.status)) {
      return { ...state.meta };
    }
    state.meta.status = "stopped";
    await appendEvent(state, { stream: "system", type: "system", text: "Stop requested." });
    await enqueue(state, () => persistMeta(state));
    await endChild(state);
    await waitUntilDone(state);
    state.over = true; // also when the program never reported its end: nobody waits for ever
    return { ...state.meta };
  }

  // Ends a run's program, politely first. Used by Stop, the time limit and shutting down, so all three behave alike:
  //   1. plan.beforeStop(meta): the adapter's own way to end the work (for Hermes: ask its gateway to interrupt it,
  //      because killing the window leaves the work running). Bounded, and never throws.
  //   2. plan.gracefulStopMs: close the program's input and give it that long to end by itself and say so.
  //   3. Whatever is still there is killed, with everything it started.
  // A plan with neither field goes straight to step 3, as it always did. A second call while one is under way waits for
  // the same round instead of starting another.
  function endChild(state, { shutdown = false } = {}) {
    if (state.ending) return state.ending;
    state.ending = (async () => {
      const plan = state.plan || {};
      if (typeof plan.beforeStop === "function") {
        let timer;
        try {
          await Promise.race([
            Promise.resolve().then(() => plan.beforeStop({ ...state.meta })),
            new Promise((resolve) => {
              timer = setTimeout(resolve, shutdown ? SHUTDOWN_BEFORE_STOP_MS : BEFORE_STOP_MS);
            })
          ]);
        } catch {
          // best-effort: a failing adapter step must not keep the program running
        } finally {
          clearTimeout(timer);
        }
      }
      const child = state.child;
      const gone = () => !child || child.exitCode !== null || child.signalCode !== null;
      const graceMs = Number(plan.gracefulStopMs);
      if (graceMs > 0 && !gone()) {
        try {
          child.stdin?.end();
        } catch {
          // the pipe may already be closed
        }
        await waitUntilDone(state, shutdown ? Math.min(graceMs, SHUTDOWN_GRACE_MS) : graceMs);
      }
      // Old plans: always, as before (a grandchild can outlive its parent). New ones: only if the program is still there.
      const polite = typeof plan.beforeStop === "function" || graceMs > 0;
      if (child?.pid && (!polite || !gone())) await killProcessTree(child.pid);
    })();
    return state.ending;
  }

  // Bounded: a process that somehow never reports "close" must not hang stop().
  function waitUntilDone(state, timeoutMs = 3000) {
    let timer;
    return Promise.race([
      state.done,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
  }

  async function getRun(id) {
    const state = runs.get(id);
    if (state) return { ...state.meta };
    const dir = await runsDir();
    return readRunMeta(dir, id);
  }

  // The task text this run was started with (null for runs that did not save one).
  async function readPrompt(id) {
    const dir = await runsDir();
    return readRunPrompt(dir, id);
  }

  // Writes a few facts onto a run after it has ended (ANNOTATE_KEYS only), for
  // example which run continued it. Returns the run's meta, or null.
  async function annotateRun(id, patch = {}) {
    const apply = (meta) => {
      for (const key of ANNOTATE_KEYS) {
        if (patch[key] !== undefined) meta[key] = patch[key];
      }
    };
    const state = runs.get(id);
    if (state) {
      apply(state.meta);
      await enqueue(state, () => persistMeta(state));
      return { ...state.meta };
    }
    const dir = await runsDir();
    const meta = await readRunMeta(dir, id);
    if (!meta) return null;
    apply(meta);
    await writeRunMeta(dir, meta);
    return meta;
  }

  async function listRuns({ limit = 100, agentId, kind } = {}) {
    const dir = await runsDir();
    const ids = await listRunIds(dir);
    const metas = [];
    for (const runId of ids) {
      const state = runs.get(runId);
      const meta = state ? state.meta : await readRunMeta(dir, runId);
      if (meta) metas.push(meta);
    }
    const filtered = metas.filter(
      (meta) => (!agentId || meta.agentId === agentId) && (!kind || meta.kind === kind)
    );
    filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const cappedLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
    return filtered.slice(0, cappedLimit);
  }

  async function readEvents(id, fromSeq = 0) {
    const state = runs.get(id);
    const dir = state ? state.dir : await runsDir();
    return readRunEvents(dir, id, fromSeq);
  }

  function subscribe(id, onEvent) {
    const state = runs.get(id);
    if (!state) return () => {};
    state.subscribers.add(onEvent);
    return () => state.subscribers.delete(onEvent);
  }

  // Resolves with the run's final meta once it is terminal. Subscribes first
  // and checks the status second, so a run that ends in between can never be
  // missed. Options: `signal` (an AbortSignal; rejects with an AbortError) and
  // `timeoutMs` (resolves with whatever the meta is by then, still running or
  // not, so a caller never hangs forever).
  function waitForRun(id, { signal, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let poll = null;
      let unsubscribe = () => {};

      function cleanup() {
        unsubscribe();
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        signal?.removeEventListener("abort", onAbort);
      }
      function settle(fn, value) {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      }
      function onAbort() {
        const error = new Error("Waiting for the run was aborted.");
        error.name = "AbortError";
        settle(reject, error);
      }
      async function check() {
        try {
          // Stop writes "stopped" down first and ends the program after that. Until it has ended, its last lines are missing
          // (for Hermes: whether it confirmed that the work ended), so the run is not over yet.
          const own = runs.get(id);
          if (own?.meta.status === "stopped" && !own.over) return;
          const run = await getRun(id);
          if (run && TERMINAL_RUN_STATUSES.has(run.status)) settle(resolve, run);
        } catch (error) {
          settle(reject, error);
        }
      }

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      unsubscribe = subscribe(id, (event) => {
        if (event?.type === "end") check();
      });
      runs.get(id)?.done.then(check);
      poll = setInterval(check, WAIT_POLL_MS);
      poll.unref?.();
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          getRun(id).then(
            (run) => settle(resolve, run),
            (error) => settle(reject, error)
          );
        }, timeoutMs);
        timer.unref?.();
      }
      check();
    });
  }

  async function recoverStaleRuns() {
    const dir = await runsDir();
    const ids = await listRunIds(dir);
    for (const id of ids) {
      if (runs.has(id)) continue; // owned by this process already
      const meta = await readRunMeta(dir, id);
      if (!meta || !ACTIVE_STATUSES.has(meta.status)) continue;
      meta.status = "interrupted";
      meta.endedAt = meta.endedAt || new Date().toISOString();
      await writeRunMeta(dir, meta);
      const seq = await countRunEvents(dir, id);
      const event = {
        seq,
        t: new Date().toISOString(),
        stream: "system",
        type: "system",
        text: "Run marked interrupted after a server restart."
      };
      await appendRunEventLine(dir, id, `${JSON.stringify(event)}\n`);
    }
  }

  async function stopAll() {
    const active = [...runs.values()].filter((state) => ACTIVE_STATUSES.has(state.meta.status));
    await Promise.all(
      active.map(async (state) => {
        state.meta.status = "stopped";
        await appendEvent(state, { stream: "system", type: "system", text: "Agent OS is shutting down." });
        await enqueue(state, () => persistMeta(state));
        await endChild(state, { shutdown: true });
        await waitUntilDone(state);
        state.over = true;
      })
    );
  }

  return {
    startRun,
    stopRun,
    sendToRun,
    getRun,
    readPrompt,
    annotateRun,
    listRuns,
    readEvents,
    subscribe,
    waitForRun,
    recoverStaleRuns,
    stopAll
  };
}

let defaultManager = null;

export function getRunManager() {
  if (!defaultManager) defaultManager = createRunManager();
  return defaultManager;
}
