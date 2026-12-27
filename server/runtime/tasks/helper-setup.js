// Installing a missing helper for a handed task. The ONLY thing this file can ever install is Hermes, through the
// existing Setup job with the one fixed step "hermes-install". Nothing that comes in through a connected app (a name,
// an address, a version, an argument) is ever passed on: the functions below take no such input at all, and the Setup
// job itself builds its plan fresh and ignores everything but the step's id.
//
//   offer("hermes")  -> can Agent OS offer to install it? Yes with the plain list of what the install does, or No with a sentence.
//   start("hermes")  -> starts that one Setup step (after the person's Yes in the Agent OS window, which manager.js checks).
//   wait / cancel    -> follow or stop that job.
//   hasModel(...)    -> has Hermes got an AI model (or a sign-in) set up? Asked through Hermes's own config, as the Home page does.
//
// "Not found" is not the same as "not there": a Hermes that exists but cannot be found (a broken link, a program that
// is not on the PATH) must never be installed over, because that could damage the person's profiles. So any trace of
// an existing Hermes (its folder, or a launcher of any kind) means: no offer, and no install. The check only looks at
// whether names exist, and whether the folder is empty; it never opens or lists anything inside it.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hermesFallbackPaths } from "../agents/detect.js";
import { readAgentModel } from "../setup/models.js";
import { buildSetupPlan } from "../setup/plan.js";
import { getLoginShellEnv } from "../sessions/shell-env.js";
import { cancelSetupJob, getSetupJob, startSetupJob } from "../setup/jobs.js";
import { systemCheck } from "../setup/system-check.js";

// The only step this file ever starts.
export const INSTALL_STEP = "hermes-install";

export const TRACE_MESSAGE =
  "There is already a Hermes folder on this computer, but Agent OS can't find a working Hermes in it. Agent OS won't install over it. Open Setup to look at it.";

export const SHELL_UNREADABLE =
  "Agent OS could not read your shell settings, so it can't tell whether Hermes is already on this computer, and it won't install over one. Open Setup.";

export const MODEL_SENTENCE =
  "Then you choose an AI model for Hermes in Setup, or sign in. The task waits until you have.";

const MAX_WAIT_MS = 60 * 60 * 1000;

async function exists(target) {
  // lstat, not stat: a link that points nowhere is still a trace.
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? false : true; // cannot tell (no permission): treat as there
  }
}

// True when the folder exists and holds at least one thing (or is not a plain folder). Only the first entry's existence is read.
async function folderHasSomething(folder) {
  let handle;
  try {
    const info = await fs.lstat(folder);
    if (!info.isDirectory()) return true;
    handle = await fs.opendir(folder);
    return (await handle.read()) !== null;
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? false : true;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Any sign that Hermes is, or was, on this computer. Every input can be given, so a test never looks at the real one.
export async function findHermesTrace({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  launcherPaths = hermesFallbackPaths()
} = {}) {
  const folders = new Set([path.join(home, ".hermes")]);
  if (env.HERMES_HOME) folders.add(env.HERMES_HOME);
  if (platform === "win32" && env.LOCALAPPDATA) folders.add(path.join(env.LOCALAPPDATA, "hermes"));
  for (const folder of folders) if (await folderHasSomething(folder)) return true;
  const names = platform === "win32" ? ["hermes.exe", "hermes.cmd", "hermes.bat", "hermes"] : ["hermes"];
  const places = [...launcherPaths];
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (dir) for (const name of names) places.push(path.join(dir, name));
  }
  for (const place of places) if (await exists(place)) return true;
  return false;
}

function approxSentence(approx) {
  const mb = Number.isFinite(approx?.mb) ? `about ${approx.mb >= 1000 ? `${(approx.mb / 1000).toFixed(1)} GB` : `${approx.mb} MB`}` : null;
  const minutes = Array.isArray(approx?.minutes) && approx.minutes.length === 2 ? `${approx.minutes[0]} to ${approx.minutes[1]} minutes` : null;
  if (!mb && !minutes) return "The size is not known. It can take several minutes.";
  return `Size and time: ${[mb ? `${mb} to download` : "size not known", minutes ? `about ${minutes}` : "time not known"].join(", ")}.`;
}

// The sentences the card shows before the Yes. They become part of the question's `warnings`, so they are part of its
// fingerprint: the Yes covers exactly these words.
// A change that only happens on another system ("On Linux, …" on a Mac) is left out: it would only confuse.
const OTHER_SYSTEM = { darwin: /^On Linux,/, linux: /^On macOS,/, win32: /^On (Linux|macOS),/ };

export function installLines(offer, platform = process.platform) {
  return [
    `Hermes comes from its official source: ${offer.sourceUrl}`,
    ...offer.changes.filter((change) => !OTHER_SYSTEM[platform]?.test(change)),
    approxSentence(offer.approx),
    MODEL_SENTENCE
  ];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A job's end, in one plain sentence for the person. Never the installer's own output.
function reasonOf(job) {
  if (job.status === "cancelled") return "The install was cancelled.";
  const failed = (job.steps || []).find((step) => step.status === "failed" && typeof step.error === "string");
  const text = failed?.error?.trim() || "";
  if (text && text.length <= 200 && !/[\r\n]/.test(text)) return /[.!?]$/.test(text) ? text : `${text}.`;
  return "The installer did not finish.";
}

export function createHelperSetup(deps = {}) {
  const check = deps.systemCheck || systemCheck;
  const plan = deps.buildSetupPlan || buildSetupPlan;
  const startJob = deps.startSetupJob || startSetupJob;
  const getJob = deps.getSetupJob || getSetupJob;
  const cancelJob = deps.cancelSetupJob || cancelSetupJob;
  const readModel = deps.readAgentModel || readAgentModel;
  // A Hermes may be set up only in the person's shell file (HERMES_HOME, or a folder on the PATH that this server was not
  // started with). So the trace is looked for with the server's own environment AND the login shell's. true / false, or
  // null when the login shell could not be read: then nobody knows, and nothing is offered.
  const loginEnv =
    deps.loginEnv ||
    (async () => {
      const answer = await getLoginShellEnv();
      return answer?.source === "fallback" || !answer?.env ? null : answer.env;
    });
  const findTrace = deps.findTrace || findHermesTrace;
  const trace =
    deps.trace ||
    (async () => {
      const own = await findTrace();
      if (own) return true;
      const fromShell = await loginEnv().catch(() => null);
      if (!fromShell) return null;
      return findTrace({ env: fromShell });
    });
  const pollMs = deps.pollMs ?? 1000;
  const maxWaitMs = deps.maxWaitMs ?? MAX_WAIT_MS;

  const no = (message) => ({ ok: false, code: "agent_not_installed", message });

  async function offer(agent, { refresh = false } = {}) {
    if (agent !== "hermes") return no("Only Hermes can be installed for a task.");
    try {
      const found = await trace();
      if (found === null) return no(SHELL_UNREADABLE);
      if (found) return no(TRACE_MESSAGE);
      const result = await check({ refresh });
      if (result?.agents?.hermes?.detected?.installed) return no("Hermes was just found on this computer. Ask again.");
      const built = plan(result, { agents: ["hermes"] });
      const blocked = (built.blocked || []).find((item) => item.agentId === "hermes");
      if (blocked) return no(blocked.reason);
      const skipped = (built.steps || []).find((step) => step.id === "hermes-skip-unsupported");
      if (skipped) return no(skipped.description || "Hermes is not supported on this computer.");
      const manual = (built.manualSteps || []).find((item) => item.agentId === "hermes");
      if (manual) return no(`Installing Hermes needs a step only you can do first: ${manual.reason} Open Setup.`);
      const step = (built.steps || []).find((item) => item.id === INSTALL_STEP);
      if (!step) return no("Agent OS can't install Hermes on this computer from here. Open Setup.");
      return {
        ok: true,
        changes: [...(step.changes || []), ...(step.passwordMoments || [])],
        sourceUrl: step.sourceUrl,
        approx: { mb: Number.isFinite(step.approxMb) ? step.approxMb : null, minutes: Array.isArray(step.approxMinutes) ? step.approxMinutes : null }
      };
    } catch {
      return no("Agent OS could not check whether Hermes can be installed. Open Setup.");
    }
  }

  // The trace is looked for once more here, right before anything starts. Exactly one step is passed, always the same.
  async function start(agent) {
    if (agent !== "hermes") return no("Only Hermes can be installed for a task.");
    const found = await trace().catch(() => null);
    if (found === null) return no(SHELL_UNREADABLE);
    if (found) return no(TRACE_MESSAGE);
    try {
      const job = await startJob({ steps: [INSTALL_STEP] });
      return { ok: true, jobId: job.id };
    } catch (error) {
      if (error?.code === "job_already_running") {
        // Not a failure: the caller (manager.js) puts the question back, so a new Yes starts it once the other job is done.
        return { ...no("Another Setup job is running right now, so Hermes was not installed. Answer Yes again when it is done."), code: "setup_busy" };
      }
      return no("Agent OS could not start the Hermes install. Open Setup.");
    }
  }

  // Follows the job until it ends. The progress lines are Agent OS's own fixed words, never the installer's output.
  async function wait(jobId, onProgress = () => {}) {
    const deadline = Date.now() + maxWaitMs;
    onProgress("The official Hermes installer is running…");
    while (Date.now() < deadline) {
      const job = await getJob(jobId).catch(() => null);
      if (!job) return { ok: false, reason: "Agent OS lost track of the installer." };
      if (job.status === "succeeded") {
        onProgress("Checking that Hermes works…");
        return { ok: true };
      }
      if (job.status !== "running") return { ok: false, cancelled: job.status === "cancelled", reason: reasonOf(job) };
      await sleep(pollMs);
    }
    return { ok: false, reason: "The install took more than an hour, so Agent OS stopped waiting." };
  }

  async function cancel(jobId) {
    return cancelJob(jobId);
  }

  // Has Hermes an AI model set? Asked through Hermes's own `config get` (under a second), as the Home page does. NOT
  // through `hermes doctor`: that takes up to a minute and reports a problem for many things a task never needs, so a
  // working Hermes would be refused every task (seen on a real Mac, 2026-12-27). Only a clear "nothing is set" counts
  // as no model. When it could not be read, the answer is "yes": the task then fails on its own with a plain note.
  async function hasModel(agent, detected) {
    if (agent !== "hermes") return true;
    try {
      const info = await readModel("hermes", detected);
      return info?.known === false || Boolean(info?.model);
    } catch {
      return true;
    }
  }

  return { offer, start, wait, cancel, hasModel, hasTrace: () => trace() };
}

let defaultHelperSetup = null;

export function getHelperSetup() {
  if (!defaultHelperSetup) defaultHelperSetup = createHelperSetup();
  return defaultHelperSetup;
}
