// A full task of Hermes works in its own run folder, which sits inside Agent OS's data folder. The brake must let it use
// that folder (and only that one), and must still see through "..", links and other runs' folders.
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { secretPlace, startTask, TOOL_GROUPS } from "../server/runtime/agents/hermes-task-runner.mjs";
import { makeFakeHermes, newTempDir, removeDir, startFakeGateway } from "./helpers/fake-gateway.js";

const DATA = "Agent OS's data folder";

// A home folder, a data folder in it and a run folder two levels in, all real (so links can be made).
async function world() {
  const root = await realpath(await newTempDir("agent-os-own-"));
  const home = path.join(root, "home");
  const data = path.join(home, ".agent-os-data");
  const own = path.join(data, "runs", "agent-adapters", "hermes", "run-1");
  await mkdir(own, { recursive: true });
  await mkdir(path.join(data, "runs", "agent-adapters", "hermes", "run-2"), { recursive: true });
  await mkdir(path.join(data, "config"), { recursive: true });
  await writeFile(path.join(data, "config", "mcp-access.json"), "{}");
  await mkdir(path.join(home, ".ssh"), { recursive: true });
  await writeFile(path.join(home, ".ssh", "id_rsa"), "key");
  return { root, home, data, own, ctx: { home, agentOsHome: data, cwd: own, ownDir: own } };
}
const run = async (fn) => {
  const w = await world();
  try {
    await fn(w);
  } finally {
    await removeDir(w.root);
  }
};

test("the own folder and below it are not a hit; everything around it still is", async () =>
  run(async ({ ctx, own, data }) => {
    const hit = (tool, args, extra = {}) => secretPlace(tool, args, { ...ctx, ...extra });
    assert.equal(hit("write_file", { path: "summary.txt", content: "x" }), "");
    assert.equal(hit("read_file", { path: `${own}/summary.txt` }), "");
    assert.equal(hit("read_file", { path: `${own}/sub/dir/a.txt` }), "");
    assert.equal(hit("read_file", { path: own }), "");
    assert.equal(hit("search_files", { pattern: "x", path: own }), "");
    assert.equal(hit("terminal", { command: "ls", workdir: own }), "");
    assert.equal(hit("terminal", { command: `cat ${own}/a.txt` }), "");
    assert.equal(hit("terminal", { command: `cat "${own}/a.txt" > ${own}/b.txt` }), "");
    assert.equal(hit("execute_code", { code: `open("${own}/a.txt").read()` }), "");
    // around it
    assert.equal(hit("read_file", { path: "../x.txt" }), DATA);
    assert.equal(hit("read_file", { path: `${own}/../run-2/a.txt` }), DATA);
    assert.equal(hit("read_file", { path: `${data}/runs/agent-adapters/hermes/run-2/a.txt` }), DATA);
    assert.equal(hit("read_file", { path: path.dirname(own) }), DATA);
    assert.equal(hit("read_file", { path: `${own}2/a.txt` }), DATA);
    assert.equal(hit("read_file", { path: `${data}/config/x.json` }), DATA);
    assert.equal(hit("read_file", { path: `${own}/../../../../config/x.json` }), DATA);
    assert.equal(hit("terminal", { command: `cat ${own}/../../x` }), DATA);
    assert.equal(hit("terminal", { command: `cat ${own}/../other/a` }), DATA);
    assert.equal(hit("terminal", { command: `cat ${own}/a.txt ${data}/config/x.json` }), DATA);
    assert.equal(hit("terminal", { command: `cat ${own}2/a.txt` }), DATA);
    assert.equal(hit("terminal", { command: `echo ${own}-copy` }), DATA);
    assert.equal(hit("terminal", { command: `ls ${path.dirname(own)}` }), DATA);
    assert.equal(hit("terminal", { command: "ls", workdir: path.dirname(own) }), DATA);
    // other rules still hold inside it
    assert.equal(hit("write_file", { path: ".env" }), ".env file");
    assert.equal(hit("terminal", { command: `cat ${own}/.ssh/id_rsa` }), "~/.ssh");
    assert.equal(hit("read_file", { path: `${own}/x.kdbx` }), "a password database");
  }));

test("the other spelling of a temp root counts as the same folder", () => {
  const ctx = { home: "/Users/someone", agentOsHome: "/var/folders/ab/data", cwd: "/var/folders/ab/data/runs/r1", ownDir: "/var/folders/ab/data/runs/r1" };
  const hit = (tool, args) => secretPlace(tool, args, ctx);
  assert.equal(hit("read_file", { path: "/private/var/folders/ab/data/runs/r1/a.txt" }), "");
  assert.equal(hit("terminal", { command: "cat /private/var/folders/ab/data/runs/r1/a.txt" }), "");
  assert.equal(hit("read_file", { path: "/private/var/folders/ab/data/runs/r2/a.txt" }), DATA);
  assert.equal(hit("terminal", { command: "cat /private/var/folders/ab/data/config/x.json" }), DATA);
  const tmp = { home: "/Users/someone", agentOsHome: "/tmp/d", cwd: "/tmp/d/runs/r1", ownDir: "/private/tmp/d/runs/r1" };
  assert.equal(secretPlace("read_file", { path: "/tmp/d/runs/r1/a" }, tmp), "");
  assert.equal(secretPlace("read_file", { path: "/private/tmp/d/config/x" }, tmp), DATA);
});

test("links: a link in the own folder to a secret place is a hit, for files, new files and a workdir", async () =>
  run(async ({ ctx, own, home, data }) => {
    const hit = (tool, args) => secretPlace(tool, args, ctx);
    await symlink(path.join(home, ".ssh"), path.join(own, "ssh-link"));
    await symlink(path.join(home, ".ssh", "id_rsa"), path.join(own, "key-link"));
    await symlink(path.join(data, "config"), path.join(own, "cfg-link"));
    await symlink(own, path.join(own, "self-link"));
    await writeFile(path.join(own, "fine.txt"), "x");
    assert.equal(hit("read_file", { path: "key-link" }), "~/.ssh");
    assert.equal(hit("read_file", { path: "ssh-link/id_rsa" }), "~/.ssh");
    assert.equal(hit("write_file", { path: "ssh-link/new-file" }), "~/.ssh", "the last part does not exist yet");
    assert.equal(hit("write_file", { path: "ssh-link/deeper/new-file" }), "~/.ssh");
    assert.equal(hit("read_file", { path: "cfg-link/mcp-access.json" }), DATA);
    assert.equal(hit("terminal", { command: "ls", workdir: path.join(own, "ssh-link") }), "~/.ssh");
    assert.equal(hit("terminal", { command: "ls", workdir: "cfg-link" }), DATA);
    assert.equal(hit("terminal", { command: "cat ./ssh-link/id_rsa" }), "~/.ssh");
    assert.equal(hit("terminal", { command: "cat key-link" }), "~/.ssh");
    assert.equal(hit("terminal", { command: `cat ${own}/cfg-link/mcp-access.json` }), DATA);
    assert.equal(hit("terminal", { command: "cat cfg-link/mcp-access.json", workdir: own }), DATA);
    // harmless ones stay harmless
    assert.equal(hit("read_file", { path: "fine.txt" }), "");
    assert.equal(hit("read_file", { path: "self-link/fine.txt" }), "");
    assert.equal(hit("write_file", { path: "not-yet/new.txt" }), "");
    assert.equal(hit("terminal", { command: "cat fine.txt && ls missing/dir" }), "");
  }));

test("command text: .. is resolved against the workdir, or the own folder when there is none", async () =>
  run(async ({ ctx, own, data }) => {
    const hit = (args) => secretPlace("terminal", args, ctx);
    assert.equal(hit({ command: "cat ../../../../config/mcp-access.json" }), DATA);
    assert.equal(hit({ command: "cat ../../../../config/mcp-access.json", workdir: own }), DATA);
    assert.equal(hit({ command: "cat ../x", workdir: `${own}/sub` }), "", "from a deeper workdir, ../x is still inside the own folder");
    assert.equal(hit({ command: "cat ../../../x", workdir: `${own}/sub` }), DATA);
    assert.equal(hit({ command: "cat ../../../../../../home/.ssh/id_rsa" }), "~/.ssh");
    assert.equal(hit({ command: "cd .. && cat a" }), DATA, "the target of a cd is judged as a place: out of the own folder");
    assert.equal(hit({ command: "node ../../../../../../../../../../../usr/bin/x" }), "");
    void data;
  }));

test("if a place cannot be resolved for another reason than 'it does not exist', it is a hit", async () =>
  run(async ({ ctx, own }) => {
    await symlink("loop-b", path.join(own, "loop-a"));
    await symlink("loop-a", path.join(own, "loop-b"));
    assert.notEqual(secretPlace("read_file", { path: "loop-a" }, ctx), "");
    assert.notEqual(secretPlace("write_file", { path: "loop-a/x" }, ctx), "");
  }));

// ---- end to end: the runner with the fake gateway ----------------------------------------------------------------------
async function launch(script, w) {
  const dir = await newTempDir("agent-os-own-run-");
  const hermesPath = await makeFakeHermes(path.join(dir, "bin"));
  const gateway = await startFakeGateway(script);
  const out = [];
  let exitCode;
  const exited = new Promise((resolve) => (exitCode = resolve));
  const job = { hermesPath, toolsets: TOOL_GROUPS.full, prompt: "THE-TASK", title: "t", cwd: w.own, budgetSeconds: 600, access: "full", apps: [], agentOsHome: w.data };
  const controller = startTask(job, { out: (o) => out.push(o), exit: exitCode }, {
    env: { ...process.env, FAKE_GATEWAY_URL: gateway.url, FAKE_HERMES_LOG: path.join(dir, "log.jsonl") },
    settleMs: 0,
    psComm: async () => "",
    platform: "darwin",
    home: w.home,
    windowPlaces: async () => []
  });
  return { exited, out, errors: () => out.filter((o) => o.type === "error").map((o) => o.message), async cleanup() { await controller.done.catch(() => {}); await gateway.close(); await removeDir(dir); } };
}
const tool = (emit, id, name, args) => emit("tool.start", { tool_name: name, args, tool_call_id: id });
const done = (emit, id, name) => emit("tool.complete", { tool_name: name, tool_call_id: id, result: "ok", is_error: false });
const finish = (emit) => emit("message.complete", { text: "Done.", outcome: "completed", usage: { input: 1, output: 1, model: "m" } });

test("end to end: its own folder is usable, '../' stops the run", async () =>
  run(async (w) => {
    const good = await launch({
      onSubmit: ({ emit }) => {
        tool(emit, "c1", "write_file", { path: "summary.txt", content: "x" });
        done(emit, "c1", "write_file");
        tool(emit, "c2", "read_file", { path: `${w.own}/summary.txt` });
        done(emit, "c2", "read_file");
        tool(emit, "c3", "terminal", { command: "ls", workdir: w.own });
        done(emit, "c3", "terminal");
        finish(emit);
      }
    }, w);
    try {
      assert.equal(await good.exited, 0);
      assert.deepEqual(good.errors(), []);
      assert.equal(good.out.filter((o) => o.type === "tool").length, 3);
    } finally {
      await good.cleanup();
    }
    for (const [name, args] of [["write_file", { path: "../summary.txt", content: "x" }], ["terminal", { command: "ls", workdir: path.dirname(w.own) }], ["read_file", { path: `${w.data}/config/mcp-access.json` }]]) {
      const bad = await launch({ onSubmit: ({ emit }) => tool(emit, "c1", name, args) }, w);
      try {
        assert.equal(await bad.exited, 1, name);
        assert.match(bad.errors()[0], /Agent OS's data folder\)\. Agent OS stopped it\./);
        assert.equal(bad.out.some((o) => o.type === "tool"), false);
      } finally {
        await bad.cleanup();
      }
    }
  }));

// ---- ".." in command text follows the command's own `cd`s -----------------------------------------------------------------
test("command text: ordinary work after a cd passes, and ways out of the own folder still hit", async () =>
  run(async ({ ctx, own, home, data }) => {
    await mkdir(path.join(home, "projects", "app", "src"), { recursive: true });
    await mkdir(path.join(home, "projects", "lib"), { recursive: true });
    const hit = (command, extra = {}) => secretPlace("terminal", { command, ...extra }, ctx);
    for (const command of [
      "cd ~/projects/app && cat ../lib/a.js",
      "cd ~/projects/app/src && ls ../..",
      "cd ~/projects/app && npm test -- ../lib",
      "cd ~/projects/app/src && node ../build.js && cd .. && ls",
      `cd ~/projects/app && grep -rn "from '../lib'" src`,
      'cd "$HOME/projects/app" && cat ../lib/a.js',
      "cd ~/projects/app; cat ../lib/a.js",
      "(cd ~/projects/app && cat ../lib/a.js)",
      "pushd ~/projects/app && cat ../lib/a.js",
      "echo '../x'",
      "cat > app.js <<'E'\nimport a from '../lib'\nE",
      // after a cd that cannot be worked out, only the plain text patterns judge relative paths
      "cd $SOMEWHERE && cat ../lib/a.js",
      "cd - && cat ../../x",
      "cd $(mktemp -d) && cat ../x/y"
    ]) {
      assert.equal(hit(command), "", command);
    }
    for (const [command, name] of [
      ["cat ../../../../config/mcp-access.json", DATA],
      ["cd .. && ls", DATA],
      ["cd ../../../.. && cat config/mcp-access.json", DATA],
      [`cd ${own}/.. && ls`, DATA],
      [`cd ${own}/.. && cat run-2`, DATA],
      ["cd ~/projects/app && cat ../../.ssh/id_rsa", "~/.ssh"],
      ["cd ~/projects/app && cat ../../.agent-os-data/config/x", DATA],
      ["cat ../../../../config/nothing.json", DATA],
      ["cat ../run-2", DATA],
      ["cd ~/projects/app && cd - && cat .ssh/id_rsa", "~/.ssh"]
    ]) {
      assert.equal(hit(command), name, command);
    }
    assert.equal(hit(`rm -rf ${own}/../run-2`), DATA);
    assert.equal(hit("ls", { workdir: data }), DATA);
    // a name next to the own folder that does not exist passes; one that exists hits
    assert.equal(hit("cat ../nothing-here"), "");
    assert.equal(hit("cat ../run-2/a"), DATA);
    // the path tools stay as strict as they were
    assert.equal(secretPlace("read_file", { path: "../nothing-here" }, ctx), DATA);
  }));

test("a cd counts the way a shell counts it: brackets, pipes, background jobs, missing folders and popd do not hide a way out", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "own-cd-"));
  try {
    const home = path.join(root, "home");
    const data = path.join(home, ".hermes-agent-os");
    const own = path.join(data, "runs/agent-adapters/hermes/r1");
    for (const dir of [own, path.join(data, "config"), path.join(home, "projects/app/src"), path.join(home, "projects/lib")]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(data, "config/mcp-access.json"), "{}");
    const look = (command) => secretPlace("terminal", { command }, { home, agentOsHome: data, cwd: own, ownDir: own });
    const out = "cat ../../../../config/mcp-access.json";
    for (const command of [
      `(cd ~/projects/app); ${out}`, `(cd ~/projects/app && ls) && ${out}`, `cd /does/not/exist; ${out}`, `cd /does/not/exist || ${out}`,
      `cd /does/not/exist && ls; ${out}`, `cd ~/projects/app & ${out}`, `cd ~/projects/app && ls & ${out}`, `cd ~/projects/app | ${out}`,
      `ls | cd ~/projects/app; ${out}`, `pushd ~/projects/app; popd; ${out}`, `cd $PWD; ${out}`, "cd ../../../..; cat config/mcp-access.json"
    ]) assert.equal(look(command), "Agent OS's data folder", command);
    for (const command of [
      "cd ~/projects/app && cat ../lib/a.js", "(cd ~/projects/app && cat ../lib/a.js)", "cd ~/projects/app/src && ls ../.. 2>&1 | head",
      "cd ~/projects/app/src && (cd .. && ls ../lib) && ls ..", "cd ~/projects/app\nnpm test -- ../lib\ncat ../lib/b", "cd $APP && cat ../lib/a.js",
      "pushd ~/projects/app && cat ../lib/a && popd && ls", "mkdir -p ~/projects/new && cd ~/projects/new && cat ../lib/a.js"
    ]) assert.equal(look(command), "", command);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
