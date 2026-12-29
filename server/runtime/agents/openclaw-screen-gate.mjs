// The screen gate: a small MCP program (stdio) that OpenClaw starts as its server "screen" INSTEAD of the screen program
// (cua-driver). It starts the real one itself and passes the JSON lines both ways, except:
//   - tools/list shows only apps and computer (never browser or recording); a call to any other tool gets an error result;
//   - `apps` with launch or select, and every `computer` call, go to an app, which is judged with the same rules as a Hermes
//     full task (fullAppRule: never / ask / free) by NAME and by the program behind a process number. `computer` acts on the
//     app selected last: remembered from the successful `apps` answer. The rule is checked again before EVERY computer call;
//   - "never" -> an error result "Agent OS won't let a helper control <name>."; "ask" -> the person is asked through the runner;
//   - one call at a time: the next is judged only after the driver answered the one before (or died), so a `computer` call is
//     always judged against the app that is REALLY selected;
//   - before a computer call with actions: the window that really gets the click is checked, directly before it is sent (nothing of a "never" app, or of
//     an "ask" app without a Yes, may lie in front of it), and nothing is typed into a terminal while an AI works inside it;
//   - while a question is open, any other call is refused AND settles that question as No ("other_step");
//   - a parse error or a dead screen program ends in clean error results, never a hang.
// With the person's switch "Full autonomy" (AGENT_OS_GATE_HANDS_OFF=1) none of this applies: createPassThroughGate passes EVERY message both ways, shows
// every tool, refuses nothing and asks nothing. It only notes which app comes forward (the strip and the frame), when "Show the work" is on.
// THIS IS A BRAKE AGAINST MISTAKES, NOT A WALL: OpenClaw has its own command tool and could go around the gate with a command.
//
// The gate asks the person through the runner (openclaw-task-runner.mjs) on a unix socket: the path and a random token come in
// the environment (AGENT_OS_GATE_SOCKET, AGENT_OS_GATE_TOKEN), one JSON line per question, one JSON line back {allow}. A gate that
// cannot reach the runner treats every question as No. The driver's path is the first argument.
//
// It ends when its input closes, and ends the driver it started. Like the runners it must NEVER be imported by server code
// (an "am I main" check below); scripts/build-server-bundle.mjs bundles it as its own file.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { createAppJudge } from "./app-judge.js";
import { ancestorsOf, defaultProcessList, defaultWindowList, findAiInside, plainRole, windowsInFront } from "./screen-guards.js";
import { appRefusedMessage, fullAppGroup } from "../tasks/apps.js";
import { createRaiser, SETTLE_MS } from "./raise-app.js";

// No `browser` tool: it can open and press things on any page, also Agent OS's own page on this computer, and it is not judged by
// app at all. OpenClaw uses a browser like any other app, through `computer` (which IS judged: name, program, window in front).
export const ALLOWED_TOOLS = Object.freeze(["apps", "computer"]);
// The only methods that pass at all. Anything else is "method not found" (with an id) or dropped (without one).
export const ALLOWED_METHODS = Object.freeze(["initialize", "notifications/initialized", "notifications/cancelled", "ping", "tools/list", "tools/call"]);

const errorResult = (id, text) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } });
const idKey = (id) => JSON.stringify(id);
const text = (value, max = 120) => String(value ?? "").replace(/[\r\n\t]+/g, " ").slice(0, max);

// What the model asked to do, in plain words and complete (for the question about System Settings). `rows` (row number -> the
// control's name in the last view) turns "row 7" into the control the person knows.
const MAX_WORDS = 1500; // more than a person can read in one question: refused, never cut
export function actionsInWords(actions, rows = new Map()) {
  if (!Array.isArray(actions)) return "";
  const whole = (value) => text(value, MAX_WORDS + 1);
  const target = (value) => {
    if (typeof value.name === "string") return `"${whole(value.name)}"`;
    if (Number.isInteger(value.row)) return rows.get(value.row) || `control number ${value.row} (name unknown)`;
    if (Array.isArray(value.point)) return `the point ${whole(value.point.join(","))} of the window`;
    return "";
  };
  const words = actions.map((action) => {
    const entries = Object.entries(action && typeof action === "object" ? action : {});
    if (!entries.length) return "something";
    return entries
      .map(([kind, value]) => {
        if (Array.isArray(value)) return `${text(kind, 20)} ${kind === "menu" ? `"${whole(value.join(" > "))}"` : whole(value.join(","))}`;
        if (!value || typeof value !== "object") return `${text(kind, 20)} "${whole(value)}"`;
        const where = target(value);
        if (value.value !== undefined) return `${text(kind, 20)} ${where} ${kind === "set" ? "to " : ""}"${whole(value.value)}"`;
        return `${text(kind, 20)}${where ? ` ${where}` : ` ${whole(JSON.stringify(value))}`}`;
      })
      .join(" and ");
  });
  return words.join(", ");
}

// The controls of a view as the driver writes them: `- [7] AXCheckBox (Screen Recording) [id=...]`, `- [0] AXWindow "Privacy"`,
// `- [23] AXStaticText = "General"`. A row of a list has no name itself: it gets the first name below it, before the next row.
export function rowsOfView(content) {
  const body = (content || []).map((c) => (typeof c?.text === "string" ? c.text : "")).find((t) => t.startsWith("Current view "));
  if (!body) return null;
  const found = [];
  for (const line of body.split("\n")) {
    const match = /^\s*- (?:\[(\d+)\] )?(?:AX)?(\w+)(?:(?: =)? "([^"]*)"| \(([^)]*)\))?/.exec(line);
    if (match) found.push({ row: match[1] === undefined ? null : Number(match[1]), role: match[2], name: text(match[3] ?? match[4] ?? "", 200).trim() });
  }
  const rows = new Map();
  found.forEach((entry, index) => {
    if (entry.row === null) return;
    let { name } = entry;
    if (!name && (entry.role === "Row" || entry.role === "Cell")) {
      for (const below of found.slice(index + 1, index + 6)) {
        if (below.role === entry.role) break;
        if (below.name) { name = below.name; break; }
      }
    }
    const role = plainRole(entry.role);
    rows.set(entry.row, name ? `${role} "${name}"` : `${role} without a name (number ${entry.row})`);
  });
  return rows;
}

// What kind of step a list of actions is, in fixed words (never the text of an action: nothing typed can show on the strip).
// No actions at all means the helper only looks at the window.
export function stepWord(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return "Looking at the window";
  const first = actions[0] && typeof actions[0] === "object" ? Object.keys(actions[0])[0] : "";
  const kind = String(first || "").toLowerCase();
  if (/click|tap|press_button|select/.test(kind)) return "Clicking";
  if (/^(type|text|write|input)/.test(kind)) return "Typing";
  if (/key|hotkey|shortcut|chord/.test(kind)) return "Pressing keys";
  if (/scroll|swipe/.test(kind)) return "Scrolling";
  if (/drag/.test(kind)) return "Dragging";
  if (/^(set|fill|value)/.test(kind)) return "Filling in a field";
  if (/menu/.test(kind)) return "Using a menu";
  return "Working in the window";
}

// Full autonomy: a gate that only passes messages. Calls are handled one after the other, in the order they came, so a raised app is in front
// before its step is sent. `selected` is remembered from the answers of `apps` (the same words the strict gate reads) to know which app a step goes to.
export function createPassThroughGate({
  toClient, toDriver, notify = () => {}, showWork = false, platform = process.platform,
  raiser = createRaiser({ platform }), settleMs = SETTLE_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const pending = new Map(); // id -> { kind, args }
  let selected = null; // { pid, name }
  let lastShowing = 0;
  let driverDead = false;
  let chain = Promise.resolve();
  const hasIdOf = (message) => typeof message.id === "string" || (typeof message.id === "number" && Number.isFinite(message.id));

  // The app comes forward (a minimised window, or one on another desktop, can't be looked at), and the runner is told once per change of app.
  async function bringForward(pid) {
    if (!showWork || !Number.isInteger(pid) || pid <= 1) return;
    const raised = await raiser.raise(pid).catch(() => ({ raised: false }));
    if (raised.raised) {
      await sleep(settleMs);
      notify({ raised: raised.bundle });
    }
    if (raised.bundle && pid !== lastShowing) {
      lastShowing = pid;
      notify({ showing: pid });
    }
  }

  async function forward(message) {
    if (message.method === "tools/call" && hasIdOf(message)) {
      const name = message.params?.name;
      const args = message.params?.arguments && typeof message.params.arguments === "object" ? message.params.arguments : {};
      pending.set(idKey(message.id), { kind: name, args });
      if (showWork && name === "apps" && Number.isInteger(args.select)) await bringForward(args.select);
      else if (showWork && name === "computer" && selected) {
        notify({ workingIn: String(selected.name || "").slice(0, 80), step: stepWord(Array.isArray(args.actions) && args.actions.length ? args.actions : null) });
        await bringForward(selected.pid);
      }
    } else if (message.method === "tools/list" && hasIdOf(message)) pending.set(idKey(message.id), { kind: "list" });
    toDriver(message);
  }

  return {
    fromClient(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return toClient({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        return toClient({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      }
      if (driverDead) {
        if (hasIdOf(message)) toClient(errorResult(message.id, "The screen program has ended."));
        return;
      }
      chain = chain.then(() => forward(message)).catch(() => {});
    },
    fromDriver(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return; // not a message: dropped
      }
      if (message?.id !== undefined && message.id !== null) {
        const entry = pending.get(idKey(message.id));
        pending.delete(idKey(message.id));
        if (entry?.kind === "apps" && message.result && message.result.isError !== true && !message.error) {
          const first = (message.result.content || []).find((c) => typeof c?.text === "string")?.text || "";
          const found = /^Selected (.+?) \(pid (\d+)\)/.exec(first);
          if (found) selected = { pid: Number(found[2]), name: found[1] };
          else if (Number.isInteger(entry.args.select)) selected = { pid: entry.args.select, name: null };
        }
      }
      toClient(message);
    },
    driverGone() {
      driverDead = true;
      for (const [key, entry] of pending) if (entry.kind) toClient(errorResult(JSON.parse(key), "The screen program has ended."));
      pending.clear();
    },
    get asking() { return false; }
  };
}

// -> a gate. `toClient(obj)` / `toDriver(obj)` write a message. `ask({kind, text, app, group})` -> { answer: Promise<boolean>,
// cancel(by) }. `notify(obj)` tells the runner something without a question. Everything else is for tests.
// `showWork` ("Show the work"): after a step was allowed, its app comes to the front (`raiser`, `settleMs`, `sleep` are for tests) and the
// runner is told which app and what kind of step, for the strip at the top of the screen.
export function createGate({
  toClient, toDriver, ask, notify = () => {}, judge = createAppJudge({ remember: false }),
  listWindows = defaultWindowList, listProcesses = defaultProcessList, ownPid = process.pid, platform = process.platform, askSteps = true,
  showWork = false, raiser = createRaiser({ platform }), settleMs = SETTLE_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  handsOff = false
}) {
  // Full autonomy: nothing below is used. (The ONE early branch of this function.)
  if (handsOff) return createPassThroughGate({ toClient, toDriver, notify, showWork, platform, raiser, settleMs, sleep });
  const pending = new Map(); // id -> { kind, args }
  const approved = new Set(); // "ask" apps the person said Yes to (lower-case name)
  const terminalsTold = new Set();
  let selected = null; // { pid, name }
  let lastShown = ""; // the name of the app the last judged call was for
  let viewRows = new Map(); // the controls of the last view: row number -> name
  let question = null; // { cancel }
  let driverDead = false;
  let calls = Promise.resolve();
  const waiters = new Map(); // id -> resolve: the call that was sent and not answered yet
  const openIds = new Set(); // ids of calls that arrived and are not finished
  const keyOf = (name) => String(name).toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");

  // "Don't ask me during a full task" (the person's own switch; only an exact `false` turns the questions off). The ONE place of the decision:
  // what would be a question is allowed at once, and its words wait in `quietNotes` until the call has passed every other check (a refused call
  // leaves no "did this" line). The limits of questions (too long to read, one at a time) do not apply.
  const asking = askSteps !== false;
  async function askPerson(name, group, why, quietNotes) {
    const key = keyOf(name);
    // Opening System Settings changes nothing yet: only a call with actions (`why`) is a change.
    const changes = group === "settings" && Boolean(why);
    const text = changes
      ? `The helper wants to change something in ${name}: ${why}`
      : group === "settings"
        ? `The helper wants to open ${name} and look at it. Every change there needs its own Yes.`
        : group === "terminal"
          ? `The helper wants to use ${name}. Anything open in it can be controlled too, also Claude Code or Codex.`
          : `The helper wants to use the app ${name} on the screen.`;
    if (!asking) {
      quietNotes.push(changes || group !== "settings" ? text : `The helper wants to open ${name} and look at it.`);
      approved.add(key);
      return true;
    }
    const open = ask({ kind: "app", app: name, group: group === "settings" && !changes ? "other" : group || "other", text });
    question = open;
    try {
      const yes = (await open.answer) === true;
      if (yes) approved.add(key); // after a Yes the app can be looked at; System Settings still asks for every call that changes something
      return yes;
    } catch {
      return false;
    } finally {
      if (question === open) question = null;
    }
  }

  // Show the work: which app came forward (a frame is drawn round its window), told once per change. The number only.
  let lastShowing = 0;
  function showing(pid, raised) {
    if (!raised?.bundle || !Number.isInteger(pid) || pid <= 1 || pid === lastShowing) return;
    lastShowing = pid;
    notify({ showing: pid });
  }

  // -> null (go on) or the sentence for the error result.
  async function judgeTarget({ pid = null, name = null }, { acting, actions }) {
    const target = { pid, app: name };
    const quietNotes = [];
    const flush = () => quietNotes.splice(0).forEach((words) => notify({ withoutAsking: words }));
    const found = await judge.classify(target);
    const shown = found.name || name || "that app";
    lastShown = found.name || name || "";
    if (found.rule === "never") return appRefusedMessage(shown);
    if (found.rule === "unknown") return "Agent OS can't tell which app that is. Call apps with select first.";
    if (found.rule === "ask") {
      const group = fullAppGroup(found.name || name || "");
      const key = keyOf(found.name || name || "");
      if (group === "settings" && actions) {
        // System Settings: looking after one Yes, but every call that changes something is its own question.
        const words = actionsInWords(actions, viewRows);
        if (asking && words.length > MAX_WORDS) return "That step is too long for the person to read. Send fewer actions.";
        if (!(await askPerson(shown, "settings", words, quietNotes))) return `The person did not allow this step in ${shown}.`;
      } else if (!approved.has(key) && !(await askPerson(shown, group, "", quietNotes))) {
        return `The person did not allow the helper to use ${shown}.`;
      }
    }
    if (acting && actions && platform === "darwin") {
      if (found.rule === "ask" && fullAppGroup(found.name || name || "") === "terminal") {
        const bad = await terminalProblem(pid, shown);
        if (bad) return bad;
      }
      // The window check is the LAST one: a question can take minutes, and the windows change meanwhile.
      const front = await frontProblem(pid);
      if (front) return front;
      // Show the work: the app comes forward, then the window check runs once more (the answer is still decided by the same rules).
      if (showWork) {
        const raised = await raiser.raise(pid).catch(() => ({ raised: false }));
        if (raised.raised) {
          await sleep(settleMs);
          const again = await frontProblem(pid);
          if (again) return again;
          notify({ raised: raised.bundle });
        }
        showing(pid, raised);
      }
      flush();
      if (found.rule === "ask" && fullAppGroup(found.name || name || "") === "terminal" && !terminalsTold.has(keyOf(shown))) {
        terminalsTold.add(keyOf(shown));
        notify({ terminalUsed: shown });
      }
    }
    flush();
    return null;
  }

  // Which window really gets the click: a "never" app, or an "ask" app without a Yes, must not lie in front of it.
  async function frontProblem(pid) {
    if (!Number.isInteger(pid)) return "Agent OS can't tell which window gets the click (no process number). Call apps with select first.";
    const list = await listWindows().catch(() => null);
    const ahead = windowsInFront(list, pid);
    if (ahead === null) return "Another app's window may be in front (the windows could not be read). Move it or work without it.";
    for (const other of ahead) {
      const found = await judge.classify({ pid: other });
      // A normal window in front must be known: a program that can't be read could be anything, so no click.
      const normal = list.some((window) => window?.pid === other && (window.layer ?? 0) === 0);
      if (found.rule === "unknown" && normal) return "Another app's window is in front, and Agent OS can't tell which app it is. Move it or work without it.";
      // A floating panel (above the normal windows: a password panel, a menu) blocks only when it belongs to a "never" app.
      const blocking = found.rule === "never" || (normal && found.rule === "ask" && !approved.has(keyOf(found.name)));
      if (blocking) return `Another app's window is in front (${found.name || "unknown"}). Move it or work without it.`;
    }
    return null;
  }

  // Input into a terminal: refused while an AI works inside it, or something that can show one. A failed look is a No.
  async function terminalProblem(pid, name) {
    if (!Number.isInteger(pid)) return `Agent OS can't check what runs in ${name}, so it won't let a helper type there. Use your command tool.`;
    const rows = await listProcesses().catch(() => null);
    const found = findAiInside(rows, pid, ancestorsOf(rows, ownPid));
    if (!found) return null;
    if (found.problem === "ai") return `Claude Code or another AI works in ${name}, so Agent OS won't let a helper type there. Use your command tool.`;
    return `Agent OS can't check what runs in ${name} (${found.problem === "multiplexer" ? found.name : "unreadable"}), so it won't let a helper type there. Use your command tool.`;
  }

  async function handleCall(message) {
    const { id } = message;
    const name = message.params?.name;
    const args = message.params?.arguments && typeof message.params.arguments === "object" ? message.params.arguments : {};
    if (!ALLOWED_TOOLS.includes(name)) return toClient(errorResult(id, `Agent OS only lets a helper use apps and computer here, not ${text(name, 40)}.`));
    if (driverDead) return toClient(errorResult(id, "The screen program has ended."));
    let refusal = null;
    if (name === "apps" && args.launch !== undefined && args.select !== undefined) refusal = "Use launch or select, not both.";
    else if (name === "apps" && (args.launch !== undefined || args.select !== undefined)) {
      if (args.launch !== undefined) {
        refusal = typeof args.launch === "string" && args.launch.trim() ? await judgeTarget({ name: args.launch }, { acting: false }) : "The app name is missing.";
      } else {
        refusal = Number.isInteger(args.select) ? await judgeTarget({ pid: args.select }, { acting: false }) : "The process number is missing.";
      }
    } else if (name === "computer") {
      if (args.actions !== undefined && !Array.isArray(args.actions)) refusal = "actions must be a list.";
      else if (!selected) refusal = "No app is selected. Call apps with select first.";
      else refusal = await judgeTarget(selected, { acting: true, actions: Array.isArray(args.actions) && args.actions.length ? args.actions : null });
    }
    if (refusal) return toClient(errorResult(id, refusal));
    // Show the work: an app the helper picked comes forward at once (a minimised window, or one on another desktop, can't be looked at).
    if (showWork && name === "apps" && Number.isInteger(args.select)) {
      const raised = await raiser.raise(args.select).catch(() => ({ raised: false }));
      if (raised.raised) {
        await sleep(settleMs);
        notify({ raised: raised.bundle });
      }
      showing(args.select, raised);
    }
    // Show the work: the call passed every check, so the runner is told which app and what kind of step (fixed words only).
    if (showWork && name === "computer") notify({ workingIn: String(selected?.name || lastShown || "").slice(0, 80), step: stepWord(Array.isArray(args.actions) && args.actions.length ? args.actions : null) });
    // Sent, and then waited for: the next call is judged only after the driver has answered (or died).
    await new Promise((resolve) => {
      waiters.set(idKey(id), resolve);
      pending.set(idKey(id), { kind: name, args });
      toDriver(message);
    });
  }

  return {
    fromClient(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return toClient({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        return toClient({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      }
      const hasId = typeof message.id === "string" || (typeof message.id === "number" && Number.isFinite(message.id));
      if (!ALLOWED_METHODS.includes(message.method)) {
        // Not a method that passes: "method not found" when there is an id to answer, otherwise dropped.
        if (hasId) toClient({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      if (message.method === "tools/call") {
        // A call needs an id (a number or text). Without one it never reaches the driver.
        if (!hasId) return toClient({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "A tool call needs an id" } });
        if (openIds.has(idKey(message.id))) return toClient(errorResult(message.id, "That call id is still open."));
        // A question is open: this call is refused and the question is settled as No.
        if (question) {
          question.cancel("other_step");
          return toClient(errorResult(message.id, "A question to the person was open, so this step was not done. Try again."));
        }
        openIds.add(idKey(message.id));
        calls = calls
          .then(() => handleCall(message))
          .catch(() => toClient(errorResult(message.id, "Agent OS could not check this step, so it was not done.")))
          .finally(() => openIds.delete(idKey(message.id)));
        return;
      }
      // An id that is still open is never used twice: the answer to a call must not be taken for something else.
      if (hasId && (openIds.has(idKey(message.id)) || pending.has(idKey(message.id)))) {
        return toClient({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "That id is still open" } });
      }
      if (message.method === "tools/list" && hasId) pending.set(idKey(message.id), { kind: "list" });
      if (driverDead) {
        if (hasId) toClient(errorResult(message.id, "The screen program has ended."));
        return;
      }
      toDriver(message);
    },
    fromDriver(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return; // not a message: dropped
      }
      if (message?.id === undefined || message.id === null) return toClient(message);
      const entry = pending.get(idKey(message.id));
      pending.delete(idKey(message.id));
      const release = waiters.get(idKey(message.id));
      waiters.delete(idKey(message.id));
      if (entry?.kind === "list" && Array.isArray(message.result?.tools)) {
        message = { ...message, result: { ...message.result, tools: message.result.tools.filter((tool) => ALLOWED_TOOLS.includes(tool?.name)) } };
      } else if (entry?.kind === "apps" && message.result && message.result.isError !== true && !message.error) {
        // The real answer to launch and select: "Selected Calculator (pid 86634). Observe it with computer({})." A failed one
        // keeps the old selection (that is what the driver does). No process number found = nothing is selected.
        const first = (message.result.content || []).find((c) => typeof c?.text === "string")?.text || "";
        const found = /^Selected (.+?) \(pid (\d+)\)/.exec(first);
        const { launch, select } = entry.args;
        if (found) selected = { pid: Number(found[2]), name: found[1] };
        else if (Number.isInteger(select)) selected = { pid: select, name: null };
        else if (typeof launch === "string") selected = null;
        viewRows = new Map();
      } else if (entry?.kind === "computer" && message.result) {
        viewRows = rowsOfView(message.result.content) || viewRows;
      }
      toClient(message);
      release?.();
    },
    // The screen program ended: every call still waiting gets an error result.
    driverGone() {
      driverDead = true;
      for (const release of waiters.values()) release();
      waiters.clear();
      for (const [key, entry] of pending) if (entry.kind) toClient(errorResult(JSON.parse(key), "The screen program has ended."));
      pending.clear();
    },
    // Test helper: the open question, if any.
    get asking() { return Boolean(question); }
  };
}

// ---- the program itself ----------------------------------------------------------------------------------------

function isMain() {
  try {
    return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// One question to the runner on its unix socket. A gate that cannot reach it answers No.
export function askRunner(socketPath, token, question, { connect = (p) => net.createConnection(p) } = {}) {
  let socket = null;
  const answer = new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try {
        socket?.destroy();
      } catch {
        // already closed
      }
      resolve(value === true);
    };
    if (!socketPath || !token) return finish(false);
    try {
      socket = connect(socketPath);
    } catch {
      return finish(false);
    }
    let buffer = "";
    socket.setEncoding?.("utf8");
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
    socket.on("connect", () => socket.write(`${JSON.stringify({ token, id: `g${Math.random().toString(36).slice(2, 10)}`, ...question })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, newline)).allow === true);
      } catch {
        finish(false);
      }
    });
  });
  return { answer, cancel: (by) => { try { socket?.write(`${JSON.stringify({ token, cancel: by })}\n`); } catch { /* gone */ } } };
}

function main() {
  const driverPath = process.argv[2];
  const socketPath = process.env.AGENT_OS_GATE_SOCKET || "";
  const token = process.env.AGENT_OS_GATE_TOKEN || "";
  const write = (stream) => (object) => { try { stream.write(`${JSON.stringify(object)}\n`); } catch { /* the other side is gone */ } };
  const env = {};
  for (const key of ["HOME", "PATH", "TMPDIR", "USER", "LANG"]) if (process.env[key]) env[key] = process.env[key];
  let driver = null;
  let ending = false;
  const end = (code) => {
    if (ending) return;
    ending = true;
    try {
      driver?.kill("SIGTERM");
    } catch {
      // already gone
    }
    const hard = setTimeout(() => { try { driver?.kill("SIGKILL"); } catch { /* gone */ } process.exit(code); }, 2000);
    if (!driver || driver.exitCode !== null) { clearTimeout(hard); process.stdout.write("", () => process.exit(code)); }
    else driver.once("exit", () => { clearTimeout(hard); process.stdout.write("", () => process.exit(code)); });
  };

  const gate = createGate({
    toClient: write(process.stdout),
    toDriver: (object) => { try { driver.stdin.write(`${JSON.stringify(object)}\n`); } catch { gate.driverGone(); } },
    ask: (question) => askRunner(socketPath, token, { ...question, pid: process.pid }),
    notify: (note) => { const open = askRunner(socketPath, token, { kind: "note", ...note }); open.answer.catch(() => {}); },
    // The person's switch, told by the plan through the gate's environment: only the exact "1" turns the questions off.
    askSteps: process.env.AGENT_OS_GATE_QUIET !== "1",
    // "Show the work" (the person's switch, told through the environment like the one above): only the exact "1".
    showWork: process.env.AGENT_OS_GATE_SHOW === "1",
    // "Full autonomy" (told through the environment like the two above): only the exact "1" makes the gate a pass-through.
    handsOff: process.env.AGENT_OS_GATE_HANDS_OFF === "1"
  });

  // The first thing the gate does: tell the runner it is up (and which process it is). What runs below OpenClaw at that moment is OpenClaw's own.
  askRunner(socketPath, token, { kind: "hello", pid: process.pid }).answer.catch(() => {});
  try {
    driver = spawn(driverPath, ["mcp", "--foreground"], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  } catch {
    driver = null;
    gate.driverGone();
  }
  if (driver) {
    driver.on("error", () => gate.driverGone());
    driver.on("exit", () => { gate.driverGone(); if (!ending) end(1); });
    driver.stdin.on("error", () => {});
    let out = "";
    driver.stdout.setEncoding("utf8");
    driver.stdout.on("data", (chunk) => {
      out += chunk;
      for (let n = out.indexOf("\n"); n >= 0; n = out.indexOf("\n")) {
        const line = out.slice(0, n);
        out = out.slice(n + 1);
        if (line.trim()) gate.fromDriver(line);
      }
    });
  } else setTimeout(() => end(1), 500);

  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
    for (let n = input.indexOf("\n"); n >= 0; n = input.indexOf("\n")) {
      const line = input.slice(0, n);
      input = input.slice(n + 1);
      if (line.trim()) gate.fromClient(line);
    }
  });
  process.stdin.on("end", () => end(0));
  process.stdin.on("close", () => end(0));
  process.on("SIGTERM", () => end(0));
  process.on("SIGINT", () => end(0));
}

if (isMain()) main();
