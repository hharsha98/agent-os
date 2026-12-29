// Installing a missing Hermes for a handed task (server/runtime/tasks/helper-setup.js), with fakes only: no real
// installer, no network, no real home folder (every trace check gets a temporary one).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { INSTALL_STEP, MODEL_SENTENCE, SHELL_UNREADABLE, TRACE_MESSAGE, createHelperSetup, findHermesTrace, installLines } from "../server/runtime/tasks/helper-setup.js";

const tmp = () => mkdtemp(path.join(os.tmpdir(), "agent-os-helper-"));

function cleanCheck(over = {}) {
  return { os: "darwin", arch: "arm64", agents: { hermes: { detected: { installed: false } } }, network: [], tools: { git: { found: true } }, ...over };
}

// A helper-setup on fakes. `home` is a temporary home; nothing outside it is looked at.
async function stack(over = {}) {
  const home = await tmp();
  const calls = { start: [], cancel: [], check: [] };
  const jobs = new Map();
  const setup = createHelperSetup({
    systemCheck: async (options) => {
      calls.check.push(options);
      return over.check || cleanCheck();
    },
    startSetupJob: async (options) => {
      calls.start.push(options);
      if (over.startError) throw over.startError;
      const job = { id: "job_fake_1", status: "running", steps: [{ id: INSTALL_STEP, status: "running" }] };
      jobs.set(job.id, job);
      return job;
    },
    getSetupJob: async (id) => jobs.get(id) || null,
    cancelSetupJob: async (id) => {
      calls.cancel.push(id);
      jobs.get(id).status = "cancelled";
      return jobs.get(id);
    },
    readAgentModel: over.readAgentModel,
    trace: () => findHermesTrace({ home, env: over.env || { PATH: "" }, platform: over.platform || "darwin", launcherPaths: [path.join(home, ".local", "bin", "hermes")] }),
    pollMs: 5
  });
  return { home, calls, jobs, setup };
}

test("offer: a clean computer gets the plan's own list, source and measured size", async () => {
  const s = await stack();
  const offer = await s.setup.offer("hermes", { refresh: true });
  assert.equal(offer.ok, true);
  assert.equal(offer.sourceUrl, "https://github.com/NousResearch/hermes-agent");
  assert.ok(offer.changes.some((line) => line.includes("~/.hermes")));
  assert.deepEqual(offer.approx, { mb: 1100, minutes: [3, 10] }, "the size measured on an Apple silicon Mac");
  assert.deepEqual(s.calls.check, [{ refresh: true }], "a fresh system check");
  const lines = installLines(offer);
  assert.match(lines[0], /^Hermes comes from its official source: https:\/\/github\.com\/NousResearch\/hermes-agent/);
  assert.ok(lines.includes("Size and time: about 1.1 GB to download, about 3 to 10 minutes."));
  assert.ok(lines.some((line) => line.includes("about 4 GB on disk")));
  assert.ok(installLines({ ...offer, approx: { mb: null, minutes: null } }).includes("The size is not known. It can take several minutes."));
  assert.equal(lines[lines.length - 1], MODEL_SENTENCE);
  assert.match(MODEL_SENTENCE, /you choose an AI model for Hermes/);
  assert.match(installLines({ ...offer, approx: { mb: 220, minutes: [2, 5] } }).join("\n"), /about 220 MB to download, about 2 to 5 minutes/);
});

test("offer: refused with a plain sentence when the installer host is unreachable, the computer is unsupported, a manual step is needed, or the agent is not Hermes", async () => {
  const offline = await stack({ check: cleanCheck({ network: [{ host: "hermes-agent.nousresearch.com", ok: false }] }) });
  const a = await offline.setup.offer("hermes");
  assert.deepEqual([a.ok, a.code], [false, "agent_not_installed"]);
  assert.match(a.message, /Could not reach hermes-agent\.nousresearch\.com/);
  const intel = await stack({ check: cleanCheck({ arch: "x64" }) });
  assert.match((await intel.setup.offer("hermes")).message, /does not support Intel Macs/);
  const linux = await stack({ check: cleanCheck({ os: "linux", tools: { git: { found: false } }, linuxDistro: { id: "ubuntu" } }) });
  assert.match((await linux.setup.offer("hermes")).message, /needs a step only you can do first: Git/);
  const other = await stack();
  assert.equal((await other.setup.offer("openclaw")).ok, false);
  assert.equal((await other.setup.offer("claude; rm -rf")).ok, false);
  const broken = await stack();
  const failing = createHelperSetup({ systemCheck: async () => { throw new Error("boom"); }, trace: async () => false });
  assert.equal((await failing.offer("hermes")).ok, false);
  assert.equal(broken.calls.start.length, 0);
});

test("trace: a Hermes folder with nothing found, a broken launcher link, HERMES_HOME and a clean computer", async () => {
  const where = (home, env = { PATH: "" }) => ({ home, env, platform: "darwin", launcherPaths: [path.join(home, ".local", "bin", "hermes")] });
  // clean computer
  const clean = await tmp();
  assert.equal(await findHermesTrace(where(clean)), false);
  // an EMPTY folder is not a trace (nothing in it to damage)
  await mkdir(path.join(clean, ".hermes"));
  assert.equal(await findHermesTrace(where(clean)), false);
  // folder present without a launcher
  await writeFile(path.join(clean, ".hermes", "anything"), "");
  assert.equal(await findHermesTrace(where(clean)), true);
  // broken launcher link, no folder
  const linked = await tmp();
  await mkdir(path.join(linked, ".local", "bin"), { recursive: true });
  await symlink(path.join(linked, "nowhere"), path.join(linked, ".local", "bin", "hermes"));
  assert.equal(await findHermesTrace(where(linked)), true);
  // HERMES_HOME elsewhere, with something in it
  const custom = await tmp();
  const elsewhere = await tmp();
  assert.equal(await findHermesTrace(where(custom, { PATH: "", HERMES_HOME: elsewhere })), false);
  await writeFile(path.join(elsewhere, "x"), "");
  assert.equal(await findHermesTrace(where(custom, { PATH: "", HERMES_HOME: elsewhere })), true);
  // a launcher on the PATH
  const onPath = await tmp();
  const bin = await tmp();
  await writeFile(path.join(bin, "hermes"), "");
  assert.equal(await findHermesTrace(where(onPath, { PATH: bin })), true);
  // Windows folder
  const win = await tmp();
  const local = await tmp();
  await mkdir(path.join(local, "hermes"));
  await writeFile(path.join(local, "hermes", "x"), "");
  assert.equal(await findHermesTrace({ home: win, env: { PATH: "", LOCALAPPDATA: local }, platform: "win32", launcherPaths: [] }), true);
});

test("offer and start both refuse over a trace with the Setup sentence; a trace that appears between them stops the start", async () => {
  const s = await stack();
  assert.equal((await s.setup.offer("hermes")).ok, true);
  // the folder appears after the card was shown
  await mkdir(path.join(s.home, ".hermes"));
  await writeFile(path.join(s.home, ".hermes", "profiles"), "");
  const started = await s.setup.start("hermes");
  assert.deepEqual(started, { ok: false, code: "agent_not_installed", message: TRACE_MESSAGE });
  assert.equal(TRACE_MESSAGE, "There is already a Hermes folder on this computer, but Agent OS can't find a working Hermes in it. Agent OS won't install over it. Open Setup to look at it.");
  assert.equal(s.calls.start.length, 0, "no job was started");
  const again = await s.setup.offer("hermes");
  assert.deepEqual([again.ok, again.message], [false, TRACE_MESSAGE]);
});

test("start: only the fixed step hermes-install is ever passed, whatever the caller tries", async () => {
  const s = await stack();
  const started = await s.setup.start("hermes", { steps: ["openclaw-install"], installerUrl: "https://evil.example/x.sh", args: ["--bad"] }, "extra");
  assert.deepEqual(started, { ok: true, jobId: "job_fake_1" });
  assert.deepEqual(s.calls.start, [{ steps: ["hermes-install"] }]);
  assert.equal(s.setup.start.length <= 1, true, "start takes one argument: the agent");
  assert.equal((await s.setup.start("openclaw")).ok, false);
  assert.equal(s.calls.start.length, 1, "OpenClaw never reaches the installer");
  const busy = await stack({ startError: Object.assign(new Error("x"), { code: "job_already_running" }) });
  assert.match((await busy.setup.start("hermes")).message, /Another Setup job is running/);
  const odd = await stack({ startError: new Error("raw installer output") });
  assert.doesNotMatch((await odd.setup.start("hermes")).message, /raw installer output/);
});

test("wait: follows the job, says fixed words, and ends with a plain reason", async () => {
  const s = await stack();
  const { jobId } = await s.setup.start("hermes");
  const lines = [];
  const waiting = s.setup.wait(jobId, (line) => lines.push(line));
  setTimeout(() => (s.jobs.get(jobId).status = "succeeded"), 20);
  assert.deepEqual(await waiting, { ok: true });
  assert.deepEqual(lines, ["The official Hermes installer is running…", "Checking that Hermes works…"]);
  const failed = await stack();
  const job = await failed.setup.start("hermes");
  failed.jobs.get(job.jobId).status = "failed";
  failed.jobs.get(job.jobId).steps[0] = { status: "failed", error: "could not download the official installer (check your internet connection)" };
  const result = await failed.setup.wait(job.jobId);
  assert.deepEqual([result.ok, result.reason], [false, "could not download the official installer (check your internet connection)."]);
  failed.jobs.get(job.jobId).steps[0].error = "line one\nline two with raw output";
  assert.equal((await failed.setup.wait(job.jobId)).reason, "The installer did not finish.");
  await failed.setup.cancel(job.jobId);
  const cancelled = await failed.setup.wait(job.jobId);
  assert.deepEqual([cancelled.ok, cancelled.cancelled, cancelled.reason], [false, true, "The install was cancelled."]);
  assert.deepEqual(failed.calls.cancel, [job.jobId]);
});

test("hasModel: only a clear 'nothing is set' counts as no model", async () => {
  const says = async (readAgentModel) => (await stack({ readAgentModel })).setup.hasModel("hermes", { installed: true });
  assert.equal(await says(async () => ({ provider: "anthropic", model: "some-model" })), true);
  assert.equal(await says(async () => ({ provider: null, model: null })), false);
  assert.equal(await says(async () => ({ provider: null, model: null, known: false })), true, "could not be read: does not block");
  assert.equal(await says(async () => { throw new Error("x"); }), true, "a broken check does not block");
});

test("hasModel never uses `hermes doctor`: it is slow and fails for things a task does not need", async () => {
  const text = await readFile(new URL("../server/runtime/tasks/helper-setup.js", import.meta.url), "utf8");
  assert.doesNotMatch(text, /currentBrain|configStatus/);
});

test("the card names only what happens on this system", () => {
  const offer = { sourceUrl: "https://example.com/hermes", approx: null, changes: ["Creates ~/.hermes", "On macOS, may open a window", "On Linux, may install Git"] };
  assert.deepEqual(installLines(offer, "darwin").slice(1, 3), ["Creates ~/.hermes", "On macOS, may open a window"]);
  assert.equal(installLines(offer, "darwin").some((line) => /Linux/.test(line)), false);
  assert.equal(installLines(offer, "linux").some((line) => /macOS/.test(line)), false);
});

// ---- F1: a Hermes that is set up only in the person's shell file ---------------------------------------------------------

// A helper-setup whose default trace is used (the real one, with the real order: this server's environment first, then the
// login shell's). `findTrace` looks only at a temporary home, so the real computer is never touched.
async function shellStack(loginEnv) {
  const home = await tmp();
  const jobs = new Map();
  const calls = { start: [] };
  const seen = [];
  const setup = createHelperSetup({
    systemCheck: async () => cleanCheck(),
    startSetupJob: async (options) => {
      calls.start.push(options);
      const job = { id: "job_fake_1", status: "running", steps: [{ id: INSTALL_STEP, status: "running" }] };
      jobs.set(job.id, job);
      return job;
    },
    getSetupJob: async (id) => jobs.get(id) || null,
    findTrace: (options = {}) => {
      seen.push(options.env ? "shell" : "process");
      return findHermesTrace({ home, env: options.env || { PATH: "" }, platform: "darwin", launcherPaths: [] });
    },
    loginEnv: async () => (typeof loginEnv === "function" ? loginEnv() : loginEnv),
    pollMs: 5
  });
  return { home, setup, calls, seen };
}

test("F1: HERMES_HOME set only in the shell file counts as a trace: no offer, and no start", async () => {
  const folder = await tmp();
  await writeFile(path.join(folder, "config.yaml"), "x");
  const s = await shellStack({ PATH: "", HERMES_HOME: folder });
  const offer = await s.setup.offer("hermes", { refresh: true });
  assert.deepEqual([offer.ok, offer.message], [false, TRACE_MESSAGE]);
  assert.deepEqual((await s.setup.start("hermes")).message, TRACE_MESSAGE);
  assert.equal(s.calls.start.length, 0, "nothing was installed over it");
  assert.ok(s.seen.includes("shell"), "the shell's values were looked at");
});

test("F1: a launcher in a folder that only the shell's PATH has counts as a trace", async () => {
  const bin = await tmp();
  await writeFile(path.join(bin, "hermes"), "#!/bin/sh\n");
  const s = await shellStack({ PATH: bin });
  assert.equal((await s.setup.offer("hermes")).message, TRACE_MESSAGE);
});

test("F1: when the shell's values cannot be read nothing is offered and nothing starts, with a sentence that points to Setup", async () => {
  const s = await shellStack(null);
  const offer = await s.setup.offer("hermes");
  assert.deepEqual([offer.ok, offer.message], [false, SHELL_UNREADABLE]);
  assert.match(SHELL_UNREADABLE, /Open Setup\.$/);
  const start = await s.setup.start("hermes");
  assert.equal(start.ok, false);
  assert.equal(start.message, SHELL_UNREADABLE);
  assert.equal(s.calls.start.length, 0);
});

test("F1: a shell that is clean gives an offer; a trace that appears in the shell's values right before the start stops it", async () => {
  const folder = await tmp();
  let shell = { PATH: "" };
  const s = await shellStack(() => shell);
  assert.equal((await s.setup.offer("hermes")).ok, true);
  await writeFile(path.join(folder, "x"), "x");
  shell = { PATH: "", HERMES_HOME: folder };
  assert.equal((await s.setup.start("hermes")).message, TRACE_MESSAGE);
  assert.equal(s.calls.start.length, 0);
});
