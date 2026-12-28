// A test must never write into the owner's REAL Agent OS folder (<home of this account>/.hermes-agent-os).
//
// `node --test` sets NODE_TEST_CONTEXT in every test process (and in the programs a test starts). When it is set, the two
// places that write permission-relevant files (store.js writeJson, permission-files.js putBack) ask this check first, and a
// path inside the real folder is refused. It looks at the account's real home (os.userInfo), not at $HOME, because a test
// changes HOME on purpose, and then the default folder would otherwise look "safe".
//
// Outside tests nothing is checked. This is a guard for people who write tests, not a lock against a program.
//
// This module imports only node:os and node:path, so store.js and permission-files.js can both use it without a loop.
// AGENT_OS_PROTECTED_FOLDER_FOR_TESTS lets the guard's own test aim at a pretend "real folder" in a temp folder.
import os from "node:os";
import path from "node:path";

export const REAL_FOLDER_REFUSAL = "A test tried to write into the real Agent OS folder.";

function protectedFolder() {
  const named = process.env.AGENT_OS_PROTECTED_FOLDER_FOR_TESTS;
  if (named) return path.resolve(named);
  try {
    return path.join(os.userInfo().homedir, ".hermes-agent-os");
  } catch {
    return null; // no home to speak of: nothing to protect
  }
}

export function refuseRealFolderInTests(filePath) {
  if (!process.env.NODE_TEST_CONTEXT) return;
  const real = protectedFolder();
  if (!real) return;
  const target = path.resolve(String(filePath));
  if (target === real || target.startsWith(real + path.sep)) throw new Error(REAL_FOLDER_REFUSAL);
}
