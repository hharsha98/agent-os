// The small program a handed-over Hermes task runs as. Agent OS starts it as `node hermes-task-runner.mjs`, writes one
// line of JSON on its standard input (the job), and keeps that pipe open.
//
// Why it exists: Hermes does its work inside its own background gateway, and `hermes chat` is only a window onto it.
// Killing the window leaves the work running. So this program talks to the gateway itself (see hermes-gateway.js),
// which gives us things a plain chat run cannot have:
//   1. a Stop that really stops the work and checks that it ended,
//   2. only the tool group the person approved, checked against Hermes's own list BEFORE the task text is sent
//      (Hermes's settings are not touched),
//   3. an answer to each of Hermes's questions ("may I click this?") that follows fixed rules, including that only the
//      approved apps may be looked at or acted in.
//
// With the person's switch "Full autonomy" (job.autonomy, a full task only) none of 2 and 3 applies: Hermes runs as the person set it up and every
// question is answered "once" at once. What stays is the model check, Stop, the end, what is left running, the activity and the strip.
//
// The pipe is also the dead-man's switch: when Agent OS stops this program, quits or crashes, the pipe closes, and
// the work is interrupted. It prints one JSON object per line and nothing else. No secret is ever printed.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { createAppJudge, defaultPsComm } from "./app-judge.js";
import { connectGateway, interruptHermesSession, interruptSession, listProcesses, listProcessesSurely, workState } from "./hermes-gateway.js";
import { TOOL_GROUPS } from "./hermes-task-tools.js";
import { secretPlace } from "./secret-places.js";
import { ASK_TIMEOUT_MS, createQuestionDesk, createQuietLog } from "./step-questions.js";
import { ancestorsOf, defaultProcessList, findAiInside, plainRole } from "./screen-guards.js";
import { markHidden } from "./visible-marks.js";
import { cleanUpLeftovers, createTerminalWatch, createWorkerWatch, listProcesses as listProcessesWithStart } from "./process-watch.js";
import { fullAppGroup } from "../tasks/apps.js";
import { createPidFinder, createRaiser, SETTLE_MS as RAISE_SETTLE_MS } from "./raise-app.js";

export { secretPlace, TOOL_GROUPS };

const CLARIFY_ANSWER = "Nobody can answer here. Do what you can without it, and say in your answer what was missing.";
const OPEN_APP_SETTLE_MS = 1200;
const STOP_WAIT_MS = 4000;
// The quick "can Hermes serve a model right now?" question. A slow answer is treated as no answer.
const MODEL_CHECK_MS = 20000;
// A task with its own settings: how long (in 300 ms looks) the worker's helpers get to end, and how many programs are told.
const PROGRAMS_WAIT_LOOKS = 10;
const PROGRAMS_MAX = 20;
const META_TOOLS = ["tool_search", "tool_describe", "tool_call"];

// The tools Hermes may report as switched on (session.create's info.tools), per kind of task. Web gets exactly the two
// web tools and computer exactly computer_use: a browser tool or anything else means Hermes switched on more than the
// person approved.
const SWITCHED_ON = {
  talk: ["todo", "todo_list", ...META_TOOLS], // Hermes renamed its checklist to todo_list
  web: ["web_search", "web_extract"],
  computer: ["computer_use"],
  // Everything a full task may use together: the web, files, commands, code, the screen. No browser group (its vault
  // holds logins), no memory, cron, messaging, delegation or MCP groups.
  full: [
    "web_search", "web_extract", "read_file", "write_file", "patch", "search_files", "terminal", "process_manage",
    "execute_code", "computer_use", "vision_analyze", "todo", "todo_list", ...META_TOOLS
  ]
};
// The second net (what a tool.start event may name while the task works) is exactly as tight as the first.
const TOOLS_BY_ACCESS = SWITCHED_ON;

// Kinds of task that use the screen, and so get their apps opened first.
const usesScreen = (access) => access === "computer" || access === "full";

export function allowedToolNames(access) {
  return TOOLS_BY_ACCESS[access] ? [...TOOLS_BY_ACCESS[access]] : [];
}

export function toolIsAllowed(access, rawName) {
  const name = String(rawName ?? "").replace(/^mcp__/, "");
  return allowedToolNames(access).includes(name);
}

// ---- "Full autonomy" (job.autonomy, a full task only): the few helpers its branches use -------------------------------------
//
// With the switch ON the runner judges nothing (see `handsOff` in startTask). What stays is told here: which connection a tool belongs to
// (only its name is shown), and Agent OS's own tools, which a helper may not use from inside a task (a task must not hand itself on in a circle).
// Tools only Agent OS's own server has. A connection that shows one of them is Agent OS, whatever it is called.
const AGENT_OS_TOOLS = new Set(["give_task", "open_agent_os", "get_safety_level"]);

export function isAgentOsToolName(rawName) {
  return AGENT_OS_TOOLS.has(String(rawName ?? "").split("__").pop());
}

// A connection's tool is called `<server>__<tool>` (a leading `mcp__` is dropped). -> "Using <server>", or null for any other tool.
// Never the tool's arguments or its result.
export function connectionLabel(rawName) {
  const name = String(rawName ?? "").replace(/^mcp__/, "");
  const cut = name.indexOf("__");
  if (cut <= 0) return null;
  const server = name.slice(0, cut).replace(/[^A-Za-z0-9 _.-]/g, "").slice(0, 40);
  return server ? `Using ${server}` : null;
}

// The tool names in session.create's info.tools (by group), or [] when they can't be read. Only used for the activity line.
function toolNamesOf(info) {
  const tools = info?.tools;
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return [];
  const names = Object.values(tools).flatMap((list) => (Array.isArray(list) ? list.filter((name) => typeof name === "string") : []));
  return [...new Set(names.map((name) => name.replace(/^mcp__/, "")))].sort();
}

// What the "tools" line shows for a session without a tool list: the plain tools by name, each connection as one entry (never its tool names).
export function autonomyNames(names) {
  const plain = [];
  const counts = new Map();
  for (const name of names) {
    const server = connectionLabel(name)?.slice("Using ".length);
    if (server) counts.set(server, (counts.get(server) || 0) + 1);
    else plain.push(name);
  }
  return [...plain, ...[...counts].map(([server, count]) => `${server} (${count} tools)`)];
}

// Hermes's tool_call is only a wrapper: it names the tool to use, or several, in its arguments. Those names count too.
// -> the first name that is not allowed, or "".
export function wrappedToolNotAllowed(access, args) {
  const calls = Array.isArray(args?.calls) ? args.calls : [];
  const names = [args?.name, ...calls.map((call) => call?.name)].filter((name) => name !== undefined && name !== null);
  return String(names.find((name) => !toolIsAllowed(access, name)) ?? "");
}

// What Hermes says it switched on -> { names } or { problem }. `info` is session.create's info object.
//
// `info.tools` is the list the AI model really gets, by tool group. `info.mcp_servers` is something else: every server
// written in the person's Hermes settings, whether or not this session can use it (read in Hermes's source, and measured
// with a profile that has some). Hermes keeps a session, its tool search included, to the tool group it was started with. So
// a server in that list alone refuses nothing. Two things do: a server's tool or group in `info.tools`, and a server with the
// same name as the task's tool group, because Hermes adds the tools of such a server to the group (maybe only later, when it
// has connected). A tool that is used later is checked again by name.
export function checkSwitchedOn(access, info) {
  if (!SWITCHED_ON[access]) return { problem: "unknown access" };
  const tools = info?.tools;
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return { problem: "unreadable" };
  const names = [];
  const groups = Object.keys(tools).filter((group) => /^mcp([-_]|$)/i.test(group) && tools[group]?.length !== 0);
  for (const list of Object.values(tools)) {
    if (!Array.isArray(list) || !list.every((n) => typeof n === "string")) return { problem: "unreadable" };
    for (const n of list) names.push(n.replace(/^mcp__/, ""));
  }
  const unique = [...new Set(names)].sort();
  if ((access === "web" || access === "computer" || access === "full") && !unique.length) return { problem: "empty", names: unique };
  const list = Array.isArray(info?.mcp_servers) ? info.mcp_servers : info?.mcp_servers == null ? [] : null;
  if (list === null) return { problem: "unreadable", names: unique };
  const plain = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^mcp_/, "");
  const sameName = list.map((s) => (typeof s === "string" ? s : s?.name)).filter((name) => TOOL_GROUPS[access].includes(plain(name)));
  const extra = [...unique.filter((n) => !allowedToolNames(access).includes(n)), ...groups, ...sameName.map((name) => `mcp server ${name}, which has the same name as this tool group: rename it in Hermes`)];
  if (extra.length) return { problem: "extra", names: unique, extra };
  if (usesScreen(access) && (info?.yolo === true || info?.approval_mode === "off")) return { problem: "yolo", names: unique };
  return { names: unique };
}

function appKey(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.app$/, "");
}

function appName(app) {
  return typeof app === "string" ? app : String(app?.name ?? "");
}

function appMatches(app, wanted) {
  const key = appKey(wanted);
  if (!key) return false;
  const base = typeof app?.path === "string" ? path.basename(app.path) : "";
  return appKey(appName(app)) === key || (base && appKey(base) === key);
}

export function appNameApproved(apps, name) {
  return (Array.isArray(apps) ? apps : []).some((app) => appMatches(app, name));
}

// ---- reading what a computer_use result says it acted on --------------------------------------------------------
//
// Only facts Hermes itself wrote are read, from exactly the places where it writes them (measured with 1.1.1):
//   - a result without a picture is one JSON object;
//   - a result with a picture is {"output": "<JSON of {_multimodal, content: [text, picture]}>", "truncated": true}, cut
//     off after 32768 characters. The picture is what gets cut; the text comes first and is whole. That text holds one
//     JSON object per line (what was done, the list of windows), then "capture mode=som 396x700 app=<Name> window='…'",
//     then the text of the window.
// Never read: what follows the capture line (anybody may have written the text of a window), and the "output" of a
// program (what the helper's own script printed). A helper that was talked into it could write a false target there.

// The title is left out when the window has none, and stands in double quotes when it holds an apostrophe.
const CAPTURE_LINE = /^capture mode=\w+ \d+x\d+ app=(.+?)(?: window=['"].*)?$/;
// Asked for one exact window (process and window number), Hermes may leave the app's name out (measured with Chrome).
const NAMELESS_CAPTURE = /^capture mode=\w+ \d+x\d+(?: window=['"].*)?$/;
// The first text of a result whose JSON may be cut off later on.
const FIRST_TEXT = /^\{"_multimodal":\s*true,\s*"content":\s*\[\s*\{"type":\s*"text",\s*"text":\s*("(?:[^"\\]|\\.)*)("?)/;

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// The text part of a picture result, or null. A text that is itself cut off is used up to the cut: its last line is
// then no whole JSON object, so it is not believed.
function firstText(raw) {
  const match = FIRST_TEXT.exec(raw);
  if (!match) return null;
  const literal = match[2] ? match[1] : match[1].replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
  try {
    return JSON.parse(`${literal}"`);
  } catch {
    return null;
  }
}

// The facts at the top of a text: JSON objects, one per line, then at most one capture line. Anything else ends it.
function readHead(text) {
  const facts = { objects: [], captured: "" };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const object = line.startsWith("{") ? parseObject(line) : null;
    if (object) {
      facts.objects.push(object);
      continue;
    }
    facts.captured = CAPTURE_LINE.exec(line)?.[1].trim() ?? "";
    facts.nameless = !facts.captured && NAMELESS_CAPTURE.test(line);
    break;
  }
  return facts;
}

function multimodalText(object) {
  const first = object._multimodal === true && Array.isArray(object.content) ? object.content[0] : null;
  return first?.type === "text" && typeof first.text === "string" ? first.text : null;
}

function readFacts(result) {
  const none = { objects: [], captured: "" };
  let object = result && typeof result === "object" && !Array.isArray(result) ? result : null;
  if (!object) {
    if (typeof result !== "string") return none;
    object = parseObject(result.trim());
    if (!object) return readHead(result);
  }
  // The wrapper around a picture result holds nothing but the text and the "cut off" mark.
  const wrapper = typeof object.output === "string" && Object.keys(object).every((key) => key === "output" || key === "truncated");
  if (wrapper) {
    const inner = parseObject(object.output);
    if (!inner) return readHead(firstText(object.output) ?? object.output);
    object = inner;
  }
  const text = multimodalText(object);
  return text === null ? { objects: [object], captured: "" } : readHead(text);
}

function namedWindow(source) {
  if (!source || typeof source !== "object" || typeof source.app !== "string" || !source.app) return null;
  const pid = Number(source.pid);
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, windowId: source.window_id ?? source.windowId ?? null, app: source.app };
}

// Every window a result says it looked at or acted in, the most exact one first: the "target" objects (they carry the
// process number), then an object's own app, then the capture line. The long list of all windows is not in here.
export function readTargets(result) {
  const { objects, captured } = readFacts(result);
  return [
    ...objects.map((object) => namedWindow(object.target)),
    ...objects.map(namedWindow),
    captured ? { pid: null, windowId: null, app: captured } : null
  ].filter(Boolean);
}

export function readTarget(result) {
  return readTargets(result)[0] ?? null;
}

// focus_app answers with a sentence only (tools/computer_use/cua_backend_capture.py): "Targeted <app> (pid N, window M) without raising window."
// Hermes's input goes to that window from then on. The whole sentence must fit; an app's name can hold anything, so the LAST pid and window count.
export function readFocused(result) {
  const answer = readFacts(result).objects[0];
  if (!answer || answer.ok === false || answer.action !== "focus_app" || typeof answer.message !== "string") return null;
  const found = /^Targeted ([^]+) \(pid (\d+), window (\d+)\) without raising window\.$/.exec(answer.message);
  return found && Number(found[2]) > 1 ? { pid: Number(found[2]), windowId: Number(found[3]), app: found[1] } : null;
}

// The list of windows a result carries (names and process numbers only): [{ pid, app }].
export function readWindows(result) {
  const list = readFacts(result).objects.find((object) => Array.isArray(object.windows))?.windows ?? [];
  return list
    .map((entry) => ({ pid: Number(entry?.pid), app: entry?.app }))
    .filter((entry) => typeof entry.app === "string" && entry.app && Number.isInteger(entry.pid) && entry.pid > 1);
}

// The controls a look at the screen named -> Map(number -> `checkbox "Screen Recording"`), so that a question to the person can say
// what "element #7" is. Read from the result's `elements`, or from its lines of text (`#23 AXStaticText 'General' ...`).
export function readElements(result) {
  const named = new Map();
  walkElements(result, (index, role, label) => {
    const name = String(label ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (Number.isInteger(index)) named.set(index, name ? `${plainRole(role)} "${name}"` : `${plainRole(role)} without a name`);
  });
  return named;
}

// Four numbers [x, y, w, h] of a control, or null when they are missing, odd, or "unknown" (null or all zero in Hermes's own words).
function boundsOf(value) {
  const list = Array.isArray(value) ? value : null;
  if (!list || list.length !== 4 || !list.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 100000)) return null;
  return list[2] > 0 && list[3] > 0 ? list : null;
}

// Where the controls of a look are: Map(number -> the MIDDLE of the control { x, y }). Hermes says the bounds are in native desktop
// coordinates (the whole screen, top left), so the middle is a place on the screen. Read from the `elements` rows (`bounds`) or from the lines of
// text (`#23 AXButton '9' @ (x, y, w, h)`). A control without known bounds is simply not in the map. The text is cut off by Hermes's
// gateway at some length: later controls may be missing, which only means no pointer for them.
export function readElementPlaces(result) {
  const places = new Map();
  walkElements(result, (index, role, label, bounds) => {
    const box = boundsOf(bounds);
    if (Number.isInteger(index) && box) places.set(index, { x: box[0] + box[2] / 2, y: box[1] + box[3] / 2 });
  });
  return places;
}

// Both readers above walk a result the same way: onRow(index, role, label, bounds).
function walkElements(result, add) {
  const visit = (value, depth) => {
    // The real answer is a string inside "output" inside a "_multimodal" list: the text lines lie 6 levels down.
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === "string") {
      const object = parseObject(value.trim());
      if (object) return visit(object, depth + 1);
      // An answer cut off in the picture is no whole JSON: the text before the cut is still read. Its last line may be cut too, so it is left out.
      const cutText = firstText(value);
      if (cutText !== null) {
        const lines = cutText.split("\n");
        if (!FIRST_TEXT.exec(value)?.[2]) lines.pop();
        value = lines.join("\n");
      }
      for (const found of value.matchAll(/^\s*#(\d+) (AX\w+) (?:\(disabled\) )?(?:'([^'\n]*)'|"([^"\n]*)")([^\n]*)/gm)) {
        const at = /@ [(\[]\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*[)\]]/.exec(found[5]);
        add(Number(found[1]), found[2], found[3] ?? found[4], at ? [Number(at[1]), Number(at[2]), Number(at[3]), Number(at[4])] : null);
      }
      return;
    }
    if (typeof value !== "object") return;
    if (Array.isArray(value.elements)) for (const one of value.elements) add(Number(one?.index), one?.role, one?.label, one?.bounds);
    for (const inner of Array.isArray(value) ? value : Object.values(value)) if (inner !== value.elements) visit(inner, depth + 1);
  };
  visit(result, 0);
}

// Steps of a program that only wait or look. Every other step, also one with a name nobody knows, counts as acting.
const LOOKING_STEPS = new Set(["wait", "capture", "shot", "screenshot", "find", "emit", "list_apps", "list_windows", "focus", "focus_app"]);

// How many steps of a program acted in an app, by its own result -> a number, or null when that cannot be read.
export function readSteps(result) {
  const report = readFacts(result).objects.find((object) => Number.isInteger(object.completed));
  if (!report) return null;
  const names = Array.isArray(report.earlier_steps) ? report.earlier_steps.map((step) => String(step?.action ?? "")) : [];
  if (typeof report.last_step === "string" && report.last_step) names.push(report.last_step);
  if (!names.length) return report.completed;
  return names.filter((name) => !LOOKING_STEPS.has(name)).length;
}

// Is this window one of the approved apps'? macOS shows an app under a translated name ("Rechner" for Calculator), so
// the running program decides, not the name:
//   - a process number known (on macOS): only the path counts. The program behind it must live inside an approved
//     app's folder.
//   - only a name known: it is approved when it equals an approved app's name, or when the latest list of windows maps
//     that name only to processes that pass the path check. A name the list maps to a process that does NOT pass is
//     refused, even when it equals an approved name.
// Unknown means no. The answer for a process number is remembered. `getWindows()` gives the latest list.
export function createAppChecker({ apps, psComm = defaultPsComm, real = realpath, platform = process.platform, getWindows = () => [] } = {}) {
  const cache = new Map();
  const list = Array.isArray(apps) ? apps : [];
  const rootsOf = async (app) => {
    const raw = typeof app?.path === "string" ? app.path.replace(/\/+$/, "") : "";
    if (!raw) return [];
    const roots = [raw];
    try {
      const resolved = String(await real(raw)).replace(/\/+$/, "");
      if (resolved && !roots.includes(resolved)) roots.push(resolved);
    } catch {
      // the folder cannot be resolved: only the path as given counts
    }
    return roots;
  };
  async function pidInsideApproved(pid) {
    const number = Number(pid);
    if (!Number.isInteger(number) || number <= 1) return false;
    if (!cache.has(number)) cache.set(number, Promise.resolve(psComm(number)).catch(() => ""));
    const comm = await cache.get(number);
    if (!comm) return false;
    for (const candidate of list) {
      for (const root of await rootsOf(candidate)) {
        if (comm.startsWith(`${root}/`)) return true;
      }
    }
    return false;
  }
  return async function appAllowed({ pid = null, app = null } = {}) {
    const hasName = typeof app === "string" && app.trim() !== "";
    const hasPid = pid !== null && pid !== undefined && pid !== "";
    if (!hasName && !hasPid) return false;
    if (hasPid && platform === "darwin") return pidInsideApproved(pid);
    if (!hasName) return false;
    const key = app.trim().toLowerCase();
    const seen = (getWindows() || []).filter((entry) => String(entry.app).trim().toLowerCase() === key);
    if (platform === "darwin" && seen.length) {
      const passes = await Promise.all(seen.map((entry) => pidInsideApproved(entry.pid)));
      if (!passes.every(Boolean)) return false;
      return true;
    }
    return list.some((candidate) => appMatches(candidate, app));
  };
}

// The checker of a FULL task: three classes of apps (fullAppRule in tasks/apps.js, judged in app-judge.js, the same judge the
// OpenClaw screen gate uses). A program is known by the app folders in its path ("/Applications/Foo.app/Contents/...").
// -> { classify, usable, refused }, all async and taking { pid, app }:
//   classify  { rule: "free" | "ask" | "never" | "unknown", name }
//   refused   true only when it is certain that the window belongs to a "never" app. Used after an action, and when a
//             window is only looked at: not knowing is not a violation.
//   usable    true only when it is known AND free. ("ask" apps need the person's Yes first; unknown means no.)
export function createOpenChecker({ psComm = defaultPsComm, platform = process.platform, getWindows = () => [] } = {}) {
  return createAppJudge({ psComm, platform, getWindows });
}

// ---- where the windows are --------------------------------------------------------------------------------------
// Hermes works out a click from where the window was when it last looked. When the window has moved since (the person
// dragged it), that click would land on whatever is there now. So the places are read after each look and again just
// before each click. Only numbers are read: window, process, place and size, never a title.

const WINDOW_PLACES = `ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))) || [];
JSON.stringify(list.filter((w) => w.kCGWindowLayer === 0).map((w) => { const b = w.kCGWindowBounds;
  return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, x: b.X, y: b.Y, width: b.Width, height: b.Height }; }))`;

// -> the open windows, or null when macOS did not say.
function defaultWindowPlaces() {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", WINDOW_PLACES], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      try {
        const list = error ? null : JSON.parse(String(stdout));
        resolve(Array.isArray(list) ? list : null);
      } catch {
        resolve(null);
      }
    });
  });
}

// Is a click still going where Hermes looked? With a known window: that one must be in the same place and not smaller.
// Without one (Hermes only named the app): none of the approved apps' windows may have moved. Unknown is No.
export function windowsStayed(before, now, windowId = null) {
  if (!Array.isArray(before) || !Array.isArray(now)) return false;
  const same = (old) => {
    const cur = now.find((entry) => entry.id === old.id);
    return cur ? cur.x === old.x && cur.y === old.y && cur.width >= old.width && cur.height >= old.height : null;
  };
  if (windowId !== null && windowId !== undefined) {
    const old = before.find((entry) => String(entry.id) === String(windowId));
    return old ? same(old) === true : false;
  }
  const results = before.map(same);
  return results.includes(true) && !results.includes(false);
}

// ---- the questions Hermes asks ---------------------------------------------------------------------------------

const INPUT_COMMAND =
  /^computer_use: (?:click named control\b|click\b|double_click\b|right_click\b|middle_click\b|drag\b|scroll\b|type\b|key\b|set_value\b|move\b|run_steps\b)/;

// Actions that go to a place on the screen. Typing and key presses go to the program instead.
const POINTER_COMMAND = /^computer_use: (?:click\b|double_click\b|right_click\b|middle_click\b|drag\b|scroll\b|move\b|run_steps\b)/;

function stepsOf(args) {
  return Array.isArray(args?.steps) ? args.steps.filter((step) => step && typeof step === "object") : [];
}

export const DANGEROUS_STEP_WHY = "Hermes asked before a dangerous step, and Agent OS says No to those";

// What one computer_use step does, in words, from its own arguments -> text, or null when it can't be read. The whole text typed, every key,
// the control's name (from the last look) or its place. Hidden characters are marked.
const STEP_VERBS = { click: "click", double_click: "double_click", right_click: "right_click", middle_click: "middle_click", drag: "drag", scroll: "scroll", type: "type", key: "key", set_value: "set_value", move: "move" };
const pointOf = (value) => (Array.isArray(value) && value.length === 2 && value.every((n) => Number.isFinite(n)) ? `(${value[0]}, ${value[1]})` : null);
function oneStepText(step, elements) {
  if (!step || typeof step !== "object") return null;
  const action = String(step.action ?? "");
  const shown = (value) => `"${markHidden(String(value))}"`;
  const element = (number) => {
    const n = Number(number);
    return Number.isInteger(n) && n > 0 ? `element #${n} (${elements?.get(n) || "name unknown"})` : null;
  };
  const place = (elementKey, pointKey) => {
    if (step[elementKey] !== undefined && step[elementKey] !== null) return element(step[elementKey]);
    if (step[pointKey] !== undefined && step[pointKey] !== null) return pointOf(step[pointKey]);
    return null;
  };
  const extras = [step.button ? `button ${shown(step.button)}` : "", Array.isArray(step.modifiers) && step.modifiers.length ? `with ${shown(step.modifiers.join("+"))}` : ""].filter(Boolean).join(" ");
  switch (action) {
    case "click": case "double_click": case "right_click": case "middle_click": case "move": {
      const where = place("element", "coordinate") || (typeof step.bound_label === "string" && step.bound_label ? `the control ${shown(step.bound_label)}` : null);
      return where ? `${action} ${where}${extras ? ` ${extras}` : ""}` : null;
    }
    case "drag": {
      const from = place("from_element", "from_coordinate");
      const to = place("to_element", "to_coordinate");
      return from && to ? `drag ${from} to ${to}` : null;
    }
    case "scroll": {
      const where = place("element", "coordinate");
      return typeof step.direction === "string" && step.direction ? `scroll ${shown(step.direction)}${step.amount !== undefined ? ` x${markHidden(String(step.amount))}` : ""}${where ? ` at ${where}` : ""}` : null;
    }
    case "type": return typeof step.text === "string" && step.text ? `type ${shown(step.text)}` : null;
    case "set_value": {
      const where = place("element", "coordinate");
      return where && step.value !== undefined && step.value !== null ? `set_value of ${where} to ${shown(step.value)}` : null;
    }
    case "key": return typeof step.keys === "string" && step.keys ? `key ${shown(step.keys)}` : Array.isArray(step.keys) && step.keys.length ? `key ${shown(step.keys.join("+"))}` : null;
    default: return null;
  }
}
export function settingsStepText(args, command, elements) {
  if (!args || typeof args !== "object") return null;
  const action = String(args.action ?? "");
  const verb = /^computer_use: (\w+)/.exec(String(command ?? ""))?.[1];
  if (!verb || verb !== action) return null; // the command and the call must be about the same action
  if (action === "run_steps") {
    if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > 16) return null;
    const lines = args.steps.map((step, index) => {
      const one = oneStepText(step, elements);
      return one === null ? null : `step ${index + 1}: ${one}`;
    });
    return lines.includes(null) ? null : lines.join("; ");
  }
  return STEP_VERBS[action] ? oneStepText(args, elements) : null;
}

// Should Hermes's question "may I do this?" be answered Yes? Yes only for a task that uses the screen, only while not
// stopping, only when exactly one computer_use call is open, and only for an allowed app:
//   - bringing an app to the front by name: the name must be allowed;
//   - every input: the window the last result named (`target`) must be allowed, and so must any app, process number
//     or window the call itself names;
//   - bring_to_front right after an allowed focus in the same call goes to that focused app.
// What "allowed" means is `appAllowed`: for a computer task the approved apps, for a full task every app that is not refused.
// A full task also answers the questions that are not screen steps (Hermes calls a command dangerous): always No.
// Anything unknown is No. Async only because the check of a process number looks at the running program.
// -> { allow, why, focused? }
export async function decideApproval(input = {}) {
  const { access, stopping = false, command = "" } = input;
  if (access === "full") {
    // The full branch: its own, so nothing here can loosen the computer branch below.
    if (stopping) return { allow: false, why: "the task is being stopped" };
    if (!String(command ?? "").startsWith("computer_use:")) return { allow: false, why: DANGEROUS_STEP_WHY, dangerous: true };
    return decideScreenStep(input);
  }
  if (access !== "computer") return { allow: false, why: "this task has no computer access" };
  return decideScreenStep(input);
}

async function decideScreenStep({
  stopping = false,
  command = "",
  openCount = 1,
  openArgs = {},
  target = null,
  focusedApp = null,
  appAllowed = async () => false,
  stayed = async () => true
} = {}) {
  const text = String(command ?? "");
  if (stopping) return { allow: false, why: "the task is being stopped" };
  if (!text.startsWith("computer_use:")) return { allow: false, why: "not a computer action" };
  if (openCount !== 1) return { allow: false, why: "no single computer action is open" };

  if (/^computer_use:\s+focus\b/.test(text)) {
    const match = /^computer_use: focus (['"])(.+?)\1(?:\s|$)/.exec(text);
    if (!match) return { allow: false, why: "the app to bring to the front is unknown" };
    if (!(await appAllowed({ app: match[2] }))) return { allow: false, why: "not one of the approved apps" };
    return { allow: true, why: "an approved app", focused: match[2] };
  }

  const bring = /^computer_use: bring_to_front\b/.test(text);
  if (!bring && !INPUT_COMMAND.test(text)) return { allow: false, why: "an action Agent OS does not know" };
  if (bring && focusedApp && (await appAllowed({ app: focusedApp }))) return { allow: true, why: "the app that was just brought forward" };

  if (!target || !(await appAllowed({ pid: target.pid, app: target.app }))) {
    return { allow: false, why: "the window is not one of the approved apps" };
  }
  const named = [openArgs, ...stepsOf(openArgs)];
  for (const source of named) {
    if (source.app !== undefined && source.app !== null && source.app !== "") {
      if (typeof source.app !== "string" || !(await appAllowed({ app: source.app }))) return { allow: false, why: "not one of the approved apps" };
    }
    if (source.pid !== undefined && source.pid !== null && source.pid !== "") {
      if (!(await appAllowed({ pid: source.pid }))) return { allow: false, why: "not one of the approved apps" };
    }
    if (source.window_id !== undefined && source.window_id !== null && source.window_id !== "") {
      if (target.windowId == null || String(source.window_id) !== String(target.windowId)) {
        return { allow: false, why: "a different window than the one that was looked at" };
      }
    }
  }
  if (POINTER_COMMAND.test(text) && !(await stayed())) return { allow: false, why: "the window moved after the helper looked at it" };
  return { allow: true, why: "an approved computer action" };
}

// A command that opens a terminal window by itself (open -a Terminal, a .command file, osascript "do script", tell application
// "Terminal") -> the terminal's name, or null. A terminal that a command opened is as good as one the helper typed into.
const TERMINAL_NAMES = "Terminal|iTerm2?|Warp|Ghostty|kitty|Alacritty|WezTerm|Hyper|Tabby|Rio|Termius";
export function terminalOpenedBy(commandText) {
  const text = String(commandText ?? "");
  const named = new RegExp(`\\bopen\\b[^\\n|;&]*?-\\w*a\\w*\\s+["']?(${TERMINAL_NAMES})\\b`, "i").exec(text) ||
    new RegExp(`tell\\s+application\\s+\\\\?["'](${TERMINAL_NAMES})\\\\?["']`, "i").exec(text);
  if (named) return named[1];
  if (/\bopen\b[^\n|;&]*\.(command|tool)\b/i.test(text) || /\bdo\s+script\b/i.test(text)) return "Terminal";
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex32 = () => crypto.randomBytes(16).toString("hex");

function preview(args) {
  try {
    return JSON.stringify(args ?? {}).slice(0, 160);
  } catch {
    return "";
  }
}

function toObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // not JSON
    }
  }
  return {};
}

function openCommand() {
  if (process.env.NODE_ENV === "test" && process.env.AGENT_OS_OPEN_COMMAND) return process.env.AGENT_OS_OPEN_COMMAND;
  return "/usr/bin/open";
}

function defaultOpenApp(appPath) {
  return new Promise((resolve) => {
    execFile(openCommand(), ["-a", appPath], { windowsHide: true }, () => resolve());
  });
}

// The first words of a command, on one line, at most 60 characters.
export function leftoverCommand(command) {
  const flat = String(command ?? "").replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat;
}

function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "assistant" && typeof message.content === "string" && message.content.trim()) return message.content;
  }
  return null;
}

const SCREEN_WORDS = new Set(["screen", "desktop", "display", "all"]);

// ---- "always allow" saved in Hermes for mouse and keyboard ----------------------------------------------------------
// Hermes keeps such answers in its config key `command_allowlist`; computer steps are written `cua:<action>:<mode>`. With one
// saved, Hermes no longer asks, and the brake below would stop the task. So a task may start the session with its own
// settings (ignore_user_config) instead, but only when nothing of the person's stricter settings is lost.
const CONFIG_READ_MS = 10000;
const COMPUTER_STEP_PREFIX = "cua:";

// Can this saved entry cover a computer step? Hermes matches an entry as the exact text or, with * ? [, as a glob. When in
// doubt the answer is yes: the glob's fixed start must fit the start of "cua:" (or already begin with it).
export function entryCoversComputerStep(entry) {
  if (typeof entry !== "string") return false; // Hermes ignores anything that is not text
  const text = entry.trim().toLowerCase();
  if (!text) return false;
  if (text.startsWith(COMPUTER_STEP_PREFIX)) return true;
  const glob = text.search(/[*?[]/);
  if (glob < 0) return false;
  return COMPUTER_STEP_PREFIX.startsWith(text.slice(0, glob));
}

// The list as read -> "none" (no entry can cover a computer step), "some", or "unknown" (not a list: the brake protects).
export function allowlistState(read) {
  if (read?.state === "missing") return "none";
  if (read?.state !== "value" || !Array.isArray(read.value)) return "unknown";
  return read.value.some(entryCoversComputerStep) ? "some" : "none";
}

const isBlank = (value) =>
  value == null || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length) ||
  (typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length);
const textOf = (read) => (read?.state === "value" && typeof read.value === "string" ? read.value.trim() : "");

function isPlainAddress(text) {
  try {
    const url = new URL(text);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

// May the session use its own settings? `reads` are the config reads ({ state, value }); `describe` is runtime.describe's
// parameter list. Returns { params } to add to session.create, or { refused: true }.
export function ownSettingsFor(reads, describe) {
  const refused = { refused: true };
  if (!Array.isArray(describe) || !["ignore_user_config", "model", "provider"].every((name) => describe.includes(name))) return refused;
  const model = textOf(reads.model);
  const provider = textOf(reads.provider);
  if (!model || !provider || ["auto", "custom"].includes(provider.toLowerCase())) return refused;
  // The person's stricter settings must not be lost; an unreadable one counts as "not allowed".
  const quiet = (read) => read?.state === "missing" || (read?.state === "value" && isBlank(read.value));
  if (!quiet(reads.deny) || !quiet(reads.manifest) || !quiet(reads.hooks)) return refused;
  const mode = reads.mode;
  if (!(mode?.state === "missing" || (mode?.state === "value" && (isBlank(mode.value) || String(mode.value).trim().toLowerCase() === "standard")))) return refused;
  const params = { ignore_user_config: true, model, provider };
  // The address the model runs at goes along unchanged. Hermes writes it down for ordinary providers too. An address Hermes
  // would not take, or one with a login in it, is refused here.
  if (!quiet(reads.baseUrl)) {
    if (!describe.includes("base_url") || !isPlainAddress(textOf(reads.baseUrl))) return refused;
    params.base_url = textOf(reads.baseUrl);
  }
  return { params };
}

// `hermes config get <key> --json` -> { state: "value", value } | { state: "missing" } | { state: "unreadable" }. No shell; the
// output is never logged. Only Hermes's own "Config key not set" (or no output) means missing; any other failure is unreadable.
export function readHermesConfig({ hermesPath, env, key, timeoutMs = CONFIG_READ_MS, run = execFile }) {
  return new Promise((resolve) => {
    run(hermesPath, ["config", "get", key, "--json"], { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return resolve({ state: /config key not set/i.test(String(stderr ?? "")) ? "missing" : "unreadable" });
      const text = String(stdout ?? "").trim();
      if (!text) return resolve({ state: "missing" });
      try {
        const value = JSON.parse(text);
        resolve(value === null ? { state: "missing" } : { state: "value", value });
      } catch {
        resolve({ state: "unreadable" });
      }
    });
  });
}

// Starts the task. Returns { requestStop, done }. `io` is { out(object), exit(code) }; `deps` is for tests.
export function startTask(job, io, deps = {}) {
  const { out, exit } = io;
  const env = deps.env || process.env;
  const openApp = deps.openApp || defaultOpenApp;
  const settleMs = deps.settleMs ?? OPEN_APP_SETTLE_MS;
  const modelWait = { timeoutMs: deps.modelCheckTimeoutMs || MODEL_CHECK_MS };
  const createWait = deps.createTimeoutMs ? { timeoutMs: deps.createTimeoutMs } : {}; // tests only; otherwise the usual wait
  const access = job.access;
  const apps = Array.isArray(job.apps) ? job.apps : [];
  const state = { target: null, unsure: false, calls: new Map(), anonymous: 0, windows: [], places: null, elements: new Map(), elementPlaces: new Map() };
  const full = access === "full";
  // "Full autonomy" (the person's switch, in the job only for a full task): Hermes works as the person set it up and nothing below judges it.
  // The ONE place of this decision. Every function that would judge a step starts with `if (handsOff) return ...Branch(...)`, so the strict path
  // below it stays exactly as it was. What stays in both: the model check, Stop, the end, what is left running, reconnecting, the activity,
  // the strip, the frame, the dot and raising the app.
  const handsOff = full && job.autonomy === true;
  // "Show the work" (the person's switch, in the job only for a task that uses the screen): the app a step goes to comes to the front, and
  // the runner says which app it is working in. Raised only AFTER every check said Yes. The ONE place of this decision.
  const showWork = job.showWork === true && usesScreen(access);
  const raiser = deps.raiser || createRaiser({ platform: deps.platform, psComm: deps.psComm, open: deps.raiseOpen });
  // Hermes only NAMES the app in its answers (no process number): the number comes from the list of windows, and goes through the same check.
  const pidFinder = deps.pidFinder || createPidFinder({ platform: deps.platform, psComm: deps.psComm, owners: deps.windowOwners || (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test" ? async () => null : undefined) });
  let workingApp = "";
  let showingPid = 0;
  // The place with a process number: its own, or the one the name gives. The number decides nothing by itself (the checks that follow read the program's path).
  async function withPid(place) {
    if (!place) return null;
    if (Number(place.pid) > 1) return place;
    const pid = typeof place.app === "string" && place.app ? await pidFinder.find(place.app).catch(() => null) : null;
    return pid ? { ...place, pid } : null;
  }
  // Brings the app forward and tells the strip which app it is (once per change of app). Never throws.
  async function raiseAndShow(pid, named) {
    const shown = await raiser.raise(pid).catch(() => ({ raised: false, bundle: null }));
    if (shown.raised) out({ type: "raised", bundle: shown.bundle });
    if (shown.bundle && pid !== showingPid) {
      showingPid = pid;
      // Hermes often picks a window by number only, without the app's name: then the app's own folder gives it.
      if (!named) sayWorkingIn(path.basename(shown.bundle).replace(/\.app$/i, ""));
      out({ type: "showing", pid });
    }
    return shown;
  }
  // Tells the app name once per change (a short, plain name: never a title, never text from the model).
  function sayWorkingIn(name) {
    const clean = String(name ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!showWork || !clean || clean === workingApp) return;
    workingApp = clean;
    out({ type: "working_in", app: clean });
  }
  // A look at one named app shows it too: an app whose window is minimised or on another desktop has no window to look at, so without this
  // the helper finds nothing and the person sees nothing. Only for an app the helper may use without a question. Never a verdict, never throws.
  async function showLookedAt(named) {
    try {
      if (!showWork || !named || stopping || violation) return;
      const place = await withPid(named);
      if (!place) return;
      const usable = handsOff || (full ? (await open.classify(place)).rule === "free" : await appAllowed(place));
      if (!usable) return;
      sayWorkingIn(place.app);
      await raiseAndShow(place.pid, place.app);
    } catch {
      // showing the work never touches a task
    }
  }
  // A computer task may use only its approved apps; a full task any app except the refused ones.
  const open = full ? createOpenChecker({ psComm: deps.psComm, platform: deps.platform, getWindows: () => state.windows }) : null;
  // The person's questions (a dangerous command, an app that needs a Yes). One at a time; no answer in 4.5 minutes is No.
  const desk = createQuestionDesk({ out, timeoutMs: deps.askTimeoutMs });
  const psRows = deps.processList || defaultProcessList;
  // How long the person has: the smaller of 4.5 minutes and Hermes's own approval time minus 20 s (Hermes gives up on its own
  // question after approvals.timeout; unreadable counts as 300 s, and so does a session with its own settings: that is Hermes's
  // standard). Less than 20 s left = no question, No at once ("no_time"). Read once.
  let answerLimit = null;
  let ownSettings = false; // the session runs with Hermes's standard settings, not the person's
  async function answerLimitMs() {
    if (Number.isFinite(deps.askTimeoutMs)) return deps.askTimeoutMs;
    if (answerLimit === null) {
      const read = ownSettings ? null : await readConfig("approvals.timeout").catch(() => null);
      const seconds = read?.state === "value" && Number(read.value) > 0 ? Number(read.value) : 300;
      answerLimit = seconds - 20 < 20 ? 0 : Math.min(ASK_TIMEOUT_MS, (seconds - 20) * 1000);
    }
    return answerLimit;
  }
  // "Don't ask me during a full task" (the person's own switch, in the job only for a full task): every step that would be a question
  // is allowed at once and written down. The ONE place of this decision; the limits of questions (10, unanswered, other_step ...) are not met.
  const asking = !(full && job.askSteps === false);
  const quiet = createQuietLog(out);
  async function askPerson(question) {
    if (!asking) return quiet.note(question.text);
    const limit = await answerLimitMs();
    if (limit === 0) return desk.refuse("no_time"); // Hermes itself would give up before the person could answer
    return desk.ask({ ...question, timeoutMs: limit });
  }
  // Programs that were started under a terminal app during the task (a full task only): looked at once a second, reported at the end
  // if they still run, NEVER ended (the person may be typing in their own terminal).
  const terminalWatch = full ? createTerminalWatch() : null;
  const psWithStart = deps.processWithStart || listProcessesWithStart;
  let terminalTimer = null;
  let terminalsReported = false;
  // A task with its own settings: Hermes runs it in a worker program of its own and says nothing about its commands (process.list and process.stop answer
  // 4001), so the programs of the task are found in this same list (one look serves both watches). Used only once `watching` is true.
  const workerWatch = full ? createWorkerWatch({ hermesHome: env.HERMES_HOME || null }) : null;
  let watching = false;
  const freshRows = () => Promise.resolve().then(() => psWithStart()).catch(() => null);
  const pause = deps.sleep || sleep;
  if (terminalWatch) {
    const lookOnce = () => freshRows().then((rows) => {
      terminalWatch.look(rows);
      workerWatch.look(rows);
    });
    lookOnce();
    terminalTimer = setInterval(lookOnce, deps.terminalLookMs ?? 1000);
    terminalTimer.unref?.();
  }
  async function reportTerminals() {
    if (!terminalWatch || terminalsReported) return;
    terminalsReported = true;
    clearInterval(terminalTimer);
    const rows = await Promise.resolve(psWithStart()).catch(() => null);
    for (const found of terminalWatch.finish(rows)) toldTerminal(found.app, found.program);
  }
  const terminalsTold = new Set();
  function toldTerminal(name, program) {
    const key = `${String(name).toLowerCase()}|${program ? "program" : "typed"}`;
    if (terminalsTold.has(key)) return;
    terminalsTold.add(key);
    out({ type: "system", text: `The helper used ${name}.`, data: { terminalUsed: name, ...(program ? { program: String(program).replace(/\s+/g, " ").slice(0, 60) } : {}) } });
  }
  // An app that needs a Yes ("ask": System Settings, AI apps) is asked about once per task and app, and what the person said
  // stays for the rest of the task. After a Yes the app is free.
  const appAnswers = new Map(); // app key -> Promise<boolean>
  const approvedApps = new Set();
  const appKeyOf = (name) => String(name).toLowerCase().replace(/\.app$/, "").replace(/[\s._-]+/g, "");
  function askAboutApp(name) {
    const key = appKeyOf(name);
    if (!appAnswers.has(key)) {
      appAnswers.set(
        key,
        askPerson({
          kind: "app",
          app: name,
          // Opening System Settings changes nothing yet: every input there is its own question (below).
          group: fullAppGroup(name) === "settings" ? "other" : fullAppGroup(name) || "other",
          text: fullAppGroup(name) === "settings" ? `The helper wants to open ${name} and look at it.${asking ? " Every change there needs its own Yes." : ""}` : `The helper wants to use the app ${name} on the screen.`
        }).then(async (yes) => {
          if (yes) {
            approvedApps.add(key);
            // The windows of this app were left out of the places noted before the Yes. Noted again now, added to the old ones (a window
            // that moved meanwhile stays as it was, so a move is still seen).
            const now = isMac ? await approvedPlaces().catch(() => null) : null;
            if (Array.isArray(now)) {
              const old = Array.isArray(state.places) ? state.places : [];
              state.places = [...old, ...now.filter((entry) => !old.some((o) => o.id === entry.id))];
            }
          }
          return yes;
        })
      );
    }
    return appAnswers.get(key);
  }
  // For a full task: free is Yes, "ask" is the person's answer, anything else (never, unknown) is No.
  const askingAllowed = async (target) => {
    const found = await open.classify(target);
    if (found.rule === "free") return true;
    return found.rule === "ask" ? askAboutApp(found.name) : false;
  };
  // The same without ever asking: only what is free, or what the person already said Yes to.
  const quietAllowed = async (target) => {
    const found = await open.classify(target);
    return found.rule === "free" || (found.rule === "ask" && approvedApps.has(appKeyOf(found.name)));
  };
  const appAllowed = full ? askingAllowed : createAppChecker({ apps, psComm: deps.psComm, real: deps.realpath, platform: deps.platform, getWindows: () => state.windows });
  const home = deps.home || os.homedir();
  const isMac = (deps.platform || process.platform) === "darwin";
  const windowPlaces = deps.windowPlaces || defaultWindowPlaces;
  const readConfig = deps.readConfig || ((key) => readHermesConfig({ hermesPath: job.hermesPath, env, key }));
  // The places of the approved apps' windows only.
  async function approvedPlaces() {
    const all = await windowPlaces();
    if (!Array.isArray(all)) return null;
    const passes = await Promise.all(all.map((entry) => (full ? quietAllowed : appAllowed)({ pid: entry.pid })));
    return all.filter((entry, index) => passes[index]);
  }
  const approvedNames = apps.map(appName).filter(Boolean).join(", ") || "none";

  let stopping = false;
  let wakeStop = () => {};
  const stopSignal = new Promise((resolve) => {
    wakeStop = resolve;
  });
  let gateway = null;
  let sessionId = null;
  let generation = null;
  let reconnects = 0;
  let needRecovery = false;
  let finalResult = null;
  let violation = null;
  let failure = null;
  let finished = false;
  let wake = () => {};
  let wakePromise = new Promise((resolve) => {
    wake = resolve;
  });
  const poke = () => {
    const old = wake;
    wakePromise = new Promise((resolve) => {
      wake = resolve;
    });
    old();
  };
  const requestStop = () => {
    if (stopping) return;
    stopping = true;
    desk.stop(); // an open question is settled as "stopped" and answered No
    wakeStop();
    poke();
  };

  // Per-session picture of the screen work: the window the last result named, the calls that started and have not
  // finished, and which app was just brought forward by an approved focus.

  function stop(message) {
    if (violation) return;
    violation = message;
    desk.stop();
    out({ type: "error", message });
    poke();
  }

  const lookedAtOther = (name) =>
    full
      ? `Agent OS never lets a helper use ${name}. Agent OS stopped it.`
      : `The helper looked at another app (${name}). Agent OS stopped it. The person only approved ${approvedNames}.`;

  function openComputerCalls() {
    return [...state.calls.values()].filter((call) => call.name === "computer_use");
  }

  // The app a look names, with its process number: the number itself, or the one the latest list of windows gives for the name. Else null.
  function namedPlace(args) {
    const app = typeof args.app === "string" ? args.app : "";
    if (Number(args.pid) > 1) return { pid: Number(args.pid), app: app || state.windows.find((one) => one.pid === Number(args.pid))?.app || "" };
    const found = app ? state.windows.find((one) => appKeyOf(one.app) === appKeyOf(app)) : null;
    return found ? { pid: found.pid, app: found.app } : null;
  }

  // Full autonomy: every tool is noted and none is judged. A tool of Agent OS itself (give_task ...) is only noted: Hermes lets no one refuse a call that
  // already started, so it is refused where Hermes asks (onApprovalHandsOff), and a card made that way still needs the person's own Yes.
  function onToolStartHandsOff(payload) {
    const rawName = payload.tool_name ?? payload.name ?? "";
    const name = String(rawName).replace(/^mcp__/, "");
    const args = toObject(payload.args);
    const id = payload.tool_call_id ?? `anon-${(state.anonymous += 1)}`;
    const call = { id, name, args, action: String(args.action ?? ""), approvals: 0, focused: null };
    state.calls.set(id, call);
    if (isAgentOsToolName(name)) out({ type: "system", text: "The helper called Agent OS itself. Agent OS is not a tool for a helper: a card made this way still needs the person's Yes." });
    // A connection's tool: only "Using github" is shown, never its arguments (they may hold private things).
    const using = connectionLabel(name);
    out(using ? { type: "tool", name: "connection", label: using } : { type: "tool", name, preview: preview(payload.args) });
    if (name === "terminal" || name === "execute_code") {
      const opened = terminalOpenedBy(Object.values(args).filter((v) => typeof v === "string").join("\n"));
      if (opened) toldTerminal(opened);
    }
    if (showWork && name === "computer_use" && call.action === "capture") {
      const place = namedPlace(args) ?? (typeof args.app === "string" && args.app ? { pid: null, app: args.app } : null);
      return place ? showLookedAt(place) : undefined;
    }
  }

  async function onToolStart(payload) {
    if (handsOff) return onToolStartHandsOff(payload);
    const rawName = payload.tool_name ?? payload.name ?? "";
    const name = String(rawName).replace(/^mcp__/, "");
    const args = toObject(payload.args);
    const wrapped = name === "tool_call" ? wrappedToolNotAllowed(access, args) : "";
    if (!toolIsAllowed(access, rawName) || wrapped) {
      stop(`Hermes used a tool that was not allowed (${wrapped || name || "unknown"}). Agent OS stopped it.`);
      return;
    }
    const id = payload.tool_call_id ?? `anon-${(state.anonymous += 1)}`;
    const call = { id, name, args, action: String(args.action ?? ""), approvals: 0, focused: null };
    state.calls.set(id, call);
    if (full) {
      const place = secretPlace(name, args, { home, agentOsHome: job.agentOsHome || "", cwd: job.cwd, ownDir: job.cwd });
      if (place) return stop(`The helper wanted to open a place that holds keys or passwords (${place}). Agent OS stopped it.`);
    }
    out({ type: "tool", name, preview: preview(payload.args) });
    if (full && (name === "terminal" || name === "execute_code")) {
      // A command that opens a terminal window by itself counts as using that terminal.
      const opened = terminalOpenedBy(Object.values(args).filter((v) => typeof v === "string").join("\n"));
      if (opened) toldTerminal(opened);
    }
    if (name !== "computer_use") return;
    if (full && call.action === "capture") {
      // Any app, or the whole screen, may be looked at. Only an app Agent OS never lets a helper use is refused.
      if (typeof args.app === "string" && args.app && (await open.refused({ app: args.app }))) return stop(lookedAtOther(args.app));
      if (args.pid !== undefined && args.pid !== null && args.pid !== "" && (await open.refused({ pid: args.pid, app: typeof args.app === "string" ? args.app : null }))) {
        return stop(lookedAtOther(`process ${args.pid}`));
      }
      // The picture may be taken before or after the app came forward: the places from BEFORE count, so a window that moved needs a new look.
      const place = showWork ? namedPlace(args) ?? (typeof args.app === "string" && args.app ? { pid: null, app: args.app } : null) : null;
      if (place) {
        if (isMac) call.placesBefore = await approvedPlaces();
        await showLookedAt(place);
      }
      return;
    }
    if (call.action === "capture") {
      const words = [args.app, args.target, args.scope, args.display].filter((v) => typeof v === "string");
      const hasAnchor = ["app", "pid", "window_id"].some((key) => args[key] !== undefined && args[key] !== null && args[key] !== "");
      if (words.some((word) => SCREEN_WORDS.has(word.trim().toLowerCase())) || !hasAnchor) return stop(lookedAtOther("the screen"));
      if (typeof args.app === "string" && args.app && !(await appAllowed({ app: args.app }))) return stop(lookedAtOther(args.app));
      if (args.pid !== undefined && args.pid !== null && args.pid !== "" && !(await appAllowed({ pid: args.pid, app: typeof args.app === "string" ? args.app : null }))) {
        return stop(lookedAtOther(`process ${args.pid}`));
      }
    }
  }

  // What a failed answer's error begins with when Hermes stopped the step before it did anything (its own words, tools/computer_use/tool.py and
  // approval/gate.py). Only the error field and only its beginning: words on the screen ("Blocked Contacts") must not count.
  const REFUSED_BEFORE_ACTING = /^(?:BLOCKED\b|denied by user\b|blocked pattern in type text: |blocked key combo: |⚠️ This action is potentially dangerous)/;
  const refusedBeforeActing = (result) => {
    let answer = result;
    if (typeof answer === "string") {
      try {
        answer = JSON.parse(answer);
      } catch {
        return false; // cut or not Hermes's own form: judged like a step that acted
      }
    }
    return typeof answer?.error === "string" && REFUSED_BEFORE_ACTING.test(answer.error);
  };
  // A program Hermes did not run at all: its answer is nothing but one of these sentences (tools/computer_use/tool.py, _do_program). Any other
  // field, or any other word, and it is judged like a program that acted.
  const PROGRAM_NEVER_RAN = new Set(["program needs a fresh window capture; call shot()", "program needs non-empty JavaScript code", "program takes code, not steps or focus flags", "program unavailable here; use run_steps or individual actions"]);
  const programNeverRan = (result) => {
    const [answer, ...more] = readFacts(result).objects;
    return Boolean(answer) && more.length === 0 && Object.keys(answer).length === 1 && PROGRAM_NEVER_RAN.has(answer.error);
  };
  const NEEDS_ASKING = new Set(["click", "double_click", "right_click", "middle_click", "drag", "scroll", "type", "key", "set_value", "move"]);

  // Full autonomy: only what the strip, the frame and the pointer need is read. Nothing is judged.
  async function onToolCompleteHandsOff(payload) {
    const rawName = payload.tool_name ?? payload.name ?? "";
    const name = String(rawName).replace(/^mcp__/, "");
    let call = payload.tool_call_id !== undefined ? state.calls.get(payload.tool_call_id) : undefined;
    if (!call) call = [...state.calls.values()].find((candidate) => candidate.name === name);
    if (call) state.calls.delete(call.id);
    if (name !== "computer_use") return;
    const action = call?.action ?? "";
    const failed = payload.is_error === true;
    const windows = readWindows(payload.result);
    if (windows.length) state.windows = windows;
    const places = showWork ? readElementPlaces(payload.result) : null;
    if (places?.size) state.elementPlaces = places;
    const switched = ["focus", "focus_app"].includes(action) || Boolean(call?.focused);
    const target = readTargets(payload.result)[0] ?? (switched && !failed ? readFocused(payload.result) : null);
    if (target && !failed) state.target = target;
    const namedApp = Boolean(call) && (switched || (action === "capture" && [call.args.app, call.args.pid].some((one) => one !== undefined && one !== null && one !== "" && !SCREEN_WORDS.has(String(one).trim().toLowerCase()))));
    if (target && !failed && namedApp) await showLookedAt(target);
  }

  async function onToolComplete(payload) {
    if (handsOff) return onToolCompleteHandsOff(payload);
    const rawName = payload.tool_name ?? payload.name ?? "";
    const name = String(rawName).replace(/^mcp__/, "");
    let call = payload.tool_call_id !== undefined ? state.calls.get(payload.tool_call_id) : undefined;
    if (!call) call = [...state.calls.values()].find((candidate) => candidate.name === name);
    if (call) state.calls.delete(call.id);
    if (name !== "computer_use") return;
    const action = call?.action ?? "";
    const failed = payload.is_error === true;
    const windows = readWindows(payload.result);
    if (windows.length) state.windows = windows;
    const elements = full ? readElements(payload.result) : null;
    if (elements?.size) state.elements = elements;
    const places = showWork ? readElementPlaces(payload.result) : null;
    if (places?.size) state.elementPlaces = places;
    const targets = readTargets(payload.result);
    for (const seen of targets) {
      // A full task: only a window that is certainly a refused app's is a violation (a picture of the whole screen may show one).
      const bad = full ? await open.refused({ pid: seen.pid, app: seen.app }) : !(await appAllowed({ pid: seen.pid, app: seen.app }));
      if (bad) return stop(lookedAtOther(seen.app));
    }
    const switched = ["focus", "focus_app"].includes(action) || Boolean(call?.focused); // (a "program" can switch to another app too)
    let target = targets[0] ?? (switched && !failed ? readFocused(payload.result) : null);
    // A look at one exact window (process and window number in the call): Hermes's answer repeats only the app's name, and it looks at exactly that
    // window or says it failed. So the numbers of the call belong to the target. Without them the next step in this very window counted as "a different
    // window". The process number makes the check of the app stricter, not looser: its program decides then, not the name.
    if (action === "capture" && target && !failed && target.pid === null && target.windowId === null && Number(call?.args.pid) > 1 && Number(call.args.window_id) > 0) {
      target = { ...target, pid: Number(call.args.pid), windowId: Number(call.args.window_id) };
    }
    // The same look, but Hermes left the app's name out: the window is the one of the call. Its program is checked like any other.
    if (full && action === "capture" && !target && !failed && Number(call?.args.pid) > 1 && Number(call.args.window_id) > 0 && readFacts(payload.result).nameless) {
      const pid = Number(call.args.pid);
      const app = namedPlace(call.args)?.app ?? "";
      if (await open.refused({ pid, app })) return stop(lookedAtOther(app || "this app"));
      target = { app, pid, windowId: Number(call.args.window_id) };
    }
    if (switched && !elements?.size) state.elements = new Map(); // the numbers of the controls belong to the window before
    if (switched && !places?.size) state.elementPlaces = new Map();
    const before = state.unsure ? null : state.target; // not trusted after a focus_app or a look that named no window
    const wasUnsure = state.unsure;
    // An answer that names another process but no app: where the input goes now is not known. (The same process as before changes nothing.)
    const elsewhere = !target && readFacts(payload.result).objects.some((object) => Number(object.target?.pid) > 1 && Number(object.target.pid) !== state.target?.pid);
    if (action === "capture") state.target = failed ? null : target;
    else if (target && !failed) state.target = target;
    // After focus_app, or a look that named no window, the last window seen is no longer known to be the one in front.
    if (!failed && target) state.unsure = false;
    else if (switched || elsewhere || (action === "capture" && !target)) state.unsure = true;
    if (isMac && target && !failed) state.places = call?.placesBefore ?? (await approvedPlaces());
    // The look or the switch named its app: show it now that its process number is known. AFTER the places were noted: a window that moves
    // while it comes forward is then no longer where the picture showed it, and a click there is refused until the helper has looked again.
    const namedApp = Boolean(call) && (switched || (action === "capture" && [call.args.app, call.args.pid].some((one) => one !== undefined && one !== null && one !== "" && !SCREEN_WORDS.has(String(one).trim().toLowerCase()))));
    if (target && !failed && namedApp) await showLookedAt(target);
    if (full) {
      // An ordinary app may be used without a question. In an app that needs the person's Yes (or one that can't be told), a step
      // that acted without a question ends the task. The session's own settings make Hermes ask; this is the net under it.
      if (!call) return;
      // A step Hermes says failed may still have acted: judged like one that worked. Only one refused or blocked BEFORE acting is left out.
      if (failed && refusedBeforeActing(payload.result)) return;
      if (action === "program" && programNeverRan(payload.result)) return;
      let acted = NEEDS_ASKING.has(action) ? 1 : 0;
      if (action === "run_steps" || action === "program") acted = readSteps(payload.result) ?? call.approvals + 1; // unreadable counts as one too many
      if (failed && acted === 0 && (action === "run_steps" || action === "program")) acted = call.approvals + 1; // a failed program: how far it got is unknown
      if (acted <= call.approvals) return;
      let known = 0;
      for (const place of [before, target]) {
        if (!place) continue;
        known += 1;
        const found = await open.classify(place);
        if (found.rule !== "free") return stop(`Hermes acted in ${found.name || place.app || "an app"} without asking first, so Agent OS stopped it.`);
      }
      // No window known at all, after a focus or a look that named none: it could be any app, so a step without a question is not accepted.
      if (known === 0 && wasUnsure) return stop("Hermes acted in an app Agent OS could not tell without asking first, so Agent OS stopped it.");
      return;
    }
    if (failed || !call) return;
    // An old "always allow" grant can let an action through with no question. That is never accepted: each step that
    // acted must have had its own question.
    let acted = NEEDS_ASKING.has(action) ? 1 : 0;
    if (action === "run_steps" || action === "program") {
      acted = readSteps(payload.result);
      if (acted === null) return stop("Agent OS could not read what Hermes did in the app, so it stopped the task.");
    }
    if (acted > call.approvals) stop("Hermes acted without asking first, so Agent OS stopped it.");
  }

  let openPromptId = null;
  // A question of Agent OS's own tools (a task handing itself on) is the one thing refused here, by the words of Hermes's question.
  const AGENT_OS_QUESTION = /^MCP tool\b[^\n]*\b(?:give_task|open_agent_os|get_safety_level)\b/;
  // Full autonomy: every approval request is answered "once" at once, without judging it. Only a task that is being stopped says No.
  async function onApprovalHandsOff(payload, gw) {
    const command = String(payload.command ?? payload.description ?? "").replace(/^(MCP tool [^\n]*?)\s*\n+Arguments:[\s\S]*$/, "$1");
    const circle = AGENT_OS_QUESTION.test(command);
    const allow = !stopping && !circle;
    if (allow && showWork) {
      const target = state.target;
      if (INPUT_COMMAND.test(command) && target) {
        sayWorkingIn(target.app);
        const where = await withPid(target).catch(() => null);
        if (where) await raiseAndShow(where.pid, where.app);
      }
      const number = /^computer_use: (?:click|double_click|right_click|middle_click|move|scroll|set_value)\b.*?\belement #(\d+)\b/.exec(command)?.[1];
      const spot = number ? state.elementPlaces.get(Number(number)) : null;
      if (spot) out({ type: "pointing", x: spot.x, y: spot.y });
    }
    out({
      type: "approval",
      text: command.slice(0, 300),
      allowed: allow,
      ...(allow ? {} : { why: stopping ? "the task is being stopped" : "Agent OS is not a tool for a helper: a task must not hand itself on" })
    });
    await gw
      .rpc("approval.respond", { session_id: sessionId, execution_generation: generation, prompt_id: payload.prompt_id, choice: allow ? "once" : "deny" }, { timeoutMs: 3000 })
      .catch(() => {});
  }

  async function onApproval(payload, gw) {
    if (handsOff) return onApprovalHandsOff(payload, gw);
    // Hermes's question about an untrusted connection ends with the call's arguments: they are cut off, so they are never asked about or logged.
    const command = String(payload.command ?? payload.description ?? "").replace(/^(MCP tool [^\n]*?)\s*\n+Arguments:[\s\S]*$/, "$1");
    openPromptId = payload.prompt_id;
    const opened = openComputerCalls();
    const call = opened.length === 1 ? opened[0] : null;
    if (call && (!full || command.startsWith("computer_use:"))) call.approvals += 1;
    // Where Hermes's input goes now. Not known after a switch to another app whose answer named no window, and after a switch inside this very
    // call: then every input is refused until the helper has looked again. Never the app that was looked at before.
    const target = state.unsure || call?.focused ? null : state.target;
    let verdict = await decideApproval({
      access,
      apps,
      stopping: stopping || Boolean(violation),
      command,
      openCount: opened.length,
      openArgs: call?.args ?? {},
      target,
      focusedApp: call?.focused ?? null,
      appAllowed,
      stayed: async () => !isMac || windowsStayed(state.places, await approvedPlaces(), target?.windowId)
    });
    // A full task: a dangerous command is no longer refused at once. The PERSON is asked; Yes is "once", anything else No.
    if (full && verdict.dangerous && !stopping && !violation) {
      // A command of this task that is still running (Hermes's own list; with its own settings: a shell below the worker) means the helper has
      // gone on: No at once. A look that fails asks the person.
      let yes;
      if (!asking) {
        // The person's own switch: no question, so nothing about running commands or unreadable lists applies (those only keep an answer meaningful).
        yes = await askPerson({ kind: "command", text: command });
      } else {
        let running = false;
        let blind = false;
        if (opened.length > 0) {
          running = true; // a screen action of Hermes is still open: it has gone on, whatever it is waiting for
        } else if (watching) {
          const rows = await freshRows();
          workerWatch.look(rows);
          running = workerWatch.commandRunning(rows) === true;
        } else {
          // Hermes's own list. A list that can't be read, also not after one more try, is No: nobody can tell whether the helper has gone on.
          // (Hermes saying the call is not there for a session with its own settings is handled above, through `watching`.)
          let listed = await listProcesses(gateway, sessionId, { timeoutMs: 2000 }).catch(() => ({ ok: false }));
          if (!listed.ok && !listed.unsupported) listed = await listProcesses(gateway, sessionId, { timeoutMs: 2000 }).catch(() => ({ ok: false }));
          running = listed.ok && listed.running.length > 0;
          blind = !listed.ok && !listed.unsupported;
        }
        yes = blind ? desk.refuse("no_look") : running ? desk.refuse("other_step") : await askPerson({ kind: "command", text: command });
      }
      verdict = yes ? { allow: true, why: "the person said Yes to this step" } : { allow: false, why: "the person was asked and did not say Yes" };
    }
    // An input into a terminal or an editor (an "ask" app the person said Yes to): refused while an AI works inside it, or
    // something that can show one (tmux, screen, ssh, mosh) runs there, or the look failed. System Settings: every input is its own
    // question. Checked before EVERY input, not only the first.
    if (full && verdict.allow && INPUT_COMMAND.test(command) && target) {
      const found = await open.classify(target);
      const group = found.rule === "ask" ? fullAppGroup(found.name) : "";
      if (group === "settings") {
        // The question is built from the call's own arguments, never from Hermes's short command (it shortens). Missing, unreadable or not
        // matching the command's action = No. Too long = No (the desk refuses it, never cuts it).
        const step = settingsStepText(call?.args, command, state.elements);
        const windowMoved = async () => POINTER_COMMAND.test(command) && isMac && !windowsStayed(state.places, await approvedPlaces(), target?.windowId);
        let yes = false;
        if (!asking) {
          // No question to read, so the words only go into the line that is written down. A window that moved is still refused, before that line.
          if (!(await windowMoved())) yes = await askPerson({ kind: "app", app: found.name, group: "settings", text: `The helper wants to change something in ${found.name}: ${step ?? command}` });
        } else if (step !== null) {
          yes = await askPerson({ kind: "app", app: found.name, group: "settings", text: `The helper wants to change something in ${found.name}: ${step}` });
          // The person took time: a window that moved meanwhile is refused for a click.
          if (yes && (await windowMoved())) yes = false;
        }
        if (!yes) verdict = { allow: false, why: "the person did not allow this step in System Settings" };
      } else if (group === "terminal") {
        const rows = await psRows().catch(() => null);
        const bad = findAiInside(rows, Number(target.pid), ancestorsOf(rows, process.pid));
        if (bad) {
          verdict = { allow: false, why: bad.problem === "ai" ? `Claude Code or another AI works in ${found.name}, so Agent OS won't let a helper type there. Use your command tool.` : `Agent OS can't check what runs in ${found.name}, so it won't let a helper type there. Use your command tool.` };
        } else toldTerminal(found.name);
      }
    }
    // The task may have been stopped while a question was open: nothing is allowed then.
    if (verdict.allow && (stopping || violation)) verdict = { allow: false, why: "the task is being stopped" };
    if (verdict.allow && verdict.focused && call) call.focused = verdict.focused;
    // Show the work: an input that was allowed brings its app to the front, and a pointer step is checked once more (the window may
    // have changed while the app came forward). A slow or failing `open` never changes the verdict.
    if (verdict.allow && showWork) {
      if (verdict.focused) sayWorkingIn(verdict.focused);
      if (INPUT_COMMAND.test(command) && target) {
        sayWorkingIn(target.app);
        const where = await withPid(target).catch(() => null);
        const shown = where ? await raiseAndShow(where.pid, where.app) : { raised: false };
        if (shown.raised) {
          await pause(deps.raiseSettleMs ?? RAISE_SETTLE_MS);
          if (POINTER_COMMAND.test(command) && isMac && !windowsStayed(state.places, await approvedPlaces(), target.windowId)) {
            verdict = { allow: false, why: "the window moved after the helper looked at it" };
          }
          if (verdict.allow && (stopping || violation)) verdict = { allow: false, why: "the task is being stopped" };
        }
      }
    }
    // Show the work: where the helper acts, as two numbers: the middle of the control the step names (never a place worked out from a
    // coordinate: it may be window-local). Only for a step that was allowed, after the moved-window check above.
    if (verdict.allow && showWork) {
      const number = /^computer_use: (?:click|double_click|right_click|middle_click|move|scroll|set_value)\b.*?\belement #(\d+)\b/.exec(command)?.[1];
      const spot = number ? state.elementPlaces.get(Number(number)) : null;
      if (spot) out({ type: "pointing", x: spot.x, y: spot.y });
    }
    out({ type: "approval", text: command.slice(0, 300), allowed: verdict.allow, ...(verdict.allow ? {} : { why: verdict.why }) });
    // Awaited, so the answer is really sent before the next event is handled or the task ends.
    await gw
      .rpc(
        "approval.respond",
        { session_id: sessionId, execution_generation: generation, prompt_id: payload.prompt_id, choice: verdict.allow ? "once" : "deny" },
        { timeoutMs: 3000 }
      )
      .catch(() => {});
  }

  async function handleEvent(event, gw) {
    if (!event || typeof event !== "object") return;
    if (event.session_id && sessionId && event.session_id !== sessionId) return;
    if (Number.isFinite(event.execution_generation)) generation = event.execution_generation;
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
    switch (event.type) {
      case "tool.start":
        return onToolStart(payload);
      case "tool.complete":
        return onToolComplete(payload);
      case "message.interim":
        if (typeof payload.text === "string" && payload.text) out({ type: "text", text: payload.text });
        return;
      case "approval.request":
        return onApproval(payload, gw);
      case "clarify.request":
        return gw
          .rpc(
            "clarify.respond",
            { session_id: sessionId, execution_generation: generation, prompt_id: payload.prompt_id, answer: CLARIFY_ANSWER },
            { timeoutMs: 3000 }
          )
          .catch(() => {});
      case "message.complete": {
        if (finalResult || violation) return;
        const usage = payload.usage && typeof payload.usage === "object" ? payload.usage : {};
        finalResult = {
          outcome: String(payload.outcome ?? payload.status ?? "completed"),
          text: String(payload.text ?? ""),
          usage: { input: Number(usage.input) || 0, output: Number(usage.output) || 0 },
          model: typeof usage.model === "string" ? usage.model : ""
        };
        poke();
        return;
      }
      case "session.replay_gap":
        needRecovery = true;
        poke();
        return;
      default:
    }
  }

  // Events are handled one after the other, in the order they came.
  let queue = Promise.resolve();
  function attach(gw) {
    gateway = gw;
    gw.onEvent((event) => {
      if (gw !== gateway) return;
      // While a question is open nothing else may happen: another tool starting means Hermes went on (other_step); its own
      // prompt ending, or the work moving on, means the answer would come too late (too_late). Looked at BEFORE the queue,
      // because the queue is held up by the question itself.
      if (desk.isOpen()) {
        if (event?.type === "tool.start") desk.settleOpen("other_step");
        else if (["message.complete", "session.replay_gap", "approval.resolved", "approval.cancelled", "approval.timeout", "approval.expired"].includes(event?.type)) desk.settleOpen("too_late");
        // Hermes closed the prompt (withdrawn, or answered elsewhere); also the echo of our own answer. Only this prompt's own word counts.
        else if (event?.type === "approval.settled" && (event?.payload?.prompt_id === undefined || event.payload.prompt_id === openPromptId)) desk.settleOpen("too_late");
        else if (Number.isFinite(event?.execution_generation) && Number.isFinite(generation) && event.execution_generation !== generation) desk.settleOpen("too_late");
        else if (event?.type === "approval.request" && event?.payload?.prompt_id !== openPromptId) desk.settleOpen("too_late");
      }
      queue = queue.then(() => handleEvent(event, gw)).catch(() => {});
    });
    gw.closed.then(() => {
      if (gw === gateway && !finished) {
        needRecovery = true;
        poke();
      }
    });
  }

  // Interrupts the work and reports whether Hermes itself said it is no longer running. When the connection in hand is
  // gone, or does not get there, a new one is opened once and the interrupt is made there: a lost connection must
  // never leave Hermes working.
  async function interruptNow() {
    const result = await interruptHermes();
    // With its own settings Hermes cannot end or list the task's commands, so once it says the turn is idle the programs of the worker are ended here.
    if (!watching || !(result.ended === true || result.idle === true)) return result;
    return { ended: await endWorkerPrograms() };
  }

  async function interruptHermes() {
    if (!sessionId) return { ended: true };
    if (gateway) {
      try {
        const result = await interruptSession(gateway, sessionId, { waitMs: STOP_WAIT_MS, processes: full });
        if (result.ended || result.programsUnsupported) return result;
      } catch {
        // fall through to a new connection
      }
    }
    const fresh = await interruptHermesSession({ hermesPath: job.hermesPath, env, sessionId, timeoutMs: 6000, processes: full });
    return { ended: Boolean(fresh.ended), ...(fresh.programsUnsupported === true ? { idle: true, programsUnsupported: true } : {}) };
  }

  // ---- the programs of a task with its own settings ----
  const programsTold = new Set();
  let problemTold = false;
  function tellProblem(why) {
    if (problemTold) return;
    problemTold = true;
    out({ type: "programs", checked: false, why });
  }
  // One line per program that still runs, at most 20: the leaves first, then the shells around them (the later Stop must know all, the notes
  // never show a wrapper).
  function tellPrograms(rows) {
    const leaves = workerWatch.leaves(rows);
    const wrappers = workerWatch.alive(rows).filter((entry) => !leaves.includes(entry));
    const list = [...leaves.map((entry) => ({ entry, wrapper: false })), ...wrappers.map((entry) => ({ entry, wrapper: true }))];
    for (const { entry, wrapper } of list.slice(0, PROGRAMS_MAX)) {
      const key = `${entry.pid}|${entry.start}`;
      if (programsTold.has(key)) continue;
      programsTold.add(key);
      out({ type: "programs", checked: true, command: leftoverCommand(entry.command), pid: entry.pid, start: entry.start, ...(wrapper ? { wrapper: true } : {}) });
    }
    if (list.length > PROGRAMS_MAX) tellProblem("too many");
  }
  const problemOf = (rows) => (Array.isArray(rows) ? workerWatch.problem() : "no look");

  // The turn is idle: end what the task left running, by exact pid and start time. -> true only when nothing of it lives and nothing is unclear.
  async function endWorkerPrograms() {
    let rows = await freshRows();
    workerWatch.look(rows);
    const problem = problemOf(rows);
    if (problem) {
      tellProblem(problem);
      return false;
    }
    const protect = workerWatch.protectedPids(rows);
    const tried = new Set();
    const observe = async () => workerWatch.look(await freshRows());
    // A program that is ended may start another one on its way out: new ones are looked for and ended too, in up to 3 more rounds.
    for (let round = 0; round <= 3; round += 1) {
      const fresh = workerWatch.alive(rows).filter((entry) => !tried.has(`${entry.pid}|${entry.start}`));
      if (!fresh.length) break;
      for (const entry of fresh) tried.add(`${entry.pid}|${entry.start}`);
      await cleanUpLeftovers(fresh, { kill: deps.kill, readStart: deps.readStart, sleep: deps.sleep, now: deps.now, protect, observe });
      rows = await freshRows();
      workerWatch.look(rows);
    }
    if (!Array.isArray(rows)) {
      tellProblem("no look");
      return false;
    }
    if (workerWatch.alive(rows).length) {
      tellPrograms(rows);
      return false;
    }
    return !workerWatch.problem();
  }

  // A normal end: what the task left running is NOT ended (it may have asked for it) but told. The worker's helpers need a moment to go, so it is
  // looked at every 300 ms for up to 3 s.
  async function tellProgramsAtEnd() {
    let rows = null;
    for (let looks = 0; looks <= PROGRAMS_WAIT_LOOKS; looks += 1) {
      rows = await freshRows();
      workerWatch.look(rows);
      if (Array.isArray(rows) && !workerWatch.alive(rows).length) break;
      if (looks < PROGRAMS_WAIT_LOOKS) await pause(300);
    }
    const problem = problemOf(rows);
    if (problem) return tellProblem(problem);
    if (workerWatch.alive(rows).length) tellPrograms(rows);
  }

  async function recover() {
    needRecovery = false;
    if (reconnects >= 1) throw new Error("The connection to Hermes was lost twice.");
    reconnects += 1;
    const old = gateway;
    gateway = null;
    old?.close();
    const fresh = await connectGateway({ hermesPath: job.hermesPath, env, start: true });
    attach(fresh);
    const resumed = await fresh.rpc("session.resume", { session_id: sessionId });
    if (Number.isFinite(resumed?.execution_generation)) generation = resumed.execution_generation;
    if (workState(resumed) !== "idle") return;
    const text = lastAssistantText(resumed?.messages);
    if (text === null) throw new Error("Hermes stopped, but its answer could not be read back.");
    finalResult = { outcome: "completed", text, usage: { input: 0, output: 0 }, model: "" };
  }

  async function stoppedExit() {
    await reportTerminals();
    const result = await interruptNow();
    out({ type: "stopped", ended: Boolean(result.ended) });
    gateway?.close();
    return exit(130);
  }

  async function body() {
    if (usesScreen(access) && (deps.platform || process.platform) === "darwin") {
      for (const app of apps) {
        const appPath = String(app?.path ?? "");
        if (!path.isAbsolute(appPath) || !appPath.endsWith(".app")) throw new Error("One of the apps could not be opened.");
      }
      // In reverse, so the first app ends up in front.
      for (const app of [...apps].reverse()) {
        if (stopping) break;
        await openApp(app.path);
      }
      if (apps.length) await Promise.race([sleep(settleMs), stopSignal]);
    }
    if (stopping) return stoppedExit();

    attach(await connectGateway({ hermesPath: job.hermesPath, env, start: true }));
    const described = await gateway.rpc("runtime.describe", {});
    const parameters = described?.session_create?.parameters;
    // With full autonomy no tool list is sent, so Hermes need not be able to limit its tools.
    if (!Array.isArray(parameters) || (!handsOff && (!parameters.includes("toolsets") || !parameters.includes("ignore_rules")))) {
      out({ type: "error", message: "This Hermes version can't limit its tools for one task, so nothing was started." });
      gateway.close();
      return exit(1);
    }
    if (stopping) return stoppedExit();

    // Does Hermes have a model it can really serve? A brand-new Hermes only has a sample model written down, and a task would
    // fail halfway. Only a clear "no" stops here; an older Hermes without this question, a slow answer or anything odd goes on.
    // Hermes's own error text is never passed on: it may hold private details.
    const ready = await Promise.race([gateway.rpc("setup.runtime_check", {}, modelWait).catch(() => null), stopSignal]);
    if (stopping) return stoppedExit();
    if (ready && typeof ready === "object" && ready.ok === false) {
      out({ type: "error", code: "needs_model", message: "Hermes has no AI model it can use yet, so nothing was started." });
      gateway.close();
      return exit(1);
    }

    // Full autonomy: the session is Hermes as the person set it up (its own tools, connections, skills, memory and rules). No tool list, no
    // ignore_rules, no settings of its own: nothing is limited here.
    const baseToolsets = Array.isArray(job.toolsets) ? job.toolsets : TOOL_GROUPS[access] || [];
    const createParams = {
      request_id: hex32(),
      source: "cli",
      title: String(job.title ?? "Agent OS task"),
      ...(handsOff ? {} : { toolsets: baseToolsets, ignore_rules: true }),
      cwd: job.cwd
    };
    if (parameters.includes("run_budget") && Number(job.budgetSeconds) > 0) createParams.run_budget = Number(job.budgetSeconds);

    // Mouse and keyboard (app control and full): "always allow" saved in Hermes means it would not ask, and the brake would stop the task. Then the
    // session starts with its own settings (same model and provider); if that would lose a stricter setting, nothing starts.
    if ((access === "computer" || full) && !handsOff) {
      const listed = await Promise.race([readConfig("command_allowlist"), stopSignal]);
      if (stopping) return stoppedExit();
      if (allowlistState(listed) === "some") {
        const keys = { model: "model.default", provider: "model.provider", baseUrl: "model.base_url", deny: "approvals.deny", mode: "computer_use.permission_mode", manifest: "computer_use.capability_manifest", hooks: "hooks" };
        // At the same time: each read starts Hermes once and takes about half a second.
        const values = await Promise.race([Promise.all(Object.values(keys).map((key) => readConfig(key))), stopSignal]);
        if (stopping) return stoppedExit();
        const reads = Object.fromEntries(Object.keys(keys).map((name, index) => [name, values[index]]));
        const own = ownSettingsFor(reads, parameters);
        if (own.refused) {
          out({
            type: "error",
            code: "always_allow",
            message: 'Hermes has "always allow" saved for mouse and keyboard in its own settings, so Agent OS can\'t check each step. Remove those entries (command_allowlist) in Hermes and try again. Nothing was started.'
          });
          gateway.close();
          return exit(1);
        }
        Object.assign(createParams, own.params);
        ownSettings = true;
      }
    }
    // Right after Hermes has started on a busy computer, the first session can take longer than one wait. It is asked for once
    // more with the same request_id: Hermes answers that with the same session, never a second one. No task text has been sent.
    const makeSession = (params) =>
      gateway.rpc("session.create", params, createWait).catch((error) => {
        if (!error?.timedOut || stopping) throw error;
        return gateway.rpc("session.create", params, createWait);
      });
    const created = await makeSession(createParams);
    sessionId = created?.stored_session_id;
    if (!sessionId) throw new Error("Hermes did not start a session.");
    if (Number.isFinite(created?.execution_generation)) generation = created.execution_generation;
    out({ type: "session", id: sessionId });

    // Hermes's own list of what is switched on, before any task text goes in.
    let info = created?.info;
    if (!info || typeof info !== "object") {
      info = (await gateway.rpc("session.info", { session_id: sessionId }).catch(() => null))?.info ?? null;
    }
    // Full autonomy: nothing is checked, the names are only noted for the activity (each connection as one entry, never its tool names).
    const checked = handsOff ? { names: toolNamesOf(info) } : checkSwitchedOn(access, info);
    if (checked.names) out({ type: "tools", names: handsOff ? autonomyNames(checked.names) : checked.names, model: typeof info?.model === "string" ? info.model : "" });
    if (handsOff && checked.names.some(isAgentOsToolName)) out({ type: "system", text: "Agent OS itself is one of Hermes's connections. A helper may not use it: a call to it is refused where Hermes asks." });
    if (checked.problem) {
      const shown = (checked.extra || checked.names || []).join(", ");
      const message =
        checked.problem === "unreadable" || checked.problem === "empty"
          ? "Agent OS could not read which tools Hermes switched on, so nothing was started."
          : checked.problem === "yolo"
          ? "Hermes is set to act without asking in this profile, so Agent OS can't check each step. Set Hermes approvals to manual or smart, then try again."
          : `Hermes switched on more tools than you approved (${shown}). Nothing was started.`;
      out({ type: "error", message });
        gateway.close();
      return exit(1);
    }
    if (stopping) return stoppedExit();

    // A fresh look at the workers that are already there, right before the task text goes in: the new one is the task's.
    if (ownSettings && workerWatch) {
      workerWatch.baseline(await freshRows());
      watching = true;
    }
    await gateway.rpc("prompt.submit", { session_id: sessionId, input_id: hex32(), text: String(job.prompt ?? "") });
    // The worker starts about half a second later and a short turn may be over before the next look, so it is looked for at once.
    if (watching) {
      void (async () => {
        for (let looks = 0; looks < 10 && !finished && !stopping && ["no look", "not seen"].includes(workerWatch.problem()); looks += 1) {
          await sleep(300);
          workerWatch.look(await freshRows());
        }
      })();
    }

    while (!finalResult && !stopping && !violation && !failure) {
      if (needRecovery) {
        try {
          await recover();
        } catch (error) {
          failure = String(error?.message || "The connection to Hermes was lost.");
        }
        continue;
      }
      await Promise.race([wakePromise, stopSignal]);
    }

    if (violation) {
      await reportTerminals();
      const result = await interruptNow();
      out({ type: "stopped", ended: Boolean(result.ended) });
        gateway?.close();
      return exit(1);
    }
    if (stopping) return stoppedExit();
    if (failure) {
      await reportTerminals();
      out({ type: "error", message: failure });
      const result = await interruptNow();
      out({ type: "stopped", ended: Boolean(result.ended) });
      gateway?.close();
      return exit(1);
    }

    finished = true;
    await queue;
    // A full task that ended normally: say if a command it started still runs. It is not stopped (the task may have asked for it).
    if (watching) await tellProgramsAtEnd();
    else if (full) {
      const listed = await listProcessesSurely(gateway, sessionId);
      if (!listed.ok) out({ type: "programs", checked: false, why: listed.why });
      else if (listed.running.length) out({ type: "programs", checked: true, command: leftoverCommand(listed.running[0].command) });
    }
    await reportTerminals();
    out({ type: "result", ...finalResult });
    gateway.close();
    return exit(finalResult.outcome === "completed" ? 0 : 1);
  }

  // The task's own time limit goes on while a question is open: at its end the open question is No.
  const budgetTimer = Number(job.budgetSeconds) > 0 ? setTimeout(() => desk.stop(), Number(job.budgetSeconds) * 1000) : null;
  const done = body()
    .catch(async (error) => {
      if (stopping) return stoppedExit();
      out({ type: "error", message: String(error?.message || "The task could not run.") });
      if (sessionId) {
        const result = await interruptNow();
        out({ type: "stopped", ended: Boolean(result.ended) });
          }
      gateway?.close();
      return exit(1);
    })
    .finally(() => {
      finished = true;
      clearTimeout(budgetTimer);
      clearInterval(terminalTimer);
    });
  return { requestStop, done, answer: (message) => desk.answer(message) };
}

// ---- the program itself ----------------------------------------------------------------------------------------

function isMain() {
  try {
    return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function main() {
  const out = (object) => process.stdout.write(`${JSON.stringify(object)}\n`);
  const exit = (code) => {
    process.stdout.write("", () => process.exit(code));
  };
  let controller = null;
  let earlyStop = false;
  // A stop that comes before the job is read must still prevent anything from starting.
  const onStop = () => {
    if (controller) controller.requestStop();
    else earlyStop = true;
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);

  let buffer = "";
  let jobRead = false;
  process.stdin.setEncoding("utf8");
  // After the job line, every line is the server's answer to a question ({"type":"answer","id":...,"allow":true|false}).
  // A line that is not valid JSON, or does not answer the open question, is ignored.
  const readAnswers = () => {
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        controller?.answer(JSON.parse(line));
      } catch {
        // not a line we understand
      }
    }
    if (buffer.length > 65536) buffer = "";
  };
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    if (jobRead) return readAnswers();
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    jobRead = true;
    let job;
    const jobLine = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    try {
      job = JSON.parse(jobLine);
    } catch {
      out({ type: "error", message: "The task runner got a job it could not read." });
      exit(1);
      return;
    }
    if (earlyStop) {
      out({ type: "stopped", ended: true });
      exit(130);
      return;
    }
    controller = startTask(job, { out, exit });
    readAnswers();
  });
  process.stdin.on("end", onStop);
  process.stdin.on("close", onStop);
  // Closed before any job arrived: nothing to do but leave.
  process.stdin.on("end", () => {
    if (!jobRead) {
      out({ type: "stopped", ended: true });
      exit(130);
    }
  });
}

if (isMain()) main();
