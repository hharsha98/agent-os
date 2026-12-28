// "Did Agent OS close normally last time?" A small marker file, config/clean-stop.json, answers that.
//
// Why: while a full task works, Agent OS holds its permission files steady (permission-files.js). But a program with full access
// could change those files and then kill Agent OS with kill -9. After the restart nothing holds any more, so the changed files
// (a chat key it made up, the "let apps start" switch) would be believed. So after a start that did NOT follow a normal end,
// Agent OS drops every chat pairing and switches "let connected apps start runs" off, before it answers its first request.
//
// How:
//  - At every start the file is read and, as the very first step, changed to {state:"running"} (so an old "clean" can never count
//    twice). If that write fails, the start counts as not clean.
//  - Every normal way Agent OS ends (shutdown.js: SIGTERM, SIGINT, SIGHUP, the quit line on stdin, the plug-in host's own end, the
//    desktop app's quit) writes {state:"clean"} as the last thing it does, and NOT while a full task holds the lock.
//  - kill -9, a crash, a power cut or an update that kills the program leave "running": the next start drops.
//  - The first start with this version has no file at all. That is not a crash: nothing is dropped, the file is made "running".
//  - Only macOS (full tasks exist only there). Other systems: nothing here does anything.
//  - A second Agent OS on the same folder: the file lists every running instance (`running: [pid, ...]`). A start that finds
//    another instance ALIVE drops nothing (that instance is not a crash) and adds itself; the file turns "clean" only when
//    the last instance leaves normally. An instance that is listed but no longer alive was killed: that drops.
//
// This is a brake, not a lock: the same account could write "clean" itself and kill Agent OS (see SECURITY.md).
import { promises as fs } from "node:fs";
import path from "node:path";
import { dropAfterUncleanStop } from "../mcp-access.js";
import { fileExists, runtimePaths, writeJson } from "../store.js";
import { isFullTaskHolding } from "./lock.js";
import { dropChatPairings } from "./permission-files.js";

export const MARKER_FILE = "clean-stop.json";
export const NOT_CLEAN_SENTENCE = "Agent OS did not close normally last time, so it switched this off to be safe. Turn it on again if you want it.";

const defaultAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

// Who owns the marker in this process (false: this process wrote nothing and leaves nothing).
let owner = null; // { markerPath, configDir } | null

const markerPathOf = () => path.join(runtimePaths().config, MARKER_FILE);

// -> { kind: "first" } | { kind: "clean" } | { kind: "running", running: number[] } | { kind: "broken" }
async function readMarker(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { kind: "first" } : { kind: "broken" };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed?.state === "clean" && (!Array.isArray(parsed.running) || parsed.running.length === 0)) return { kind: "clean" };
    if (parsed?.state === "running" && Array.isArray(parsed.running)) {
      const pids = parsed.running.filter((pid) => Number.isInteger(pid) && pid > 0);
      return pids.length === parsed.running.length && pids.length > 0 ? { kind: "running", running: pids } : { kind: "broken" };
    }
  } catch {
    // falls through
  }
  return { kind: "broken" };
}

// Called once, before the server listens (server/index.js), on macOS only. -> { dropped: boolean, why: string }
export async function checkStart({ platform = process.platform, pid = process.pid, isAlive = defaultAlive, drop = dropEverything, now = () => new Date().toISOString() } = {}) {
  owner = null;
  if (platform !== "darwin") return { dropped: false, why: "not a Mac" };
  const configDir = runtimePaths().config;
  const markerPath = markerPathOf();
  const usedBefore = await fileExists(path.join(configDir, "mcp-access.json"));
  const old = await readMarker(markerPath);
  let others = [];
  let crashed = false;
  if (old.kind === "running") {
    const alive = old.running.filter((other) => other !== pid && isAlive(other));
    crashed = alive.length !== old.running.filter((other) => other !== pid).length; // a listed instance is dead: it was killed
    others = alive;
  } else if (old.kind === "broken") {
    crashed = true;
  }
  // First of all: "running", so an old "clean" can never be counted again. A failed write counts as not clean.
  let wroteRunning = true;
  try {
    await writeJson(markerPath, { version: 1, state: "running", running: [...others, pid], at: now() });
    owner = { markerPath, configDir };
  } catch {
    wroteRunning = false;
  }
  const notClean = crashed || !wroteRunning;
  if (!notClean || !usedBefore) return { dropped: false, why: notClean ? "nothing to drop" : old.kind === "first" ? "first start" : "closed normally" };
  await drop({ configDir, at: now() });
  return { dropped: true, why: crashed ? "not closed normally" : "marker not written" };
}

async function dropEverything({ configDir, at }) {
  try {
    dropChatPairings(configDir);
  } catch (error) {
    console.error(`Agent OS could not drop the chat pairings: ${error?.message || error}`);
  }
  try {
    await dropAfterUncleanStop(at);
  } catch (error) {
    console.error(`Agent OS could not switch off starting tasks: ${error?.message || error}`);
  }
}

// The last step of a normal end. Does nothing for a process that did not write "running" itself, and nothing while a full task
// holds the lock (then the files may still be a program's). -> true when "clean" was written (or this process was the last one
// to leave and it wrote it), false otherwise.
export async function markCleanStop({ pid = process.pid, isHolding = isFullTaskHolding } = {}) {
  if (!owner) return false;
  if (isHolding()) return false;
  try {
    const old = await readMarker(owner.markerPath);
    const others = old.kind === "running" ? old.running.filter((other) => other !== pid) : [];
    // Another instance (or one that was killed) is still listed: this one only takes itself off the list.
    const next = others.length ? { version: 1, state: "running", running: others, at: new Date().toISOString() } : { version: 1, state: "clean", running: [], at: new Date().toISOString() };
    await writeJson(owner.markerPath, next);
    owner = null;
    return others.length === 0;
  } catch {
    return false;
  }
}

export function resetCleanStopForTest() {
  owner = null;
}
