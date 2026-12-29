// The files that decide who may say Yes or start something, held steady while a helper has FULL access to this Mac.
//
// Why: a full helper runs commands as the person's own account. The lock (full-lock-guard.js) stops it from calling Agent OS
// over HTTP, but it could still write into Agent OS's own config folder: put a key of its own in the chat pairings, turn the
// start switch on, change which program a connection starts. The change would only bite AFTER the task, with nobody watching.
//
// So, while a full task holds the lock:
//   1. At its start the bytes (or the absence) of each file below are remembered.
//   2. Readers get the remembered value, not the disk (store.js readJson asks heldBytes): memory wins.
//   3. The server's own writes during the task (No, switching something off, deleting the key) update what is remembered,
//      so they stay: they only close things.
//   4. Right BEFORE the lock opens, the disk is compared with what is remembered. A changed file is put back as remembered.
//      If the chat pairings file changed, all chat pairings are dropped as well.
//
// It is a brake against the plain cases, not a lock on the disk: a program could change a file again after the task ended.
// This module imports nothing of Agent OS, so store.js and the task manager can both use it without a loop.
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { refuseRealFolderInTests } from "./real-folder-guard.js";

// Every file in <Agent OS folder>/config that decides who may answer or what may start. Found by reading the code:
//   execution-gate.json     the safety level (runs allowed at all)                 server/runtime/execution-gate.js
//   mcp-access.json         the connection key's hash, "let apps start runs"      server/runtime/mcp-access.js
//   chat-answer.json        the chat keys (a chat key can say Yes to a task)        server/runtime/tasks/chat-answer.js
//   connections.local.json  which program each connection starts (and its keys)   server/runtime/connections.js
//   scheduler.jobs.json     jobs the scheduler starts by itself                    server/runtime/scheduler.js
//   step-questions.json     "Don't ask me during a full task" (off = it asks)         server/runtime/tasks/step-questions.js
//   key-yes.json            "Yes for my key" (on = a task with the key starts at once) server/runtime/tasks/key-yes.js
//   show-work.json          "Show the work on my screen" (what is shown, nothing more) server/runtime/tasks/show-work.js
//   full-autonomy.json      "Full autonomy" (on = a full task is not watched step by step)   server/runtime/tasks/full-autonomy.js
// Not in the list, on purpose: machine control and the window's sign-in live only in memory; mcp-connection.json holds a key
// whose hash the server keeps in memory, so a changed file just stops working.
export const PERMISSION_FILES = Object.freeze(["execution-gate.json", "mcp-access.json", "chat-answer.json", "connections.local.json", "scheduler.jobs.json", "step-questions.json", "key-yes.json", "show-work.json", "full-autonomy.json"]);
export const CHAT_FILE = "chat-answer.json";

// abs path -> Buffer (the remembered bytes) | null (it was not there). Shared by every instance, read by store.js.
const held = new Map();

// For store.js: undefined when the file is not held; null when it was absent; else the remembered bytes.
export function heldBytes(filePath) {
  const key = path.resolve(String(filePath));
  return held.has(key) ? held.get(key) : undefined;
}

// For store.js: the server itself wrote this file (a route that only closes things). That is the new remembered value.
export function noteOwnWrite(filePath, text) {
  const key = path.resolve(String(filePath));
  if (held.has(key)) held.set(key, Buffer.from(text));
}

// Who wants to know that all chat pairings were dropped (chat-answer.js clears the one that waits in memory).
const chatDropListeners = new Set();
export function onChatPairingsDropped(listener) {
  chatDropListeners.add(listener);
  return () => chatDropListeners.delete(listener);
}

// What is on disk: Buffer, null (not there), or UNREADABLE (a folder, a link, something we can't read: never "the same").
const UNREADABLE = Symbol("unreadable");
function readNow(file) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return error?.code === "ENOENT" ? null : UNREADABLE;
  }
  if (!stat.isFile()) return UNREADABLE;
  try {
    return readFileSync(file);
  } catch {
    return UNREADABLE;
  }
}

// Writes bytes the way store.js does (a temp file beside it, then a rename), private to this account.
function putBack(file, bytes) {
  refuseRealFolderInTests(file);
  let stat = null;
  try {
    stat = lstatSync(file);
  } catch {
    stat = null;
  }
  if (stat && !stat.isFile()) rmSync(file, { recursive: true, force: true });
  if (bytes === null) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.restore.tmp`);
  writeFileSync(temp, bytes, { mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// Drops every chat pairing: the allowed keys on disk and the one that waits in memory. Never throws.
export function dropChatPairings(configDir) {
  const file = path.join(configDir, CHAT_FILE);
  try {
    putBack(file, Buffer.from(`${JSON.stringify({ keys: [], updatedAt: new Date().toISOString() }, null, 2)}\n`));
    if (held.has(path.resolve(file))) held.set(path.resolve(file), readNow(file));
  } catch {
    // If it can't be written, the next start still sees the file as it is; the caller says nothing more about it.
  }
  for (const listener of [...chatDropListeners]) {
    try {
      listener();
    } catch {
      // a listener that fails never breaks the caller
    }
  }
}

export function createPermissionFiles({ configDir, files = PERMISSION_FILES } = {}) {
  const absOf = (name) => path.resolve(configDir, name);
  let remembering = false;

  // Starts remembering. Does nothing when it already does: a second full task must not adopt what was changed meanwhile.
  function remember() {
    if (remembering) return false;
    remembering = true;
    for (const name of files) {
      const bytes = readNow(absOf(name));
      // A file that can't be read is remembered as absent: a later copy of it counts as a change, and is removed.
      held.set(absOf(name), bytes === UNREADABLE ? null : bytes);
    }
    return true;
  }

  // Compares, puts back what changed, stops remembering. -> { ok, changed: [names] }. ok is false when something could not be
  // put back: the lock must then stay (and a later call tries again). Nothing is forgotten before it is all put back.
  function release() {
    if (!remembering) return { ok: true, changed: [] };
    const changed = [];
    let ok = true;
    for (const name of files) {
      const file = absOf(name);
      const wanted = held.get(file) ?? null;
      const now = readNow(file);
      const same = now !== UNREADABLE && (wanted === null ? now === null : now !== null && now.equals(wanted));
      if (same) continue;
      changed.push(name);
      try {
        putBack(file, wanted);
      } catch {
        ok = false;
      }
    }
    if (!ok) return { ok: false, changed };
    if (changed.includes(CHAT_FILE)) dropChatPairings(configDir);
    for (const name of files) held.delete(absOf(name));
    remembering = false;
    return { ok: true, changed };
  }

  return { remember, release, isHeld: () => remembering, configDir };
}
