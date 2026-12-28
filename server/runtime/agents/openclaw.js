// Adapter for the OpenClaw CLI. OpenClaw is not installed on the dev
// machine, so this is built from the published docs and exercised only
// against fake CLIs in test/agents.test.js; see the deliverable report for
// exactly which flags are assumed.
import { promises as fs } from "node:fs";
import path from "node:path";
import { cliCwd } from "../cli-cwd.js";
import { runCommand } from "../safety.js";
import { buildTaskRun as buildOpenclawTaskRun, fullHasScreen as openclawFullHasScreen, taskSupport as openclawTaskSupport } from "./openclaw-task.js";
import {
  cachedFeatures,
  openclawFallbackPaths,
  resolveBinary,
  runHelp,
  runVersion,
  splitVersion,
  withDetectCache
} from "./detect.js";

const DOCTOR_TIMEOUT_MS = 30 * 1000;
const EXEC_MODE_TIMEOUT_MS = 10 * 1000;
const GATEWAY_STATUS_TIMEOUT_MS = 10 * 1000;
const GATEWAY_ACTION_TIMEOUT_MS = 30 * 1000;
const SAFETY_ACTION_TIMEOUT_MS = 15 * 1000;

// The Gateway transport (`openclaw agent ...`, used while the OpenClaw
// service runs) is read from `openclaw agent --help`; the older stdin transport
// (`openclaw agent exec`) from `openclaw agent exec --help`.
export function gatewayFeaturesFromHelp(text) {
  const raw = String(text ?? "");
  return {
    sessionId: /--session-id\b/.test(raw),
    messageFileGateway: /--message-file\b/.test(raw),
    jsonGateway: /--json\b/.test(raw),
    modelOverride: /--model\b/.test(raw)
  };
}

// What a handed task needs from `agent exec --help` (see openclaw-task.js). A longer word that only starts the same does not count.
export function taskFeaturesFromHelp(text) {
  const raw = String(text ?? "");
  return { configOverride: /--config-override(?![\w-])/.test(raw), timeout: /--timeout(?![\w-])/.test(raw) };
}

async function detectFeatures(binPath) {
  const [execHelp, agentHelp] = await Promise.all([
    runHelp(binPath, ["agent", "exec", "--help"], 8000),
    runHelp(binPath, ["agent", "--help"], 8000)
  ]);
  const text = execHelp.text;
  const features = {
    agentExec: execHelp.ok,
    messageFile: /--message-file\b/.test(text),
    cwd: /--cwd\b/.test(text),
    json: /--json\b/.test(text),
    ...taskFeaturesFromHelp(text),
    ...gatewayFeaturesFromHelp(agentHelp.text)
  };
  if (!execHelp.text.trim() && !agentHelp.text.trim()) features.helpFailed = true;
  return features;
}

async function detect({ refresh = false } = {}) {
  return withDetectCache("openclaw", refresh, async () => {
    try {
      const binPath = await resolveBinary("openclaw", openclawFallbackPaths());
      if (!binPath) {
        return {
          installed: false,
          path: "",
          version: "",
          features: {},
          error: "openclaw was not found on PATH or in common install locations."
        };
      }
      const versionText = await runVersion(binPath);
      const { version, versionFull } = splitVersion(versionText);
      const features = await cachedFeatures(`openclaw:${binPath}:${version}`, () => detectFeatures(binPath));
      return { installed: true, path: binPath, version, versionFull, features };
    } catch (error) {
      return { installed: false, path: "", version: "", features: {}, error: error?.message || "OpenClaw detection failed." };
    }
  });
}

function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Doctor findings that are not real problems on a single-user desktop.
// Seen on a real OpenClaw 2026.9.6 install.
const ADVISORY_FINDINGS = [
  {
    pattern: /bound to loopback/i,
    explain: "(This is the safer setting: only this computer can reach the gateway. Agent OS leaves it as is.)"
  },
  {
    pattern: /plaintext secret-bearing config/i,
    explain: "(OpenClaw keeps some settings, such as its gateway token, in plain text in ~/.openclaw/openclaw.json.)"
  },
  {
    pattern: /allowSystemProfileImport/i,
    explain: "(See Safety: Agent OS can turn this off.)"
  }
];

async function configStatus(detected) {
  if (!detected?.installed) {
    return { ok: false, summary: "OpenClaw is not installed.", problems: [], fixHint: "Install the OpenClaw CLI, then refresh." };
  }
  const doctor = await runCommand(detected.path, ["doctor", "--json"], DOCTOR_TIMEOUT_MS);
  // openclaw doctor --json always exits 0; the ok field is the real signal.
  const doctorJson = parseJsonLoose(doctor.stdout);
  if (doctorJson && typeof doctorJson.ok === "boolean") {
    const findings = Array.isArray(doctorJson.findings)
      ? doctorJson.findings.map((finding) => String(finding?.message || "")).filter(Boolean)
      : [];
    const problems = [];
    const notes = [];
    for (const message of findings) {
      const advisory = ADVISORY_FINDINGS.find((rule) => rule.pattern.test(message));
      if (advisory) notes.push(`${message} ${advisory.explain}`);
      else problems.push(message);
    }
    // Doctor also flags things that are fine (or deliberately safer) for a
    // single-user desktop, so "ok" only means no real problems remain.
    const ok = doctorJson.ok || problems.length === 0;
    return {
      ok,
      summary: ok ? "OpenClaw is set up." : "OpenClaw doctor found problems.",
      problems: problems.slice(0, 5),
      notes: notes.slice(0, 5)
    };
  }
  const status = await runCommand(detected.path, ["status", "--json"], DOCTOR_TIMEOUT_MS);
  const statusJson = parseJsonLoose(status.stdout);
  if (statusJson) {
    const ok = Boolean(statusJson.ok);
    return {
      ok,
      summary: ok ? "OpenClaw status looks ok." : "OpenClaw status reports a problem.",
      problems: ok ? [] : [String(statusJson.error || statusJson.message || "OpenClaw status reported a problem.")]
    };
  }
  return { ok: false, summary: "Could not read OpenClaw status.", problems: [] };
}

async function safetyStatus(detected) {
  if (!detected?.installed) {
    return { permissive: false, summary: "OpenClaw is not installed.", actions: [] };
  }
  const [execResult, cookieResult] = await Promise.all([
    runCommand(detected.path, ["config", "get", "tools.exec.mode"], EXEC_MODE_TIMEOUT_MS),
    runCommand(detected.path, ["config", "get", "browser.allowSystemProfileImport"], EXEC_MODE_TIMEOUT_MS)
  ]);
  // `actions` are fixes for things that are too open; `choices` are optional
  // switches that are never a finding; `notes` are calm facts shown with an
  // info mark.
  const actions = [];
  const choices = [];
  const notes = [];
  const summaries = [];
  const exec = execModeRead(execResult);
  // A read that failed, or whose lines cannot be told apart, says nothing about the mode (final review, Sa M2): the
  // answer is "not known", as Hermes's is (hermes.js approvalsSafety), and nothing is offered. It used to read as "full",
  // so a locked config showed "OpenClaw can run commands without asking" and offered a Fix that could loosen a "deny".
  if (!exec.known) return { permissive: false, summary: EXEC_UNREADABLE, actions: [], choices: [], notes: [], known: false };
  const execValue = exec.value;
  // A missing value defaults to "full" upstream, which is the permissive one.
  if (!execValue || execValue === "full") {
    summaries.push("OpenClaw can run commands without asking (tools.exec.mode = full).");
    actions.push({
      id: "exec-ask",
      label: "Make OpenClaw ask before running commands",
      description: "Sets tools.exec.mode to ask, so OpenClaw prompts before running shell commands."
    });
  } else if (execValue === "ask") {
    summaries.push("OpenClaw asks before each new command (tools.exec.mode = ask).");
    // OpenClaw's own recommended mode: its reviewer lets routine commands run
    // and asks only about risky ones. Offered, never applied by Agent OS itself.
    choices.push({
      id: "exec-auto",
      label: "Ask only for risky commands",
      description:
        "Sets tools.exec.mode to auto, OpenClaw's own recommended mode: its reviewer lets routine commands run, and asks you about or refuses the ones it rates risky. It judges each command, so a plain delete of one file can run without asking."
    });
  } else if (execValue === "auto") {
    summaries.push(
      "OpenClaw runs routine commands on its own; its reviewer asks you about or refuses the ones it rates risky (tools.exec.mode = auto). It judges each command, so a plain delete of one file can run without asking."
    );
  } else {
    summaries.push(`OpenClaw tools.exec.mode is "${execValue}".`);
  }
  // In ask and auto, OpenClaw can only show an approval while one of its
  // approval clients is connected to its Gateway; with none it refuses at once.
  if (execValue === "ask" || execValue === "auto") {
    notes.push(
      "OpenClaw asks for approval only while its Control UI or Mac app is open. Without one, it says no to commands that need approval."
    );
  }
  // Unset means the upstream default, which allows importing cookies from
  // the user's system browser profile.
  const cookieValue = configValue(cookieResult.stdout);
  if (cookieValue !== "false") {
    summaries.push("OpenClaw may import cookies (logged-in sessions) from your system browser profile.");
    actions.push({
      id: "no-browser-cookies",
      label: "Stop OpenClaw importing browser cookies",
      description: "Sets browser.allowSystemProfileImport to false, so OpenClaw cannot copy logins from your browser."
    });
  }
  // `mode` is the exec mode that was read, so the Safety page can word its row by mode (final review, Re I4).
  return { permissive: actions.length > 0, summary: summaries.join(" "), actions, choices, notes, known: true, mode: execValue || "full" };
}

// `config get` prints a sentence instead of a value when the path is unset.
function configValue(stdout) {
  const value = String(stdout || "").trim().split("\n").pop().trim().toLowerCase();
  return /unset|not set|no value/.test(value) ? "" : value;
}

const EXEC_UNREADABLE = "Agent OS could not read OpenClaw's approvals setting.";
// What OpenClaw says for a path that is unset: a sentence instead of a value (on stdout with exit 0 in older builds, on
// stderr with exit 1 in 2026.10.10).
const UNSET_SENTENCE = /valid but unset|not set|no value/i;
// The modes Agent OS reads from more than one line of output (a notice may come before or after the value): "full" is handled
// before this (it wins from any line), and these are the others it knows (L2 of the last re-review: deny and allowlist were missing,
// so a notice beside them read as "not known" and the Team Room refused).
const KNOWN_EXEC_MODES = new Set(["ask", "auto", "deny", "allowlist"]);

// What `openclaw config get tools.exec.mode` printed, as { known, value } (final review, Sa M2). A read that failed or timed
// out is not known (the Hermes guard). A read that worked and printed nothing is an unset path, the upstream default, full
// (the real CLI prints a sentence for that, which configValue turns into "" as well). "full" wins from ANY line, so a notice
// printed after the value can never turn it into something safer (failing open would hide the permissive mode). With more
// than one line, a line that is exactly one of the modes Agent OS knows (ask, auto, deny, allowlist) is the value; if there
// is not exactly one such word, the mode is not known. One line is the value.
function execModeRead(result) {
  // A path that is unset is not a failed read, even when OpenClaw says it with exit 1 (re-review R2): 2026.10.10 prints
  // nothing on stdout, "Config path is valid but unset…" on stderr and exits 1, which is the permissive default, full. So
  // before giving up on a failed read, the sentence is looked for on either stream (the way channelIsDefault does for Hermes).
  if (!result?.ok) {
    const said = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.split(/\r?\n/);
    return said.some((line) => UNSET_SENTENCE.test(line)) ? { known: true, value: "" } : { known: false, value: "" };
  }
  const lines = String(result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  if (lines.length === 0) return { known: true, value: "" };
  if (lines.includes("full")) return { known: true, value: "full" };
  if (lines.length === 1) return { known: true, value: configValue(lines[0]) };
  const words = [...new Set(lines.filter((line) => KNOWN_EXEC_MODES.has(line)))];
  return words.length === 1 ? { known: true, value: words[0] } : { known: false, value: "" };
}

function runningFromText(text) {
  const value = String(text || "");
  if (/not running|inactive|stopped/i.test(value)) return false;
  return /running|active|loaded/i.test(value);
}

const service = {
  async status(detected) {
    if (!detected?.installed) return { running: false, text: "OpenClaw is not installed." };
    const result = await runCommand(detected.path, ["gateway", "status", "--json"], GATEWAY_STATUS_TIMEOUT_MS);
    const parsed = parseJsonLoose(result.stdout);
    if (parsed && typeof parsed.running === "boolean") {
      return { running: parsed.running, text: result.stdout || result.stderr || "" };
    }
    const text = `${result.stdout}\n${result.stderr}`.trim();
    return { running: runningFromText(text), text };
  },
  start(detected) {
    return {
      agentId: "openclaw",
      kind: "service",
      title: "OpenClaw gateway start",
      command: detected.path,
      args: ["gateway", "start"],
      cwd: cliCwd(),
      timeoutMs: GATEWAY_ACTION_TIMEOUT_MS
    };
  },
  stop(detected) {
    return {
      agentId: "openclaw",
      kind: "service",
      title: "OpenClaw gateway stop",
      command: detected.path,
      args: ["gateway", "stop"],
      cwd: cliCwd(),
      timeoutMs: GATEWAY_ACTION_TIMEOUT_MS
    };
  },
  restart(detected) {
    return {
      agentId: "openclaw",
      kind: "service",
      title: "OpenClaw gateway restart",
      command: detected.path,
      args: ["gateway", "restart"],
      cwd: cliCwd(),
      timeoutMs: GATEWAY_ACTION_TIMEOUT_MS
    };
  }
};

const DEFAULT_SESSION_ID = "agentos-runs";
// Session ids and model ids are passed as ONE argv item (never through a
// shell), but are still limited to a plain alphabet, and a model may not start
// with "-" so it can never be read as a flag.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
export const OPENCLAW_MODEL_PATTERN = /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,99}$/;
// A reply is JSON in one document; keep a generous but bounded amount of it.
const MAX_COLLECTED_BYTES = 4 * 1024 * 1024;

// checkService defaults to the real gateway status check; adapter unit tests
// pass a stub here so buildRun stays testable without a real binary/PATH,
// including on Windows where the fake CLIs' shebangs cannot run directly.
//
// options (set by trusted server code, never an HTTP request):
//   sessionId  which OpenClaw conversation to use (the Team Room gives each
//              room its own, so it never touches your main one)
//   model      a model override for this run, e.g. "ollama/phi4"
async function buildRun({ prompt, cwd, detected, runDir, options = {}, checkService = service.status }) {
  const features = detected?.features || {};
  const status = await checkService(detected);

  if (status?.running && features.messageFileGateway) {
    // The prompt goes into a file, never argv, so it never shows in `ps`.
    // agent exec refuses to run while a gateway owns the state dir, so the
    // gateway's own `agent` command is used, on its own session.
    const messageFile = path.join(runDir, "message.txt");
    await fs.writeFile(messageFile, String(prompt ?? ""), { mode: 0o600 });
    const notices = [];
    const args = ["agent"];
    if (features.sessionId) {
      const wanted = typeof options.sessionId === "string" ? options.sessionId : "";
      args.push("--session-id", SESSION_ID_PATTERN.test(wanted) ? wanted : DEFAULT_SESSION_ID);
    } else {
      notices.push("This OpenClaw version can't use a separate conversation, so this turn shares your main OpenClaw session.");
    }
    args.push("--message-file", messageFile);
    if (features.jsonGateway) args.push("--json");
    if (typeof options.model === "string" && options.model) {
      if (features.modelOverride && OPENCLAW_MODEL_PATTERN.test(options.model)) args.push("--model", options.model);
      else notices.push("This OpenClaw version can't switch models for one run, so it used its own model setting.");
    }
    const plan = {
      agentId: "openclaw",
      kind: "agent",
      title: "OpenClaw agent (gateway transport)",
      command: detected.path,
      args,
      cwd: runDir,
      redact: [messageFile],
      timeoutMs: 30 * 60 * 1000,
      ...(notices.length ? { notices } : {}),
      async onExit() {
        await fs.rm(messageFile, { force: true }).catch(() => {});
      }
    };
    if (features.jsonGateway) Object.assign(plan, wholeDocumentParser());
    return plan;
  }

  if (!status?.running && features.agentExec && features.messageFile) {
    const args = ["agent", "exec", "--message-file", "-", "--json"];
    if (features.cwd) args.push("--cwd", cwd);
    return {
      agentId: "openclaw",
      kind: "agent",
      title: "OpenClaw agent exec (stdin transport)",
      command: detected.path,
      args,
      cwd: runDir,
      stdin: prompt,
      // --json prints one envelope; parseLine turns it into a result + usage.
      parseLine,
      timeoutMs: 30 * 60 * 1000
    };
  }

  if (!status?.running && features.agentExec) {
    return {
      agentId: "openclaw",
      kind: "agent",
      title: "OpenClaw agent exec (argv transport)",
      command: detected.path,
      args: ["agent", "exec", "--json", "--", prompt],
      cwd: runDir,
      parseLine,
      timeoutMs: 30 * 60 * 1000
    };
  }

  // Old versions only: the prompt has to go on the command line, and the run
  // shares the user's main OpenClaw session.
  return {
    agentId: "openclaw",
    kind: "agent",
    title: status?.running ? "OpenClaw agent -m (gateway transport)" : "OpenClaw agent -m (legacy transport)",
    command: detected.path,
    args: ["agent", "-m", prompt],
    cwd: runDir,
    notices: [
      "This OpenClaw version can't read the prompt from a file, so it is passed on the command line and the run shares your main OpenClaw session."
    ],
    timeoutMs: 30 * 60 * 1000
  };
}

// ---------------------------------------------------------------------------
// Gateway output: ONE pretty-printed JSON document over many lines
// ---------------------------------------------------------------------------

// Returns { parseLine, onOutputEnd } sharing one buffer: parseLine collects
// stdout (and drops each line from the log), onOutputEnd parses the whole
// document once the run's output has ended. stderr (the ExperimentalWarning
// and "Retrying with ..." noise) is left alone and stays ordinary stderr lines.
function wholeDocumentParser(toEvents = eventsFromDocument) {
  const lines = [];
  let bytes = 0;
  let overflow = false;
  return {
    parseLine(line, stream) {
      if (stream !== "stdout") return null;
      if (overflow) return false;
      bytes += line.length + 1;
      if (bytes > MAX_COLLECTED_BYTES) {
        overflow = true;
        return false;
      }
      lines.push(line);
      return false;
    },
    onOutputEnd() {
      const collected = lines.splice(0);
      if (!collected.length && !overflow) return null;
      const doc = overflow ? null : parseDocument(collected);
      if (!doc) {
        // Not the JSON we expected: keep what was printed, as plain lines, so
        // nothing is lost (the Team Room reads these as the reply).
        const kept = collected.filter((line) => line.trim()).slice(-200);
        const events = kept.map((line) => ({ type: "line", text: line }));
        if (overflow) events.push({ type: "system", text: "OpenClaw printed more output than Agent OS keeps, so the reply was not read." });
        return events;
      }
      return toEvents(doc);
    }
  };
}

// Whole text first; failing that, from the first line that opens an object
// (a CLI may print a warning line before the JSON).
function parseDocument(collected) {
  const whole = parseJsonLoose(collected.join("\n"));
  if (whole && typeof whole === "object") return whole;
  const start = collected.findIndex((line) => line.trimStart().startsWith("{"));
  if (start > 0) {
    const tail = parseJsonLoose(collected.slice(start).join("\n"));
    if (tail && typeof tail === "object") return tail;
  }
  return null;
}

// Exported for tests. Field paths follow a real OpenClaw 2026.9.6 run:
//   status, result.payloads[].text, result.meta.finalAssistantVisibleText,
//   result.meta.agentMeta.{provider,model,usage,costUsd}, result.meta.toolSummary
export function eventsFromDocument(doc) {
  const result = doc?.result && typeof doc.result === "object" ? doc.result : {};
  const meta = result.meta && typeof result.meta === "object" ? result.meta : {};
  const agentMeta = meta.agentMeta && typeof meta.agentMeta === "object" ? meta.agentMeta : {};
  const events = [];

  const model = [agentMeta.provider, agentMeta.model].filter((part) => typeof part === "string" && part).join("/");
  if (model) events.push({ type: "system", text: `Model: ${model}`, model });

  const tools = meta.toolSummary;
  if (tools && typeof tools === "object" && Number(tools.calls) > 0) {
    const calls = Number(tools.calls);
    const failures = Number(tools.failures) || 0;
    const plural = calls === 1 ? "" : "s";
    events.push({
      type: "system",
      text: failures > 0 ? `OpenClaw tried ${calls} tool call${plural}; ${failures} failed.` : `OpenClaw used ${calls} tool call${plural}.`,
      data: { toolCalls: calls, toolFailures: failures }
    });
  }

  const status = typeof doc?.status === "string" ? doc.status : "";
  if (status && status !== "ok") {
    const summary = typeof doc.summary === "string" && doc.summary ? ` (${doc.summary})` : "";
    events.push({ type: "error", text: `OpenClaw reported status "${status}"${summary}.` });
  }

  const payloadTexts = Array.isArray(result.payloads)
    ? result.payloads.map((payload) => (typeof payload?.text === "string" ? payload.text.trim() : "")).filter(Boolean)
    : [];
  const text = payloadTexts.length
    ? payloadTexts.join("\n\n")
    : typeof meta.finalAssistantVisibleText === "string"
      ? meta.finalAssistantVisibleText.trim()
      : "";
  events.push({ type: "result", text, data: { ok: status === "ok", status: status || null } });

  // A cost of 0 is a real "free", so only a missing number means unknown.
  const costUsd =
    typeof agentMeta.costUsd === "number"
      ? agentMeta.costUsd
      : typeof agentMeta.usage?.cost?.total === "number"
        ? agentMeta.usage.cost.total
        : undefined;
  const usage = agentMeta.usage && typeof agentMeta.usage === "object" ? agentMeta.usage : {};
  const inputTokens = usage.input ?? usage.inputTokens;
  const outputTokens = usage.output ?? usage.outputTokens;
  if (typeof costUsd === "number" || typeof inputTokens === "number" || typeof outputTokens === "number") {
    const usageEvent = { type: "usage" };
    if (typeof costUsd === "number") usageEvent.costUsd = costUsd;
    if (typeof inputTokens === "number") usageEvent.inputTokens = inputTokens;
    if (typeof outputTokens === "number") usageEvent.outputTokens = outputTokens;
    events.push(usageEvent);
  }
  return events;
}

// The envelope has ok/final/usage/costUsd/sessionId fields per the docs.
// Usage is reported as flat costUsd/inputTokens/outputTokens, matching the
// run manager's accumulateUsage() contract (server/runtime/runs/run-manager.js),
// so a run's totals actually add up.
function parseLine(line) {
  let evt;
  try {
    evt = JSON.parse(line);
  } catch {
    return null;
  }
  if (!evt || typeof evt !== "object" || (evt.ok === undefined && evt.final === undefined)) {
    return null;
  }
  const events = [
    { type: "result", text: String(evt.final ?? ""), data: { ok: Boolean(evt.ok), status: evt.status ?? null } }
  ];
  const usage = evt.usage || {};
  const costUsd = typeof evt.costUsd === "number" ? evt.costUsd : usage.costUsd;
  const inputTokens = usage.inputTokens ?? usage.input_tokens;
  const outputTokens = usage.outputTokens ?? usage.output_tokens;
  if (typeof costUsd === "number" || typeof inputTokens === "number" || typeof outputTokens === "number") {
    events.push({ type: "usage", costUsd, inputTokens, outputTokens });
  }
  return events;
}

// no-browser-cookies needs a gateway restart to take effect (the real CLI
// prints "Restart the gateway to apply"); exec-ask applies without one (the
// real CLI prints "will apply without restarting the gateway"), and so does
// exec-auto, which changes the same setting (the CLI prints "Change will apply
// without restarting the gateway.").
const SAFETY_ACTIONS = {
  "exec-ask": { setting: ["tools.exec.mode", "ask"], restartsGateway: false },
  "exec-auto": { setting: ["tools.exec.mode", "auto"], restartsGateway: false },
  "no-browser-cookies": { setting: ["browser.allowSystemProfileImport", "false"], restartsGateway: true }
};

function safetyAction(actionId, detected) {
  const action = SAFETY_ACTIONS[actionId];
  if (!action) return null;
  const { setting, restartsGateway } = action;
  return {
    agentId: "openclaw",
    kind: "service",
    title: `OpenClaw config set ${setting[0]} ${setting[1]}`,
    command: detected.path,
    args: ["config", "set", ...setting],
    cwd: cliCwd(),
    timeoutMs: SAFETY_ACTION_TIMEOUT_MS,
    restartsGateway
  };
}

// A task handed over by a connected app (logic in openclaw-task.js).
const taskSupport = (detected, access, env) => openclawTaskSupport(detected, access, env);
// Does a full task get the screen from OpenClaw? Only when the screen program that Hermes installed is found.
const fullHasScreen = (env) => openclawFullHasScreen(env);
const buildTaskRun = async (args) => buildOpenclawTaskRun(args, wholeDocumentParser);

export default {
  id: "openclaw",
  label: "OpenClaw",
  homepage: "https://openclaw.ai",
  docsUrl: "https://docs.openclaw.ai",
  license: "MIT",
  detect,
  configStatus,
  safetyStatus,
  buildRun,
  taskSupport,
  fullHasScreen,
  buildTaskRun,
  parseLine,
  service,
  safetyAction
};
