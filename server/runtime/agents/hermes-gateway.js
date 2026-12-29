// A small client for Hermes's own background gateway.
//
// `hermes chat` is only a window onto that gateway: the work runs inside it, so ending the window does not end the
// work. To really stop a run, a client has to talk to the gateway itself. The documented way is
// `hermes gateway attach --json`, which prints the address of the gateway's socket and a single-use credential
// (valid for about 30 seconds) in the list of "protocols". We open the socket with it and speak JSON-RPC 2.0.
//
// This file depends on nothing else in the server, so the task runner (hermes-task-runner.mjs) can be bundled with it.
// The credential is never printed, logged or put into an error message: every error text below is written by hand.
import { execFile } from "node:child_process";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DEFAULT_ATTACH_TIMEOUT_MS = 20 * 1000;
const DEFAULT_RPC_TIMEOUT_MS = 15 * 1000;

function plainError(message, extra = {}) {
  const error = new Error(message);
  Object.assign(error, extra);
  return error;
}

// The arguments of the attach command. `--start` starts the gateway when none is running.
export function attachArgs({ start = false, timeoutSeconds } = {}) {
  const args = ["gateway", "attach", "--json"];
  if (start) args.push("--start");
  if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) args.push("--timeout", String(Math.ceil(timeoutSeconds)));
  return args;
}

// What `hermes gateway attach --json` printed -> { url, protocols }. Older versions named the fields ws_url and
// subprotocols, so both spellings count. Only a socket on this computer is accepted: the credential must never be
// sent to another machine. Throws an error whose text holds none of the output.
export function parseAttach(stdout) {
  const text = String(stdout ?? "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Other lines may come before or after the object; take the last line that is one.
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{"));
    for (const line of lines.reverse()) {
      try {
        data = JSON.parse(line);
        break;
      } catch {
        data = null;
      }
    }
  }
  if (!data || typeof data !== "object") throw plainError("Hermes did not say where its gateway is.");
  const url = String(data.url ?? data.ws_url ?? "");
  const raw = data.protocols ?? data.subprotocols;
  const protocols = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []).filter((p) => typeof p === "string" && p);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw plainError("Hermes gave a gateway address that cannot be read.");
  }
  if (parsed.protocol !== "ws:" || !LOCAL_HOSTS.has(parsed.hostname)) {
    throw plainError("Hermes gave a gateway address that is not on this computer, so Agent OS did not use it.");
  }
  if (!protocols.length) throw plainError("Hermes gave no way to sign in to its gateway.");
  return { url, protocols };
}

// Hermes ends `gateway attach` without a gateway with a verdict line "gateway <state>: <reason>" (state: absent, starting,
// draining, inaccessible, incompatible or conflict). With --json it goes to stderr and, as "message", into the JSON on
// stdout; the exit code is 5 for absent AND for starting, so only the word says which. "absent" is the one state that
// means nothing holds the gateway's lock. -> true only for a line that starts with "gateway absent".
export function saysGatewayAbsent(stdout, stderr) {
  const lines = [];
  for (const text of [stderr, stdout]) {
    for (const line of String(text ?? "").split(/\r?\n/)) {
      lines.push(line);
      if (line.trim().startsWith("{")) {
        try {
          const message = JSON.parse(line)?.message;
          if (typeof message === "string") lines.push(...message.split(/\r?\n/));
        } catch {
          // not JSON: the plain line was already added
        }
      }
    }
  }
  return lines.some((line) => /^gateway absent(?::|\s|$)/.test(line.trim()));
}

// `noGateway` is set only on positive proof: the command ended by itself (an exit code, not a timeout, a signal or a
// missing program) AND said "gateway absent". Anything else may be a slow or busy Hermes that still works.
function runAttach(hermesPath, args, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(hermesPath, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      // The error's own text can hold the command's output, so it is never passed on.
      if (error) {
        const endedByItself = typeof error.code === "number" && !error.killed && !error.signal;
        const noGateway = endedByItself && saysGatewayAbsent(stdout, stderr);
        reject(plainError("Hermes could not attach to its gateway.", { attachFailed: true, ...(noGateway ? { noGateway: true } : {}) }));
      } else resolve(String(stdout));
    });
  });
}

function openSocket(WebSocketImpl, url, protocols, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new WebSocketImpl(url, protocols);
    } catch {
      reject(plainError("Agent OS could not open the Hermes gateway connection."));
      return;
    }
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        // already gone
      }
      reject(plainError("The Hermes gateway did not answer in time."));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(plainError("Agent OS could not open the Hermes gateway connection."));
    });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      reject(plainError("The Hermes gateway closed the connection."));
    });
  });
}

// Attaches, opens the socket and returns a small object to talk through:
//   rpc(method, params, { timeoutMs })  resolves with the result; rejects with an Error that has .code and .data
//   onEvent(fn)                         fn gets each event (the "params" of a message that has no id)
//   closed                              a promise that resolves once the connection is gone
//   close()
export async function connectGateway({ hermesPath, env, start = false, timeoutMs = DEFAULT_ATTACH_TIMEOUT_MS, WebSocketImpl } = {}) {
  const Impl = WebSocketImpl || globalThis.WebSocket;
  if (typeof Impl !== "function") throw plainError("This needs Node 22 or newer.");
  const stdout = await runAttach(hermesPath, attachArgs({ start, timeoutSeconds: timeoutMs / 1000 }), env, timeoutMs);
  const { url, protocols } = parseAttach(stdout);
  const socket = await openSocket(Impl, url, protocols, timeoutMs);

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  let closedFlag = false;
  let markClosed;
  const closed = new Promise((resolve) => {
    markClosed = resolve;
  });

  function failAll(message) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(plainError(message));
      pending.delete(id);
    }
  }

  socket.addEventListener("message", (message) => {
    let data = message.data;
    if (typeof data !== "string") data = Buffer.from(data).toString("utf8");
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (frame.id !== undefined && frame.id !== null && pending.has(frame.id)) {
      const entry = pending.get(frame.id);
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.error) {
        entry.reject(
          plainError(String(frame.error.message || "The Hermes gateway refused the request."), {
            code: frame.error.code,
            data: frame.error.data
          })
        );
      } else {
        entry.resolve(frame.result);
      }
      return;
    }
    if (frame.method && frame.params && typeof frame.params === "object") {
      for (const fn of [...listeners]) {
        try {
          fn(frame.params);
        } catch {
          // a bad listener must not break the connection
        }
      }
    }
  });
  const onGone = () => {
    if (closedFlag) return;
    closedFlag = true;
    failAll("The Hermes gateway connection was lost.");
    markClosed();
  };
  socket.addEventListener("close", onGone);
  socket.addEventListener("error", onGone);

  return {
    rpc(method, params = {}, { timeoutMs: rpcTimeout = DEFAULT_RPC_TIMEOUT_MS } = {}) {
      return new Promise((resolve, reject) => {
        if (closedFlag) {
          reject(plainError("The Hermes gateway connection was lost."));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(plainError(`The Hermes gateway did not answer ${method} in time.`, { timedOut: true }));
        }, rpcTimeout);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        } catch {
          pending.delete(id);
          clearTimeout(timer);
          reject(plainError("The Hermes gateway connection was lost."));
        }
      });
    },
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    closed,
    close() {
      try {
        socket.close();
      } catch {
        // already closed
      }
      onGone();
    }
  };
}

function isStaleGeneration(error) {
  let text = "";
  try {
    text = JSON.stringify([error?.code, error?.data, error?.message]);
  } catch {
    text = String(error?.message || "");
  }
  return /stale_generation/i.test(text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What a session.resume answer says about the work: "running", "queued" (text is waiting, the work has not begun),
// "idle" (Hermes clearly says that nothing runs and nothing waits) or "unknown". Hermes answers with `running` and
// `pending`; an answer without a clear `running` is never read as "it ended".
export function workState(resumed) {
  if (resumed?.running === true) return "running";
  if (resumed?.running !== false) return "unknown";
  return Array.isArray(resumed.pending) && resumed.pending.length > 0 ? "queued" : "idle";
}

// ---- the commands a session started (a full task only) ------------------------------------------------------------
// Ending the turn does not end the commands Hermes started in the background. Hermes lists them (process.list) and can
// stop all of a session's own (process.stop). A program that detached itself (nohup, setsid) is not in that list.

// Hermes does not answer process.list / process.stop for a session that runs with its own settings (ignore_user_config): code 4001 with exactly this
// message. Nothing else counts (Hermes's other errors may be private or mean something else).
export const isUnsupported = (error) => error?.code === 4001 && error?.message === "unsupported_projection";

// -> { ok, running: [{ command }] }. ok is false when Hermes does not know the call or does not answer in the known shape;
// `why` then says how it failed (a code, never Hermes's own text: that may hold private details).
export async function listProcesses(gateway, sessionId, { timeoutMs = 3000 } = {}) {
  try {
    const answer = await gateway.rpc("process.list", { session_id: sessionId }, { timeoutMs });
    if (!Array.isArray(answer?.processes)) return { ok: false, running: [], why: "unknown answer" };
    const running = answer.processes
      .filter((entry) => entry && typeof entry === "object" && String(entry.status ?? "").toLowerCase() === "running")
      .map((entry) => ({ command: typeof entry.command === "string" ? entry.command : "" }));
    return { ok: true, running };
  } catch (error) {
    const code = Number.isInteger(error?.code) ? `code ${error.code}` : null;
    return { ok: false, running: [], why: error?.timedOut ? "no answer in time" : code || "connection lost", ...(isUnsupported(error) ? { unsupported: true } : {}) };
  }
}

// The same, asked again when it fails: one failed look must not leave the Mac locked. Reading changes nothing in Hermes.
export async function listProcessesSurely(gateway, sessionId, { timeoutMs = 3000, tries = 3, pauseMs = 500 } = {}) {
  for (let left = tries; ; left -= 1) {
    const listed = await listProcesses(gateway, sessionId, { timeoutMs });
    if (listed.ok || left <= 1) return listed;
    await sleep(pauseMs);
  }
}

// Stops the session's commands and waits until none is listed as running. -> { ended, unsupported }: `ended` is true only when Hermes itself says so;
// `unsupported` when Hermes answered with its 4001 "unsupported_projection" (it cannot say anything about this session's programs).
async function endProcessesDetailed(gateway, sessionId, { waitMs = 3000 } = {}) {
  const deadline = Date.now() + waitMs;
  const quick = { timeoutMs: Math.max(1000, waitMs) };
  try {
    await gateway.rpc("process.stop", { session_id: sessionId }, quick);
  } catch (error) {
    return { ended: false, unsupported: isUnsupported(error) }; // unknown to this Hermes, or it failed: never "ended"
  }
  for (;;) {
    const listed = await listProcesses(gateway, sessionId, quick);
    if (!listed.ok) return { ended: false, unsupported: listed.unsupported === true };
    if (!listed.running.length) return { ended: true, unsupported: false };
    if (Date.now() >= deadline) return { ended: false, unsupported: false };
    await sleep(200);
  }
}

// The same, as a plain yes / no. True only when Hermes itself says so.
export async function endProcesses(gateway, sessionId, options) {
  return (await endProcessesDetailed(gateway, sessionId, options)).ended;
}

// Interrupts a session and waits for it to stop. A session.interrupt fails with "stale_generation" unless it names
// the current generation, so session.resume always comes first and its number is the one used. The interrupt is sent
// again for a new generation (text that was still waiting has begun by then).
// `ended` is true only when Hermes itself says that nothing runs and nothing waits. With `processes` (a full task) it
// also needs the session's commands to be stopped and gone. When Hermes cannot speak about them at all (a session with its own settings: 4001
// "unsupported_projection") and the turn itself is idle, the answer says so: { ended: false, idle: true, programsUnsupported: true }.
// -> { interrupted: boolean, ended: boolean, idle?, programsUnsupported? }
export async function interruptSession(gateway, sessionId, { waitMs = 4000, processes = false, processWaitMs = 3000 } = {}) {
  const result = await interruptTurn(gateway, sessionId, { waitMs });
  if (!processes || !result.ended) return result;
  const stopped = await endProcessesDetailed(gateway, sessionId, { waitMs: processWaitMs });
  return stopped.unsupported ? { ...result, ended: false, idle: true, programsUnsupported: true } : { ...result, ended: stopped.ended };
}

async function interruptTurn(gateway, sessionId, { waitMs }) {
  let sentFor = null;
  let stale = 0;
  // A gateway that says nothing must not hold a Stop up for long.
  const quick = { timeoutMs: Math.max(1000, waitMs) };
  const deadline = Date.now() + waitMs;
  for (;;) {
    const resumed = await gateway.rpc("session.resume", { session_id: sessionId }, quick);
    const state = workState(resumed);
    if (state === "idle") return { interrupted: sentFor !== null, ended: true };
    const generation = resumed?.execution_generation;
    if (state !== "queued" && sentFor !== generation) {
      try {
        await gateway.rpc("session.interrupt", { session_id: sessionId, execution_generation: generation }, quick);
        sentFor = generation;
      } catch (error) {
        stale += 1;
        if (!isStaleGeneration(error) || stale >= 3) throw error;
        continue;
      }
    }
    if (Date.now() >= deadline) return { interrupted: sentFor !== null, ended: false };
    await sleep(200);
  }
}

// The same for callers with no connection (an ordinary run's Stop): connects, interrupts, closes. Never throws.
export async function interruptHermesSession({ hermesPath, env, sessionId, timeoutMs = 5000, processes = false }) {
  let gateway = null;
  try {
    gateway = await connectGateway({ hermesPath, env, timeoutMs });
    const result = await interruptSession(gateway, sessionId, { waitMs: Math.max(1000, timeoutMs - 1000), processes });
    return { ended: result.ended, ...(result.programsUnsupported === true ? { idle: true, programsUnsupported: true } : {}) };
  } catch (error) {
    // `noGateway`: Hermes itself said "gateway absent" (see runAttach); a slow, busy or failing attach proves nothing.
    return { ended: false, error: String(error?.message || "Hermes could not be interrupted."), ...(error?.noGateway === true ? { noGateway: true } : {}) };
  } finally {
    gateway?.close();
  }
}
