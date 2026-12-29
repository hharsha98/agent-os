// The switch "Show the work" (Safety page). Saved in <config>/show-work.json, like step-questions.json.
//
// Default: ON. While a handed task works, the app it uses comes to the front and a small strip at the top of the screen
// says what is happening, so the person can watch. With `show: false`, and ONLY then, the helper works quietly in the
// background as before. A missing, broken or odd file means "show".
import { readJson, runtimePaths, writeJson } from "../store.js";

export const SHOW_WORK_FILE = "show-work.json";

const filePath = () => `${runtimePaths().config}/${SHOW_WORK_FILE}`;

// true = show (the default). Only an exact `false` is false.
export async function getShowWork() {
  const raw = await readJson(filePath(), null).catch(() => null);
  return !(raw && typeof raw === "object" && !Array.isArray(raw) && raw.show === false);
}

export async function setShowWork(show) {
  if (typeof show !== "boolean") {
    const error = new Error("show must be true or false");
    error.status = 400;
    throw error;
  }
  await writeJson(filePath(), { show, updatedAt: new Date().toISOString() });
  return { show };
}
