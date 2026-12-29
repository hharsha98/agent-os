// Handed tasks on disk: one small JSON file per task in <Agent OS folder>/tasks, so a question or an answer survives a
// restart. The folder is private (0700) and so is each file (0600, written atomically like every other record).
// The file name is the task id, so the id is checked against a strict pattern BEFORE any path is built.
import { promises as fs } from "node:fs";
import path from "node:path";
import { usesScreen } from "./lock.js";
import { ensurePrivateDir, readJson, runtimePaths, writeJson } from "../store.js";

export const TASK_ID_PATTERN = /^task_[a-z0-9_]{10,60}$/;
export const KEEP_FINISHED = 200;
const OPEN_STATES = new Set(["waiting_for_yes", "installing", "working"]);

export function isOpenState(state) {
  return OPEN_STATES.has(state);
}

// An app task that is over here, but Hermes never confirmed that it stopped, and the person has not said so either: it might
// still be clicking, so it keeps the lock (lock.js).
export function holdsLock(task) {
  return usesScreen(task.access) && !isOpenState(task.state) && task.unconfirmed === true && task.endAccepted !== true;
}

export function createTaskStore({ dir } = {}) {
  // Read on every call, so a test (or a changed Agent OS folder) is always followed.
  const folder = () => dir || path.join(runtimePaths().root, "tasks");
  const fileFor = (id) => path.join(folder(), `${id}.json`);

  async function save(task) {
    if (!task || !TASK_ID_PATTERN.test(task.id)) throw new Error("Not a task id.");
    await ensurePrivateDir(folder());
    await writeJson(fileFor(task.id), task);
    if (!isOpenState(task.state)) await prune();
    return task;
  }

  async function get(id) {
    if (typeof id !== "string" || !TASK_ID_PATTERN.test(id)) return null;
    const task = await readJson(fileFor(id), null);
    return task && task.id === id ? task : null;
  }

  async function list() {
    let names;
    try {
      names = await fs.readdir(folder());
    } catch {
      return [];
    }
    const tasks = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const task = await get(name.slice(0, -5));
      if (task) tasks.push(task);
    }
    return tasks;
  }

  // Keeps the newest 200 finished tasks. Open ones (waiting, installing, working) are never removed.
  async function prune() {
    const finished = (await list()).filter((task) => !isOpenState(task.state) && !holdsLock(task));
    if (finished.length <= KEEP_FINISHED) return;
    const when = (task) => Date.parse(task.endedAt || task.createdAt || "") || 0;
    finished.sort((a, b) => when(b) - when(a));
    for (const old of finished.slice(KEEP_FINISHED)) await fs.rm(fileFor(old.id), { force: true }).catch(() => {});
  }

  // Run once when Agent OS starts. A task that was working (or installing) lost its watcher; a waiting one lost its timer.
  // Only those three states change, so running this twice changes nothing the second time.
  async function recover(at = new Date().toISOString()) {
    const changed = [];
    for (const task of await list()) {
      if (task.state === "working") {
        Object.assign(task, {
          state: "interrupted",
          endedAt: task.endedAt || at,
          // A question about a risky step is never carried over a restart: nothing may answer it afterwards.
          stepQuestion: null,
          // The manager then asks Hermes to end it and corrects this when Hermes confirms.
          unconfirmed: true,
          note: "Agent OS was closed while the helper worked. Hermes has not confirmed that it stopped. It may still be working, so look at it yourself."
        });
      } else if (task.state === "installing") {
        Object.assign(task, {
          state: "interrupted",
          endedAt: task.endedAt || at,
          note: "Agent OS was closed while Hermes was being installed, so the task was not started. Part of Hermes may be on this computer: open Setup to see what is there."
        });
      } else if (task.state === "waiting_for_yes") {
        Object.assign(task, { state: "expired", endedAt: task.endedAt || at, note: "Agent OS was closed before anyone answered." });
      } else {
        continue;
      }
      await save(task);
      changed.push(task);
    }
    return changed;
  }

  return { save, get, list, prune, recover, folder };
}
