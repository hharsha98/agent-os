// In a file of its own on purpose: the server must never import hermes-task-runner.mjs. That file is a program that starts
// when it is the main file, and in the packed app everything is one file, so the server would run it and quit at once.
// The Hermes tool groups each kind of task is started with. The one place these names are written (hermes.js uses it too).
export const TOOL_GROUPS = {
  talk: ["todo"],
  web: ["web"],
  computer: ["computer_use"],
  full: ["web", "file", "terminal", "code_execution", "computer_use", "vision", "todo"]
};
