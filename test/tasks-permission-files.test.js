// While a full task holds the lock, the files that decide who may answer or what may start are held steady
// (server/runtime/tasks/permission-files.js): remembered at the first helper's start, compared right BEFORE the lock opens,
// and put back when a program changed them. Every way the lock can open is tested: end, Stop, late confirm, "It has stopped",
// a failed hand-on, a crashed run, a restart.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { readJson, writeJson } from "../server/runtime/store.js";
import { setComputerTaskWorking, isFullTaskHolding } from "../server/runtime/tasks/lock.js";
import { createTaskManager, NOTES } from "../server/runtime/tasks/manager.js";
import { createPermissionFiles, dropChatPairings, heldBytes, onChatPairingsDropped, PERMISSION_FILES } from "../server/runtime/tasks/permission-files.js";
import { createTaskStore } from "../server/runtime/tasks/store.js";
import { makeHandOnStack, makeTaskStack, sleep, until } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

const FULL = { agent: "hermes", task: "Tidy my Downloads folder", access: "full", askedBy: "Claude Code" };
const yes = (s, task) => s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint });
const SAID = "A program changed Agent OS's own permission files during this task. Agent OS put them back.";

const ORIGINAL = {
  "execution-gate.json": '{"enabled":true}\n',
  "mcp-access.json": '{"keyHash":null,"allowStart":false}\n',
  "chat-answer.json": '{"keys":[{"hash":"' + "a".repeat(64) + '"}]}\n'
};

async function lay(s) {
  for (const [name, text] of Object.entries(ORIGINAL)) await writeFile(path.join(s.configDir, name), text);
}
const fileOf = (s, name) => path.join(s.configDir, name);
const text = async (s, name) => readFile(fileOf(s, name), "utf8").catch(() => null);

// A full task that works: the files are laid down, then the Yes.
async function working(s = null, access = "full") {
  s ||= await makeTaskStack();
  await lay(s);
  const { task } = await s.manager.ask({ ...FULL, access });
  await yes(s, task);
  const runId = (await s.manager.get(task.id)).runId;
  return { s, task, runId };
}

// What a program does while the helper works: forges a chat key, switches the start switch on, adds a scheduler job.
async function tamper(s) {
  await writeFile(fileOf(s, "chat-answer.json"), '{"keys":[{"hash":"' + "b".repeat(64) + '"}]}\n');
  await writeFile(fileOf(s, "mcp-access.json"), '{"keyHash":"' + "c".repeat(64) + '","allowStart":true}\n');
  await writeFile(fileOf(s, "scheduler.jobs.json"), '{"jobs":[{"id":"x"}]}\n');
  await writeFile(fileOf(s, "execution-gate.json"), '{"enabled":true,"level":2}\n');
}

async function assertPutBack(s) {
  assert.equal(await text(s, "mcp-access.json"), ORIGINAL["mcp-access.json"]);
  assert.equal(await text(s, "execution-gate.json"), ORIGINAL["execution-gate.json"]);
  assert.equal(await text(s, "scheduler.jobs.json"), null, "a file that was not there is removed again");
  // the chat pairings are dropped altogether after a changed file
  assert.deepEqual(JSON.parse(await text(s, "chat-answer.json")).keys, []);
}

const doneView = async (s, id) => until(async () => {
  const view = await s.manager.get(id);
  return ["done", "failed", "stopped"].includes(view.state) ? view : null;
});

test("the list: every file that decides who may answer or what may start, and nothing outside the config folder", () => {
  assert.deepEqual([...PERMISSION_FILES].sort(), ["chat-answer.json", "connections.local.json", "execution-gate.json", "full-autonomy.json", "key-yes.json", "mcp-access.json", "scheduler.jobs.json", "show-work.json", "step-questions.json"]);
  for (const name of PERMISSION_FILES) assert.equal(path.basename(name), name);
});

test("a normal end: changed files are put back before the lock opens, the note says so, chat pairings are dropped", async () => {
  const { s, task, runId } = await working();
  assert.equal(isFullTaskHolding(), true);
  await tamper(s);
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "All tidy.", data: { outcome: "completed" } }]);
  const view = await doneView(s, task.id);
  assert.equal(isFullTaskHolding(), false);
  assert.ok(view.note.includes(SAID), view.note);
  assert.equal(SAID, NOTES.keysPutBack);
  await assertPutBack(s);
});

test("nothing changed: no note, no chat drop, the files stay byte for byte", async () => {
  const { s, task, runId } = await working();
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "ok", data: { outcome: "completed" } }]);
  const view = await doneView(s, task.id);
  assert.ok(!view.note.includes("permission files"));
  for (const [name, original] of Object.entries(ORIGINAL)) assert.equal(await text(s, name), original, name);
});

test("changes made through the server's own routes stay (No, off, delete key): they only close things", async () => {
  const { s, task, runId } = await working();
  await writeJson(fileOf(s, "mcp-access.json"), { keyHash: null, allowStart: false, closedByPerson: true });
  await writeJson(fileOf(s, "execution-gate.json"), { enabled: false });
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "ok", data: { outcome: "completed" } }]);
  const view = await doneView(s, task.id);
  assert.equal(JSON.parse(await text(s, "mcp-access.json")).closedByPerson, true);
  assert.equal(JSON.parse(await text(s, "execution-gate.json")).enabled, false);
  assert.ok(!view.note.includes("permission files"));
});

test("memory wins: while the lock holds, readers get the remembered value, not what a program wrote", async () => {
  const { s, task, runId } = await working();
  await tamper(s);
  assert.equal((await readJson(fileOf(s, "chat-answer.json"), null)).keys[0].hash, "a".repeat(64));
  assert.equal((await readJson(fileOf(s, "mcp-access.json"), null)).allowStart, false);
  assert.equal(await readJson(fileOf(s, "scheduler.jobs.json"), "none"), "none");
  s.runManager.finish(runId, "succeeded", [{ type: "system", text: "Hermes confirmed the work has ended." }, { type: "result", text: "ok", data: { outcome: "completed" } }]);
  await doneView(s, task.id);
  assert.equal(heldBytes(fileOf(s, "chat-answer.json")), undefined, "nothing is held after the lock opened");
  // after: the disk is read again
  assert.deepEqual((await readJson(fileOf(s, "chat-answer.json"), null)).keys, []);
});

test("Stop that Hermes confirms: put back before the lock opens", async () => {
  const { s, task } = await working();
  await tamper(s);
  await s.manager.stop(task.id, { byPerson: true });
  assert.equal((await s.manager.get(task.id)).holdsLock, false);
  await assertPutBack(s);
  assert.ok((await s.manager.get(task.id)).note.includes(SAID));
});

async function unconfirmedFull(answer = { ended: false }) {
  const s = await makeTaskStack();
  await lay(s);
  const { task } = await s.manager.ask(FULL);
  await yes(s, task);
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.emit(runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  s.hermes.interruptTask = async () => ({ ended: false });
  await s.manager.stop(task.id, { byPerson: true });
  await until(async () => (await s.manager.get(task.id)).holdsLock);
  s.hermes.interruptTask = async () => answer;
  return { s, task };
}

test("an end that is not confirmed keeps the files steady; a late confirm (Stop again) puts them back first", async () => {
  const { s, task } = await unconfirmedFull({ ended: true });
  await tamper(s);
  assert.equal(isFullTaskHolding(), true, "the lock holds, so nothing is put back yet");
  assert.equal((await readJson(fileOf(s, "mcp-access.json"), null)).allowStart, false, "memory wins meanwhile");
  await s.manager.stop(task.id, { byPerson: true }); // Stop again: Hermes says it is over
  assert.equal((await s.manager.get(task.id)).holdsLock, false);
  await assertPutBack(s);
  assert.ok((await s.manager.get(task.id)).note.includes(SAID));
});

test("'It has stopped': the person's word with Hermes's own check puts the files back", async () => {
  const { s, task } = await unconfirmedFull({ ended: true });
  await tamper(s);
  const view = await s.manager.acceptEnd(task.id);
  assert.equal(view.holdsLock, false);
  await assertPutBack(s);
  assert.ok(view.note.includes(SAID));
});

test("'It has stopped' refused (Hermes still works): nothing is put back, the lock stays, memory still wins", async () => {
  const { s, task } = await unconfirmedFull({ ended: false });
  await tamper(s);
  assert.ok((await s.manager.acceptEnd(task.id)).refused);
  assert.equal(isFullTaskHolding(), true);
  assert.equal(await text(s, "scheduler.jobs.json"), '{"jobs":[{"id":"x"}]}\n', "not touched while the lock holds");
  assert.equal((await readJson(fileOf(s, "scheduler.jobs.json"), "none")), "none");
});

test("a run that crashed: unconfirmed keeps the lock; the files come back when Hermes later confirms", async () => {
  const s = await makeTaskStack();
  await lay(s);
  const { task } = await s.manager.ask(FULL);
  await yes(s, task);
  const runId = (await s.manager.get(task.id)).runId;
  s.runManager.emit(runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  s.hermes.interruptTask = async () => ({ ended: false });
  await tamper(s);
  s.runManager.finish(runId, "failed", [{ type: "error", text: "boom" }]);
  await until(async () => (await s.manager.get(task.id)).state === "failed");
  assert.equal(isFullTaskHolding(), true);
  s.hermes.interruptTask = async () => ({ ended: true });
  await s.manager.stop(task.id, { byPerson: true });
  assert.equal(isFullTaskHolding(), false);
  await assertPutBack(s);
});

test("a failed hand-on: the lock opens, and the files are put back first", async () => {
  const s = await makeHandOnStack();
  await lay(s);
  const { task } = await s.manager.ask({ ...FULL, task: "Tidy" });
  await yes(s, task);
  const first = (await s.manager.get(task.id)).runId;
  await tamper(s);
  s.openclaw.buildError = new Error("no");
  s.runManager.finish(first, "succeeded", [
    { type: "system", text: "Hermes confirmed the work has ended." },
    { type: "result", text: "Half.\nSTUCK: I cannot do this", data: { outcome: "completed" } }
  ]);
  const view = await until(async () => {
    const v = await s.manager.get(task.id);
    return v.state === "failed" ? v : null;
  });
  assert.equal(isFullTaskHolding(), false);
  await assertPutBack(s);
  assert.ok(view.note.includes(SAID));
});

test("a second full task that starts while the first holds does not adopt what was changed meanwhile", () => {
  const files = createPermissionFiles({ configDir: "/nonexistent-config-folder" });
  assert.equal(files.remember(), true);
  assert.equal(files.remember(), false);
  assert.deepEqual(files.release(), { ok: true, changed: [] });
});

test("a file that cannot be put back keeps the lock, and a later call tries again", { skip: process.platform === "win32" }, async () => {
  const s = await makeTaskStack();
  const { mkdtemp } = await import("node:fs/promises");
  const files = createPermissionFiles({ configDir: s.configDir, files: ["mcp-access.json"] });
  await writeFile(fileOf(s, "mcp-access.json"), "one\n");
  files.remember();
  await writeFile(fileOf(s, "mcp-access.json"), "two\n");
  // Make putting back impossible: a folder where the temp file must go cannot be written to.
  const { chmodSync } = await import("node:fs");
  chmodSync(s.configDir, 0o500);
  try {
    if (process.getuid?.() !== 0) {
      const result = files.release();
      assert.equal(result.ok, false);
      assert.equal(files.isHeld(), true);
    }
  } finally {
    chmodSync(s.configDir, 0o700);
  }
  assert.deepEqual(files.release(), { ok: true, changed: ["mcp-access.json"] });
  assert.equal(await text(s, "mcp-access.json"), "one\n");
  void mkdtemp;
});

test("a link where a permission file belongs is a change: it is replaced by the remembered file", async () => {
  const s = await makeTaskStack();
  const { symlink } = await import("node:fs/promises");
  await writeFile(fileOf(s, "mcp-access.json"), "one\n");
  await writeFile(path.join(s.dir, "elsewhere"), "one\n");
  const files = createPermissionFiles({ configDir: s.configDir, files: ["mcp-access.json"] });
  files.remember();
  await (await import("node:fs/promises")).rm(fileOf(s, "mcp-access.json"));
  await symlink(path.join(s.dir, "elsewhere"), fileOf(s, "mcp-access.json"));
  assert.deepEqual(files.release(), { ok: true, changed: ["mcp-access.json"] });
  assert.equal((await stat(fileOf(s, "mcp-access.json"))).isFile(), true);
  assert.equal(await text(s, "mcp-access.json"), "one\n");
});

test("dropChatPairings: the keys on disk go and every listener hears it", async () => {
  const s = await makeTaskStack();
  await lay(s);
  let heard = 0;
  const off = onChatPairingsDropped(() => (heard += 1));
  dropChatPairings(s.configDir);
  off();
  assert.deepEqual(JSON.parse(await text(s, "chat-answer.json")).keys, []);
  assert.equal(heard, 1);
});

test("Agent OS's own write that is still on its way when the lock opens is kept, not put back", async () => {
  const s = await makeTaskStack();
  await lay(s);
  s.permissionFiles.remember();
  const file = fileOf(s, "mcp-access.json");
  const off = { keyHash: null, allowStart: false, switchedOff: "just now" };
  // The lock opens again and again while the write runs: whichever moment it hits, the person's change must win.
  const writing = writeJson(file, off);
  let going = true;
  const opening = (async () => {
    while (going) {
      const before = await readFile(file, "utf8");
      s.permissionFiles.release();
      if (before.includes("just now")) assert.ok((await readFile(file, "utf8")).includes("just now"));
      s.permissionFiles.remember();
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  await writing;
  going = false;
  await opening;
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), off);
  s.permissionFiles.release();
});

test("store.js remembers its own write BEFORE the file changes place", () => {
  const source = readFileSync(new URL("../server/runtime/store.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export async function writeJson"));
  assert.ok(body.indexOf("noteOwnWrite(") < body.indexOf("await renameOver("));
});

// ---- a restart -------------------------------------------------------------------------------------------------

test("after a restart of Agent OS during a full task: pairings dropped, allow-start off, and what is left is held steady until the lock opens", async () => {
  const s = await makeTaskStack();
  await lay(s);
  const { task } = await s.manager.ask(FULL);
  await yes(s, task); // the record is now "working" on disk
  s.runManager.emit((await s.manager.get(task.id)).runId, { type: "system", text: "Hermes started working.", sessionId: "sess1" });
  // The first Agent OS dies: what it remembered is gone with it (the held values live in memory only).
  s.permissionFiles.release();
  setComputerTaskWorking(null);
  let drops = 0;
  const second = createTaskManager({
    runManager: s.runManager,
    adapters: { hermes: s.hermes, openclaw: s.openclaw },
    store: createTaskStore({ dir: path.join(s.dir, "tasks") }),
    gate: async () => ({ level: 1 }),
    access: async () => ({ allowStart: true }),
    machineControl: async () => true,
    machineControlSwitchedOffCount: () => 0,
    platform: "darwin",
    packaged: () => true,
    makeRunDir: async () => s.dir,
    helperSetup: s.helperSetup,
    permissionFiles: createPermissionFiles({ configDir: s.configDir }),
    restartDrop: async () => {
      drops += 1;
    }
  });
  await second.load();
  assert.equal(drops, 1);
  assert.equal(isFullTaskHolding(), true);
  assert.deepEqual(JSON.parse(await text(s, "chat-answer.json")).keys, [], "every pairing is gone, whoever wrote it");
  await second.recover();
  assert.equal(drops, 1, "recover does not drop a second time");
  assert.equal(isFullTaskHolding(), true, "the working task became interrupted and unconfirmed: still holding");
  // ... and a key that a program writes AFTER the restart, while the lock still holds, does not survive the lock either
  await tamper(s);
  assert.deepEqual((await readJson(fileOf(s, "chat-answer.json"))).keys, [], "memory wins after a restart too");
  s.hermes.interruptTask = async () => ({ ended: true });
  const view = await second.stop(task.id, { byPerson: true });
  assert.equal(view.holdsLock, false);
  assert.ok(view.note.includes(SAID));
  await assertPutBack(s);
});

test("a restart with no full task does not drop anything", async () => {
  const s = await makeTaskStack();
  await lay(s);
  await s.manager.load();
  await s.manager.recover();
  assert.equal(s.env.restartDrops, 0);
});

// ---- one place --------------------------------------------------------------------------------------------------

test("the lock is set in ONE place of the task manager (syncLock), and every change of a task goes through update()", () => {
  const source = readFileSync(path.resolve("server/runtime/tasks/manager.js"), "utf8");
  const calls = [...source.matchAll(/\block\(/g)].length;
  assert.equal(calls <= 2, true, `lock( is called ${calls} times; it must be called from syncLock only (plus the retry)`);
  const syncBody = source.slice(source.indexOf("function syncLock"), source.indexOf("// The one place a record changes"));
  assert.ok(syncBody.includes("permission().release()"), "the compare happens inside syncLock, right before the lock opens");
  assert.ok(!/record\.state\s*=[^=]/.test(source), "no code sets a state outside update()");
  assert.ok(!/\.endAccepted\s*=[^=]|\.unconfirmed\s*=[^=]/.test(source), "no code opens the lock outside update()");
});

test("nothing else in the app reads the permission files straight from disk by its own name", async () => {
  const names = ["execution-gate.json", "mcp-access.json", "chat-answer.json", "connections.local.json", "scheduler.jobs.json"];
  const { readdir: ls } = await import("node:fs/promises");
  const files = [];
  const walk = async (dir) => {
    for (const entry of await ls(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(js|mjs)$/.test(entry.name)) files.push(full);
    }
  };
  await walk(path.resolve("server"));
  const offenders = [];
  for (const file of files) {
    const code = readFileSync(file, "utf8");
    for (const name of names) {
      if (!code.includes(name)) continue;
      // every reader must go through readJson/writeJson (store.js), which the held values wrap; fs.readFile of such a file would not
      const direct = new RegExp(`(readFile|readFileSync|createReadStream)\\([^)]*${name.replace(".", "\\.")}`).test(code);
      // self-start.mjs is the plug-in's own small starter (another program, bundled apart): it reads mcp-access.json for the
      // "programs on this Mac may connect" switch only. Memory cannot win there, so the put-back is what protects it.
      if (direct && !file.endsWith("permission-files.js") && !file.endsWith("self-start.mjs")) offenders.push(`${path.relative(process.cwd(), file)} ${name}`);
    }
  }
  assert.deepEqual(offenders, []);
  void readdir;
  void mkdir;
  void sleep;
});
