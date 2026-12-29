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
import { execFile } from "node:child_process";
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

// An instance is its process number AND its start time: a process number can be given to another program after a crash, and a
// number alone would then look alive for ever (and block every later "clean"). `ps -o lstart=` with LC_ALL=C gives a start time
// that reads the same every time. -> the start time, or null when it can't be read.
const defaultStartOf = (pid) =>
  new Promise((resolve) => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, timeout: 5000 }, (error, stdout) => {
      const text = error ? "" : String(stdout).replace(/\s+/g, " ").trim();
      resolve(text || null);
    });
  });
// A marker written by the last version holds numbers only. Such a number counts as alive only when that process is an Agent OS
// server (its command line says so); anything else is dead.
const defaultIsServer = (pid) =>
  new Promise((resolve) => {
    execFile("ps", ["-o", "command=", "-p", String(pid)], { timeout: 5000 }, (error, stdout) => resolve(!error && /agent-os|server\/index|AGENT_OS/i.test(String(stdout))));
  });

// entry: a number (old marker) or { pid, start }.
async function entryAlive(entry, { isAlive, startOf, isServer }) {
  const pid = typeof entry === "number" ? entry : entry.pid;
  if (!isAlive(pid)) return false;
  const start = typeof entry === "number" ? null : entry.start;
  if (!start) return Boolean(await isServer(pid));
  return (await startOf(pid)) === start;
}
const pidOf = (entry) => (typeof entry === "number" ? entry : entry.pid);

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
      const entries = parsed.running.filter((entry) => (Number.isInteger(entry) && entry > 0) || (entry && Number.isInteger(entry.pid) && entry.pid > 0 && (entry.start === null || typeof entry.start === "string")));
      return entries.length === parsed.running.length && entries.length > 0 ? { kind: "running", running: entries } : { kind: "broken" };
    }
  } catch {
    // falls through
  }
  return { kind: "broken" };
}

// Called once, before the server listens (server/index.js), on macOS only. -> { dropped: boolean, why: string }
export async function checkStart({ platform = process.platform, pid = process.pid, isAlive = defaultAlive, startOf = defaultStartOf, isServer = defaultIsServer, drop = dropEverything, now = () => new Date().toISOString() } = {}) {
  owner = null;
  if (platform !== "darwin") return { dropped: false, why: "not a Mac" };
  const configDir = runtimePaths().config;
  const markerPath = markerPathOf();
  const usedBefore = await fileExists(path.join(configDir, "mcp-access.json"));
  const old = await readMarker(markerPath);
  let others = [];
  let crashed = false;
  if (old.kind === "running") {
    const listed = old.running.filter((other) => pidOf(other) !== pid);
    const alive = [];
    for (const other of listed) if (await entryAlive(other, { isAlive, startOf, isServer })) alive.push(other);
    crashed = alive.length !== listed.length; // a listed instance is dead (or its number was given to another program): it was killed
    others = alive;
  } else if (old.kind === "broken") {
    crashed = true;
  }
  // First of all: "running", so an old "clean" can never be counted again. A failed write counts as not clean.
  let wroteRunning = true;
  try {
    await writeJson(markerPath, { version: 2, state: "running", running: [...others, { pid, start: await startOf(pid) }], at: now() });
    owner = { markerPath, configDir };
  } catch {
    wroteRunning = false;
  }
  const notClean = crashed || !wroteRunning;
  // A marker that says "running" while mcp-access.json is gone is not "never used": the file may have been taken away on purpose,
  // so the pairings are dropped then too.
  if (!notClean || (!usedBefore && old.kind !== "running")) return { dropped: false, why: notClean ? "nothing to drop" : old.kind === "first" ? "first start" : "closed normally" };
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
export async function markCleanStop({ pid = process.pid, isHolding = isFullTaskHolding, isAlive = defaultAlive, startOf = defaultStartOf, isServer = defaultIsServer } = {}) {
  if (!owner) return false;
  if (isHolding()) return false;
  try {
    const old = await readMarker(owner.markerPath);
    // An entry that is dead (killed, or its number now belongs to another program) never blocks a later "clean": it is looked at
    // again here and dropped from the list. (Whether a killed instance crashed was already decided at the next start.)
    const listed = old.kind === "running" ? old.running.filter((other) => pidOf(other) !== pid) : [];
    const others = [];
    for (const other of listed) if (await entryAlive(other, { isAlive, startOf, isServer })) others.push(other);
    // Another instance is still alive: this one only takes itself off the list.
    const next = others.length ? { version: 2, state: "running", running: others, at: new Date().toISOString() } : { version: 2, state: "clean", running: [], at: new Date().toISOString() };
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
