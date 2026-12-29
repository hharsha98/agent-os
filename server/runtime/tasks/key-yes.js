// The switch "Start tasks from apps with my key without asking" (Safety page) and the rule behind it, "Yes for my key".
// Saved in <config>/key-yes.json, like step-questions.json.
//
// Why it exists: an app such as LoopBay, connected with the key (Safety > "Another app with a key"), asks the person twice: its own
// "Allow", then the Yes on Agent OS's page. With this rule ON, the second question is skipped for tasks that come with that key.
//
// Default: OFF. Only an exact `on: true` is on. A missing, broken or odd file means off.
//
// What it never does (the task manager checks all of it, tasks/manager.js):
//   - It never counts for the local key (the plug-in, Codex, Cursor): only for the key the person made on the Safety page.
//   - It never starts a task that is blocked, that needs an install, that raises the safety level (the first one), or that carries a
//     new question of its own (a task that follows another one). Then the normal question shows.
// It switches itself OFF when a new key is made, when the key is removed, and after an unclean stop (see mcp-access.js).
//
// The file is held steady while a full task works (tasks/permission-files.js), and the route that changes it is refused while a
// full task holds the lock (tasks/full-lock-guard.js), so a helper cannot flip it.
import { readJson, runtimePaths, writeJson } from "../store.js";

export const KEY_YES_FILE = "key-yes.json";

const filePath = () => `${runtimePaths().config}/${KEY_YES_FILE}`;

// false = off (the public default). Only an exact `true` is on.
export async function getKeyYes() {
  const raw = await readJson(filePath(), null).catch(() => null);
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && raw.on === true);
}

export async function setKeyYes(on) {
  if (typeof on !== "boolean") {
    const error = new Error("on must be true or false");
    error.status = 400;
    throw error;
  }
  await writeJson(filePath(), { on, updatedAt: new Date().toISOString() });
  return { on };
}

// Used when the key changes and after an unclean stop. It only ever closes: it writes nothing when the rule is already off.
// Never throws: the caller is busy with something that matters more (making or removing the key).
export async function switchKeyYesOff() {
  try {
    if (await getKeyYes()) await setKeyYes(false);
  } catch {
    // If it can't be written, the next read still sees the file as it is; the key itself has changed, which is what counts.
  }
}
