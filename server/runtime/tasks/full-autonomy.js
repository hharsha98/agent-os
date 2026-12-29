// The switch "Full autonomy" (Safety page). Saved in <config>/full-autonomy.json, like key-yes.json.
//
// Why it exists: Agent OS is a way to START Hermes or OpenClaw, not a guard that stands over each step. Normally a full task is watched
// step by step (a list of allowed tools, refused apps and places, questions, "looked at a different window"). Those checks protect the
// person, but they also stopped good work by mistake. With this switch ON, a full task works as the person's own helper would: every tool,
// connection, skill and app that Hermes or OpenClaw has, nothing refused and nothing asked in between. Agent OS only starts it, shows it
// (activity, strip, frame), keeps Stop, and ends what is left running.
//
// Default for a NEW install: ON (the owner's decision: people need this tool for full autonomy; whoever does not want it turns it off in
// Safety). turnOnForNewInstall() below writes `on: true` once, at the first start, and only in a data folder Agent OS never used before.
// Someone who UPDATES an existing install is not switched silently: for them the file is missing, and a missing file is off.
// Only an exact `on: true` is on. A missing, broken or odd file means off.
//
// What it never does (the task manager and the helpers' runners check all of it):
//   - It never counts for a talk, web or computer task: only for a full one.
//   - A helper may not hand a task to Agent OS itself (give_task) from inside a task: that one call is refused where Hermes allows it.
// The fact is part of the card (one sentence), the record and the fingerprint, so the Yes is given for what it says.
//
// The file is held steady while a full task works (tasks/permission-files.js), and the route that changes it is refused while a full
// task holds the lock (tasks/full-lock-guard.js), so a helper cannot flip it. It is never switched off by itself: nothing here
// writes it except the person's own switch.
import { promises as fs } from "node:fs";
import { readJson, runtimePaths, writeJson } from "../store.js";

export const FULL_AUTONOMY_FILE = "full-autonomy.json";

const filePath = () => `${runtimePaths().config}/${FULL_AUTONOMY_FILE}`;

// false = off (the public default). Only an exact `true` is on.
export async function getFullAutonomy() {
  const raw = await readJson(filePath(), null).catch(() => null);
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && raw.on === true);
}

export async function setFullAutonomy(on) {
  if (typeof on !== "boolean") {
    const error = new Error("on must be true or false");
    error.status = 400;
    throw error;
  }
  await writeJson(filePath(), { on, updatedAt: new Date().toISOString() });
  return { on };
}

async function hasEntries(dir, onlyJson = false) {
  try {
    const names = await fs.readdir(dir);
    return onlyJson ? names.some((name) => name.endsWith(".json")) : names.length > 0;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error; // unreadable: not known to be new
  }
}

// Called once at server start, BEFORE anything else writes to the data folder's config (server/index.js, before the clean-stop marker).
// A data folder is brand new when it has no file at all in config/ (no setting, no marker, no key) and no task record in tasks/, and
// full-autonomy.json does not exist. Only then the switch is written as ON, by "new-install". In every other case nothing is written:
// an updated install keeps its off, a person who turned it off stays off, a file that is already there (on, off or broken) is not touched.
// A plug-in's first start counts as new: the program the plug-in runs only reads config/, and its lock and log files live in the data
// folder's root, not in config/. Never throws; a failed write only means off. -> true when it wrote the file.
export async function turnOnForNewInstall() {
  try {
    const { config, root } = runtimePaths();
    if (await hasEntries(config)) return false;
    if (await hasEntries(`${root}/tasks`, true)) return false;
    await writeJson(filePath(), { on: true, updatedAt: new Date().toISOString(), by: "new-install" });
    return true;
  } catch {
    return false;
  }
}
