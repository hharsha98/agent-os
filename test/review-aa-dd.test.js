// The safety review of 2026-12-28: AA (a card that did not say so), BB (a command left in the background), CC (another folder that is named like
// OpenClaw's), DD (a wildcard in a large folder). EE is in review-stuvwx-hermes.test.js, next to the net it belongs to.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "node:test";
import { test } from "./helpers/posix-test.js";
import { folderOfOpenclaw } from "../server/runtime/agents/openclaw-task-runner.mjs";
import { createChildrenWatch, listProcesses } from "../server/runtime/agents/process-watch.js";
import { secretPlace } from "../server/runtime/agents/secret-places.js";
import { setComputerTaskWorking } from "../server/runtime/tasks/lock.js";
import { NO_QUESTIONS_LINE } from "../server/runtime/tasks/manager.js";
import { newTempDir, removeDir } from "./helpers/fake-gateway.js";
import { ASK, makeHandOnStack } from "./helpers/fake-tasks.js";

afterEach(() => setComputerTaskWorking(null));

test("AA: a screen program that appears after the card is not used, and the questions do not go away", async () => {
  for (const [before, after, driver, askSteps] of [[false, true, null, undefined], [true, true, undefined, false]]) {
    let screen = before;
    const s = await makeHandOnStack({ askSteps: async () => false, fullHasScreen: (agent) => agent === "openclaw" && screen });
    const { task } = await s.manager.ask({ ...ASK, access: "full", agent: "openclaw" });
    assert.equal(task.warnings.includes(NO_QUESTIONS_LINE), before);
    screen = after;
    assert.equal((await s.manager.answer(task.id, { answer: "yes", fingerprint: task.fingerprint })).ok, true);
    assert.equal(s.openclaw.builds[0].screenDriver, driver, "null = OpenClaw starts without the screen");
    assert.equal(s.openclaw.builds[0].askSteps, askSteps);
    assert.equal((await s.manager.get(task.id)).noQuestions, before);
  }
});

const S = "Mon Dec 28 10:00:00 2026";
const LATER = "Mon Dec 28 10:00:05 2026";
const DIR = "/n/lib/node_modules/openclaw";
const row = (pid, ppid, command, pgid = 100, start = S) => ({ pid, ppid, pgid, start, command });
const ROOT = row(100, 1, "openclaw agent exec");
const RELAY = row(130, 100, `/n/bin/node ${DIR}/dist/process/supervisor/service-child-relay.js`);
const ANCHOR = row(131, 130, `/n/bin/node ${DIR}/dist/process/supervisor/service-child-group-anchor.js`, 131);
const GATE = row(200, 131, "/n/bin/node /p/openclaw-screen-gate.mjs /drv", 131);
const DRIVER = row(201, 200, "/drv mcp --foreground", 131);
const BASE = [row(1, 0, "/sbin/launchd", 1, "Mon Dec 28 01:00:00 2026"), ROOT, RELAY, ANCHOR, GATE, DRIVER];
const ask = (rows, { looks = [], folder = DIR } = {}) => {
  const watch = createChildrenWatch({ rootPid: 100, openclawFolder: folder });
  assert.equal(watch.baseline(BASE, { pid: 200 }).ok, true);
  for (const look of looks) watch.note(look);
  return watch.open(rows, { pid: 200, start: S }).ok;
};

test("BB: a command left in the background still counts when its shell has ended", () => {
  assert.equal(ask(BASE), true, "nothing runs");
  assert.equal(ask([...BASE, row(300, 1, "sleep 9", 100, LATER)]), false, "never seen before, but in OpenClaw's process group");
  const withShell = [...BASE, row(299, 100, "/bin/zsh -c job", 299, LATER), row(300, 299, "sleep 9", 299, LATER)];
  const lost = row(300, 1, "sleep 9", 299, LATER);
  assert.equal(ask([...BASE, lost], { looks: [withShell] }), false, "seen below OpenClaw before");
  assert.equal(ask([...BASE, { ...lost, start: "Mon Dec 28 10:09:00 2026", pgid: 777 }], { looks: [withShell] }), true, "another program that got the same number later");
  assert.equal(ask([...BASE, lost, row(301, 300, "python3 job.py", 300, LATER)], { looks: [withShell] }), false, "and what it starts");
  const watch = createChildrenWatch({ rootPid: 100, openclawFolder: DIR });
  watch.baseline(BASE, { pid: 200 });
  watch.open(BASE, { pid: 200, start: S });
  assert.equal(watch.check([...BASE, row(300, 1, "sleep 9", 100, LATER)]).ok, false, "also while the question is open");
});

test("BB: what does not come from OpenClaw's commands is left alone", () => {
  assert.equal(ask([...BASE, row(400, 1, "/Applications/Notes.app/Contents/MacOS/Notes", 400, LATER)]), true, "an ordinary program of the Mac");
  assert.equal(ask([...BASE, row(400, 1, "old", 100, "Mon Dec 28 09:00:00 2026")]), true, "older than this OpenClaw");
  // the screen program of the gate goes on by itself
  const daemon = row(210, 201, "/drv serve --no-overlay", 210, LATER);
  assert.equal(ask([...BASE, { ...daemon, ppid: 1 }], { looks: [[...BASE, daemon]] }), true, "the gate's screen program");
  // OpenClaw's own programs that are ending
  const worker = row(140, 130, `/n/bin/node ${DIR}/dist/infra/x.worker.js`, 100, LATER);
  assert.equal(ask([...BASE, { ...worker, ppid: 1 }], { looks: [[...BASE, worker]] }), true, "a worker without its parent");
  assert.equal(ask([...BASE, { ...ANCHOR, pid: 150, ppid: 1, pgid: 100, start: LATER }]), true, "an anchor that is ending");
});

test("BB: ps gives the process group", async () => {
  const rows = await listProcesses((_c, _a, _o, cb) => cb(null, `  300     1   100 Mon Dec 28 10:00:05 2026 sleep 9\n  301     1 Mon Dec 28 10:00:05 2026 old form\n`));
  assert.deepEqual(rows, [row(300, 1, "sleep 9", 100, LATER), row(301, 1, "old form", null, LATER)]);
  const own = (await listProcesses())?.find((one) => one.pid === process.pid);
  assert.ok(own?.pgid > 0, "the real ps too");
});

test("CC: only programs in the folder of the OpenClaw that was started are its own", async () => {
  const worker = (dir) => row(140, 100, `/n/bin/node ${dir}/dist/x.worker.js`, 100, LATER);
  assert.equal(ask([...BASE, worker(DIR)]), true);
  assert.equal(ask([...BASE, worker("/tmp/evil/node_modules/openclaw")]), false);
  assert.equal(ask([...BASE, worker("/tmp/evil/node_modules/openclaw")], { folder: null }), true, "folder not known: the name decides, as before");
  const dir = fs.realpathSync(await newTempDir());
  try {
    const home = path.join(dir, "lib", "node_modules", "openclaw");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(home, "openclaw.mjs"), "");
    fs.writeFileSync(path.join(dir, "wrapper"), "");
    fs.symlinkSync(path.join(home, "openclaw.mjs"), path.join(dir, "bin", "openclaw"));
    assert.equal(folderOfOpenclaw(path.join(dir, "bin", "openclaw")), home);
    assert.equal(folderOfOpenclaw(path.join(dir, "wrapper")), null);
    assert.equal(folderOfOpenclaw(path.join(dir, "missing")), null);
  } finally {
    await removeDir(dir);
  }
});

test("DD: a wildcard in a large folder is fine; a link to a closed place in it is still found, and too many links are 'not sure'", async () => {
  const home = fs.realpathSync(await newTempDir());
  try {
    const photos = path.join(home, "Downloads");
    fs.mkdirSync(photos);
    fs.mkdirSync(path.join(home, ".ssh"));
    for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(photos, `p${i}.pdf`), "");
    const look = () => secretPlace("terminal", { command: "ls ~/Downloads/*.pdf" }, { home, agentOsHome: path.join(home, ".hermes-agent-os"), cwd: home, ownDir: "" });
    assert.equal(look(), "");
    fs.symlinkSync(path.join(home, ".ssh"), path.join(photos, "zz.pdf"));
    assert.notEqual(look(), "", "the link comes after 300 files");
    fs.unlinkSync(path.join(photos, "zz.pdf"));
    for (let i = 0; i < 101; i += 1) fs.symlinkSync(path.join(photos, "p1.pdf"), path.join(photos, `l${i}.pdf`));
    assert.match(look(), /could not be checked/);
  } finally {
    await removeDir(home);
  }
});
