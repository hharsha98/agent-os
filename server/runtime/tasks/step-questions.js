// The switch "Don't ask me during a full task" (Safety page). Saved in <config>/step-questions.json, like mcp-access.json.
//
// Default: the helper of a full task asks the person before a risky step (a dangerous command, System Settings, a terminal
// or an AI app). With `askSteps: false`, and ONLY then, the one Yes to the task is enough for those steps. A missing, broken or
// odd file means "ask": the switch can only be off when the person turned it off and the file says exactly that.
//
// The file is held steady while a full task works (tasks/permission-files.js), and the route that changes it is refused
// while a full task holds the lock (tasks/full-lock-guard.js), so a helper cannot flip it.
import { readJson, runtimePaths, writeJson } from "../store.js";

export const STEP_QUESTIONS_FILE = "step-questions.json";

const filePath = () => `${runtimePaths().config}/${STEP_QUESTIONS_FILE}`;

// true = ask (the public default). Only an exact `false` is false.
export async function getAskSteps() {
  const raw = await readJson(filePath(), null).catch(() => null);
  return !(raw && typeof raw === "object" && !Array.isArray(raw) && raw.askSteps === false);
}

export async function setAskSteps(ask) {
  if (typeof ask !== "boolean") {
    const error = new Error("ask must be true or false");
    error.status = 400;
    throw error;
  }
  await writeJson(filePath(), { askSteps: ask, updatedAt: new Date().toISOString() });
  return { ask };
}
