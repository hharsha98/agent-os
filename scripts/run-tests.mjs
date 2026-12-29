// `npm test`: runs every test/*.test.js file with `node --test` under the
// no-real-agents watcher (spec SP3; planning decisions Q1, Q1a). Arguments
// are passed on: flags (anything starting with "-") go before the files,
// and file paths replace the default list. For example:
//   npm test -- test/portable.test.js
//   npm test -- --test-name-pattern="shutdown" test/portable.test.js
// The run fails (exit 1) when a real agent CLI started during it, even if
// every test passed. Windows has no `ps`, so there the tests run unwatched.
// The tests never read the owner's shell setup: SHELL is the stand-in login
// shell, and ZDOTDIR, ENV and BASH_ENV are removed (planning decision Q1c).
// HERMES_AGENT_OS_EXECUTABLE_PATHS is removed too, so detection never finds
// the owner's real agents ahead of a test's fake folder.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FAKE_LOGIN_SHELL } from "../test/helpers/fake-agents.js";
import { checksPhrase, startWatcher, violationLine } from "../test/helpers/no-real-agents.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extra = process.argv.slice(2);
const flags = extra.filter((arg) => arg.startsWith("-"));
const named = extra.filter((arg) => !arg.startsWith("-")).map((file) => path.resolve(file));
const files = named.length
  ? named
  : readdirSync(path.join(root, "test"))
      .filter((name) => name.endsWith(".test.js"))
      .sort()
      .map((name) => path.join(root, "test", name));

function shownPath(file) {
  if (!file) return "an unknown test file";
  const relative = path.relative(root, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative;
}

let watcher = null;
if (process.platform === "win32") {
  console.log("no-real-agents watcher: not available on Windows");
} else {
  try {
    watcher = await startWatcher({ rootPid: process.pid, onViolation: (violation) => console.error(violationLine(violation, shownPath(violation.testFile))) });
  } catch (error) {
    console.error(`${error.message}. The tests did not run.`);
    process.exit(1);
  }
}

// From Task S8 on, every server a test starts in local mode reads its login
// shell ($SHELL -i -l -c). The owner's real shell would run their startup
// files, and a real login sh (macOS path_helper) puts /usr/local/bin and
// /opt/homebrew/bin ahead of a test's fake folder. Tests that start
// server/index.js also set SHELL: FAKE_LOGIN_SHELL themselves, so a single
// file run with node --test is safe too. The variables that point shells at
// startup files go, and so does detection's extra folders
// (HERMES_AGENT_OS_EXECUTABLE_PATHS), which are searched before PATH: set to
// the owner's real agent folders, they would put a real agent ahead of a
// test's fake folder (server/runtime/safety.js executableSearchDirs).
// AGENT_OS_STDIN_SHUTDOWN goes too: with it set to 1 in a developer's shell,
// every test server started with stdin "ignore" would read end-of-input at
// once and quit (the tests that want the stdin quit line set it themselves).
// So does AGENT_OS_PORT: the server reads it before PORT, so one exported in a
// developer's shell would move every test server that passes PORT.
// And AGENT_OS_LAUNCH_PATH (set by the desktop app): the login shell is given
// that PATH in place of the PATH a test passes (shell-env.js), so a fake
// session would see the real launch PATH, real agents included.
const testEnv = { ...process.env };
for (const key of [
  "ZDOTDIR",
  "ENV",
  "BASH_ENV",
  "HERMES_AGENT_OS_EXECUTABLE_PATHS",
  "AGENT_OS_STDIN_SHUTDOWN",
  "AGENT_OS_PORT",
  "AGENT_OS_LAUNCH_PATH"
]) {
  delete testEnv[key];
}
if (process.platform !== "win32") testEnv.SHELL = FAKE_LOGIN_SHELL;
// The version checks (SP5) reach the npm registry and run the agents' own CLIs, so no test may run them by
// accident. Two walls: they are switched off (updateChecksEnabled in server/runtime/updates/checks.js; the
// tests that cover them switch them on themselves, against fakes), and the registry they would ask is a
// dead loopback address (the only override checks.js honours).
testEnv.AGENT_OS_UPDATE_CHECKS = "0";
testEnv.AGENT_OS_TEST_NPM_REGISTRY = "http://127.0.0.1:9";
// Agent OS's own data folder is a throwaway one for the whole run. Most tests set their own; one that forgets would
// otherwise read and write the owner's real ~/.hermes-agent-os (it happened: a test switched the real start switch off).
const throwawayHome = mkdtempSync(path.join(os.tmpdir(), "agent-os-test-home-"));
// The older name, because it is the weaker one (store.js reads AGENT_OS_HOME first): a test that sets either name still wins.
testEnv.HERMES_AGENT_OS_HOME = throwawayHome;
delete testEnv.AGENT_OS_HOME;
process.on("exit", () => rmSync(throwawayHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

// Node 22 writes TAP when its output is not a terminal; Node 23 and later write
// their "spec" format everywhere. A log (CI, a file, a test that reads the
// output) keeps TAP on every Node, so it reads the same; a terminal keeps the
// spec format. A reporter given on the command line wins.
const reporter = process.stdout.isTTY || flags.some((flag) => flag.startsWith("--test-reporter")) ? [] : ["--test-reporter=tap"];
// Windows only: a native module that still holds a handle after a file's tests
// are done (node-pty's ConPTY did, seen in CI) would keep that file's process,
// and so the whole run, alive until the CI time limit. Each file then ends
// once its own tests have finished; their results are unchanged.
const forceExit = process.platform === "win32" ? ["--test-force-exit"] : [];

// The limit counts a whole file. On a busy computer the longest file (openclaw-plans-apply) added up to 156 seconds, so
// 180 could cut it off with nothing wrong. A real hang is still caught, only later.
const child = spawn(process.execPath, ["--test", "--test-timeout=300000", ...reporter, ...forceExit, ...flags, ...files], {
  cwd: root,
  env: testEnv,
  stdio: "inherit"
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.once("error", (error) => {
  console.error(`Could not start node --test: ${error.message}`);
  process.exit(1);
});
child.once("exit", async (code, signal) => {
  let exitCode = signal ? 1 : (code ?? 1);
  if (watcher) {
    const { checks, failedChecks, finalCheckOk, violations } = await watcher.stop();
    if (violations.length) {
      console.error(
        `no-real-agents watcher: ${violations.length} real agent process(es) started during the tests, so the run fails.`
      );
      exitCode = 1;
    }
    if (!finalCheckOk || checks === 0) {
      // ps failed for the last look (or every look): "no real agent started"
      // would be a claim nobody checked.
      console.error("no-real-agents watcher: could not check for real agents (ps failed), so this run is not proven clean.");
      exitCode = 1;
    } else if (!violations.length) {
      const failed = failedChecks ? `, ${failedChecks} could not run ps` : "";
      console.log(`no-real-agents watcher: no real agent started (${checksPhrase(checks)}${failed})`);
    }
  }
  // Not process.exit(): on a pipe (npm test | tail) it can cut off the line
  // just printed, and Task E1 and later tasks grep for it. Setting the exit
  // code and letting the process end lets the output flush first. The timer
  // is only a safety net for a handle that would keep the process alive; it
  // does not keep it alive itself.
  process.exitCode = exitCode;
  setTimeout(() => process.exit(process.exitCode), 2000).unref();
});
