// Point H: a test can never write into the real Agent OS folder (<home of this account>/.hermes-agent-os). node --test sets
// NODE_TEST_CONTEXT; store.js (writeJson) and permission-files.js (putBack) then refuse such a path. Every check here runs in a
// child process, and either calls the check function directly or points the guard at a pretend "real folder" in a temp
// folder: if the guard failed, only that temp folder would be touched, never the real one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(root, "server/runtime/tasks/real-folder-guard.js");
const STORE = path.join(root, "server/runtime/store.js");
const PERMISSIONS = path.join(root, "server/runtime/tasks/permission-files.js");
const MESSAGE = "A test tried to write into the real Agent OS folder.";

function child(code, env, scratch) {
  const clean = { ...process.env };
  for (const key of ["HOME", "NODE_TEST_CONTEXT", "AGENT_OS_HOME", "HERMES_AGENT_OS_HOME", "AGENT_OS_PROTECTED_FOLDER_FOR_TESTS"]) delete clean[key];
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...clean, TMPDIR: scratch, ...env }, encoding: "utf8", cwd: scratch });
  return { out: result.stdout.trim(), err: result.stderr.trim(), status: result.status };
}

const checkCode = `
import { refuseRealFolderInTests } from ${JSON.stringify(pathToFileURL(GUARD).href)};
import os from "node:os"; import path from "node:path";
const real = path.join(os.userInfo().homedir, ".hermes-agent-os");
const tries = { inside: path.join(real, "config", "x.json"), root: real, dots: path.join(real, "..", ".hermes-agent-os", "a"), other: path.join(os.tmpdir(), "x.json"), sibling: real + "-other/x" };
const said = {};
for (const [name, file] of Object.entries(tries)) { try { refuseRealFolderInTests(file); said[name] = "ok"; } catch (e) { said[name] = e.message; } }
console.log(JSON.stringify(said));
`;

for (const [label, env] of [["HOME unset", {}], ["HOME set to another folder", { HOME: "__SCRATCH__/other-home" }]]) {
  test(`H: the check refuses the real folder with ${label}, and only inside node --test`, () => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-os-guard-"));
    try {
      const withHome = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace("__SCRATCH__", scratch)]));
      const inTest = child(checkCode, { ...withHome, NODE_TEST_CONTEXT: "child-v8" }, scratch);
      assert.equal(inTest.status, 0, inTest.err);
      assert.deepEqual(JSON.parse(inTest.out), { inside: MESSAGE, root: MESSAGE, dots: MESSAGE, other: "ok", sibling: "ok" });
      const outside = child(checkCode, withHome, scratch);
      assert.deepEqual(JSON.parse(outside.out), { inside: "ok", root: "ok", dots: "ok", other: "ok", sibling: "ok" }, "only tests are guarded");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

test("H: writeJson and the permission files' put-back go through the guard, and write nothing into the protected folder", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-os-guard-"));
  try {
    const pretend = path.join(scratch, "pretend-real");
    const code = `
      import { writeJson } from ${JSON.stringify(pathToFileURL(STORE).href)};
      import { createPermissionFiles, dropChatPairings } from ${JSON.stringify(pathToFileURL(PERMISSIONS).href)};
      import path from "node:path";
      const pretend = ${JSON.stringify(pretend)};
      const said = {};
      try { await writeJson(path.join(pretend, "config", "a.json"), { a: 1 }); said.writeJson = "wrote"; } catch (e) { said.writeJson = e.message; }
      dropChatPairings(path.join(pretend, "config")); // never throws: the file must simply not be written
      const held = createPermissionFiles({ configDir: path.join(pretend, "config2") });
      held.remember(); held.release();
      console.log(JSON.stringify(said));
    `;
    const res = child(code, { NODE_TEST_CONTEXT: "child-v8", AGENT_OS_PROTECTED_FOLDER_FOR_TESTS: pretend }, scratch);
    assert.equal(res.status, 0, res.err);
    assert.equal(JSON.parse(res.out).writeJson, MESSAGE);
    assert.equal(existsSync(path.join(pretend, "config", "a.json")), false);
    assert.equal(existsSync(path.join(pretend, "config", "chat-answer.json")), false, "the drop of the chat pairings wrote nothing there either");
    // the same child WITHOUT the test marker is free to write (this is not a production lock)
    const free = child(code.replace('console.log(JSON.stringify(said));', "console.log(JSON.stringify(said));"), { AGENT_OS_PROTECTED_FOLDER_FOR_TESTS: pretend }, scratch);
    assert.equal(JSON.parse(free.out).writeJson, "wrote");
    assert.equal(readFileSync(path.join(pretend, "config", "a.json"), "utf8").includes('"a": 1'), true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("H: the wiring is in the source: both writers ask the guard before they touch the disk", () => {
  const store = readFileSync(STORE, "utf8");
  assert.match(store, /export async function writeJson\(filePath, data\) \{\s*(\/\/[^\n]*\n\s*)*refuseRealFolderInTests\(filePath\);/);
  const permissions = readFileSync(PERMISSIONS, "utf8");
  assert.match(permissions, /function putBack\(file, bytes\) \{\s*refuseRealFolderInTests\(file\);/);
});
