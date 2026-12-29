// The plug-in program starts Agent OS by itself (server/runtime/mcp/self-start.mjs, used by stdio.mjs): one server only, a
// private copy, a clean environment, a detached child, a private log. The server here is a small stand-in
// (test/fakes/plugin-fake-server.mjs); the real one is started in plugin-end-to-end.test.js.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bundleMcpStdio } from "../scripts/build-mcp-stdio.mjs";
import { LOCK_NAME, cleanChildEnv, createLock, hashFolder, versionLess } from "../server/runtime/mcp/self-start.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skip = { skip: process.platform === "win32" ? "POSIX processes and file modes" : false };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NOT_OPEN = "Agent OS is not open, so nothing was started. Tell the person, and offer to open it with open_agent_os. Open it only if they agree.";

let bundleText = null;

// A plug-in folder (<dir>/plugin/server with the program, and `app/` with the fake server) and an empty data folder.
async function makePlugin({ withApp = true, version = "0.4.3" } = {}) {
  bundleText ||= await bundleMcpStdio();
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-os-self-")));
  const server = path.join(dir, "plugin", "server");
  const data = path.join(dir, "data");
  await mkdir(server, { recursive: true });
  await mkdir(data, { mode: 0o700 });
  const program = path.join(server, "agent-os-mcp.mjs");
  await writeFile(program, bundleText);
  const api = {
    dir,
    server,
    data,
    program,
    app: path.join(server, "app"),
    async writeApp(v = version) {
      await rm(api.app, { recursive: true, force: true });
      await mkdir(path.join(api.app, "web"), { recursive: true });
      await cp(path.join(here, "fakes", "plugin-fake-server.mjs"), path.join(api.app, "server.mjs"));
      await writeFile(path.join(api.app, "bundle.json"), JSON.stringify({ version: v }));
      await writeFile(path.join(api.app, "web", "index.html"), "<html></html>");
    },
    starts: async () => {
      try {
        return (await readFile(path.join(data, "starts.log"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    programs: [],
    async cleanup() {
      for (const program of api.programs) program.child.kill("SIGKILL");
      for (const start of await api.starts()) {
        try {
          process.kill(start.pid, "SIGKILL");
        } catch {
          // gone
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  };
  if (withApp) await api.writeApp();
  return api;
}

function startProgram(plugin, { env = {} } = {}) {
  const child = spawn(process.execPath, [plugin.program], {
    env: { ...process.env, NODE_ENV: "test", AGENT_OS_HOME: plugin.data, AGENT_OS_START_WAIT_MS: "6000", ...env },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const out = [];
  let buffer = "";
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      const message = JSON.parse(line);
      out.push(message);
      for (const waiter of [...waiters]) if (waiter.id === message.id) waiter.resolve(message);
    }
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.on("error", () => {});
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const api = {
    child,
    out,
    stderr: () => stderr,
    call(id, method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const seen = out.find((m) => m.id === id);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer to ${method} (${id}); stderr ${stderr.slice(0, 300)}`)), 20000);
        waiters.push({ id, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
    tool: (id, name, args = {}) => api.call(id, "tools/call", { name, arguments: args }),
    async end() {
      child.stdin.end();
      await Promise.race([exited, sleep(4000).then(() => child.kill("SIGKILL"))]);
    }
  };
  plugin.programs.push(api);
  return api;
}

const textOf = (message) => message.result.content[0].text;
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("initialize, ping and tools/list start nothing; the first tool call starts one server, then passes the call on", skip, async () => {
  const plugin = await makePlugin();
  try {
    const program = startProgram(plugin);
    assert.ok((await program.call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } })).result);
    assert.ok((await program.call(2, "ping")).result);
    assert.ok((await program.call(3, "tools/list")).result.tools.length > 0);
    await sleep(300);
    assert.deepEqual(await plugin.starts(), [], "nothing started yet");
    assert.equal(textOf(await program.tool(4, "list_agents")), "fake answered list_agents from 0.4.3");
    assert.equal((await plugin.starts()).length, 1);
    assert.equal(textOf(await program.tool(5, "list_runs")), "fake answered list_runs from 0.4.3");
    assert.equal((await plugin.starts()).length, 1, "the next call finds it");
    assert.equal(program.stderr(), "");
    await program.end();
    const [start] = await plugin.starts();
    assert.ok(pidAlive(start.pid), "the server goes on after the program ended");
  } finally {
    await plugin.cleanup();
  }
});

test("it runs from a private copy in <data>/plugin-app/<version>-<hash>, which stays when the plug-in's folder is replaced", skip, async () => {
  const plugin = await makePlugin();
  try {
    const program = startProgram(plugin);
    await program.tool(1, "list_agents");
    const [start] = await plugin.starts();
    const hash = await hashFolder(plugin.app);
    const copy = path.join(plugin.data, "plugin-app", `0.4.3-${hash}`);
    assert.equal(path.dirname(start.script), copy);
    assert.equal(start.env.staticDir, path.join(copy, "web"));
    assert.equal((await stat(path.join(plugin.data, "plugin-app"))).mode & 0o777, 0o700);
    assert.equal((await stat(copy)).mode & 0o077, 0, "not readable by others");
    // a plug-in update replaces the folder: the running server's copy is untouched
    await rm(plugin.app, { recursive: true, force: true });
    assert.ok((await stat(path.join(copy, "server.mjs"))).isFile());
    assert.equal(textOf(await program.tool(2, "list_agents")), "fake answered list_agents from 0.4.3");
    assert.deepEqual((await readdir(path.join(plugin.data, "plugin-app"))).filter((n) => n.startsWith(".tmp")), [], "no half copy is left");
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("the child is detached with its own process group, has no input or output of its own, a private log, and a clean environment", skip, async () => {
  const plugin = await makePlugin();
  try {
    const secrets = {
      CLAUDE_CODE_OAUTH_TOKEN: "s1",
      CLAUDECODE: "1",
      CODEX_API_KEY: "s2",
      ANTHROPIC_API_KEY: "s3",
      OPENAI_API_KEY: "s4",
      AGENT_OS_TOKEN: "s5",
      AGENT_OS_ADMIN_SECRET: "s6",
      AGENT_OS_SOME_KEY: "s8",
      HERMES_AGENT_OS_ADMIN_TOKEN: "s7",
      AGENT_OS_PORT: "9999",
      HOST: "0.0.0.0",
      HERMES_AGENT_OS_REQUIRE_AUTH: "1",
      AGENT_OS_STARTED_BY: "somebody",
      FAKE_DELAY_MS: "100"
    };
    const program = startProgram(plugin, { env: secrets });
    await program.tool(1, "list_agents");
    const [start] = await plugin.starts();
    assert.deepEqual(start.secretNames.filter((n) => n !== "FAKE_DELAY_MS"), [], "no secret of the calling program reached the server");
    assert.equal(start.env.startedBy, "plugin");
    assert.equal(start.env.port, "0");
    assert.equal(start.env.packaged, "1");
    assert.equal(start.env.home, plugin.data);
    assert.equal(start.env.envFile, "/dev/null", "no .env file is read");
    assert.equal(start.env.pluginApp, plugin.app);
    assert.ok(start.env.path.length > 0);
    const pgid = await new Promise((resolve) => execFile("ps", ["-o", "pgid=", "-p", String(start.pid)], (e, out) => resolve(Number(out.trim()))));
    assert.equal(pgid, start.pid, "its own process group");
    assert.notEqual(pgid, program.child.pid);
    const fds = await new Promise((resolve) => execFile("lsof", ["-p", String(start.pid), "-a", "-d", "0,1,2", "-Fn"], (e, out) => resolve(out || "")));
    const log = path.join(plugin.data, "plugin-server.log");
    assert.equal((await stat(log)).mode & 0o777, 0o600);
    assert.ok(/starts\.log|plugin-server\.log|null|ignore/.test(fds) || fds === "", "stdin and the output go to the log or nowhere");
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("the child's environment function drops the secrets and sets the fixed values, and the PATH is the person's own", () => {
  const env = cleanChildEnv({
    env: { PATH: "/a:/b", HOME: "/h", CLAUDE_X: "1", CODEX_HOME: "1", ANTHROPIC_API_KEY: "1", OPENAI_BASE_URL: "1", AGENT_OS_TOKEN: "1", HERMES_AGENT_OS_ADMIN_TOKEN: "1", AGENT_OS_SOME_KEY: "1", AGENT_OS_TEST_KNOB: "ok", PORT: "5", HOST: "x" },
    home: "/data",
    copyDir: "/data/plugin-app/v",
    appDir: "/plug/server/app",
    platform: "linux",
    testRun: true
  });
  assert.deepEqual(Object.keys(env).sort(), ["AGENT_OS_ENV_FILE", "AGENT_OS_HOME", "AGENT_OS_PACKAGED", "AGENT_OS_PLUGIN_APP", "AGENT_OS_STARTED_BY", "AGENT_OS_STATIC_DIR", "AGENT_OS_TEST_KNOB", "AGENT_OS_UPDATE_CHECKS", "HOME", "PATH", "PORT"]);
  assert.equal(env.PATH, "/a:/b");
  assert.equal(env.PORT, "0");
  assert.equal(env.AGENT_OS_STATIC_DIR, path.join("/data/plugin-app/v", "web"));
  // outside a test run a short PATH (a program started from the Dock) gets the usual system folders
  const dock = cleanChildEnv({ env: { PATH: "/only" }, home: "/d", copyDir: "/d/c", platform: "darwin" });
  assert.ok(dock.PATH.startsWith(`/only${path.delimiter}`) && dock.PATH.includes("/opt/homebrew/bin") && dock.PATH.includes("/usr/bin"));
});

test("two and five programs asking at the same moment start ONE server, and every call is answered", skip, async () => {
  for (const count of [2, 5]) {
    const plugin = await makePlugin();
    try {
      const programs = Array.from({ length: count }, () => startProgram(plugin, { env: { FAKE_DELAY_MS: "700" } }));
      const answers = await Promise.all(programs.map((p, i) => p.tool(i + 1, "list_agents")));
      for (const answer of answers) assert.equal(textOf(answer), "fake answered list_agents from 0.4.3");
      assert.equal((await plugin.starts()).length, 1, `${count} at once: one server`);
      await Promise.all(programs.map((p) => p.end()));
    } finally {
      await plugin.cleanup();
    }
  }
});

test("a lock of a dead process, and one older than 60 seconds, are taken over (also by five at once)", skip, async () => {
  const dead = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "0"]);
    child.once("exit", () => resolve(child.pid));
  });
  for (const lock of [{ pid: dead, time: Date.now() }, { pid: process.pid, time: Date.now() - 61000 }]) {
    const plugin = await makePlugin();
    try {
      await writeFile(path.join(plugin.data, LOCK_NAME), JSON.stringify(lock), { mode: 0o600 });
      const programs = Array.from({ length: 5 }, () => startProgram(plugin, { env: { FAKE_DELAY_MS: "600" } }));
      const answers = await Promise.all(programs.map((p, i) => p.tool(i + 1, "list_agents")));
      for (const answer of answers) assert.equal(textOf(answer), "fake answered list_agents from 0.4.3");
      assert.equal((await plugin.starts()).length, 1, JSON.stringify(lock));
      await Promise.all(programs.map((p) => p.end()));
      await assert.rejects(stat(path.join(plugin.data, LOCK_NAME)), "the lock is gone afterwards");
    } finally {
      await plugin.cleanup();
    }
  }
});

test("a fresh lock of a live process is not taken over: the caller waits, then says so, and nothing is started", skip, async () => {
  const plugin = await makePlugin();
  try {
    await writeFile(path.join(plugin.data, LOCK_NAME), JSON.stringify({ pid: process.pid, time: Date.now() }), { mode: 0o600 });
    const program = startProgram(plugin, { env: { AGENT_OS_START_WAIT_MS: "1200" } });
    const answer = await program.tool(1, "list_agents");
    assert.equal(answer.result.isError, true);
    assert.match(textOf(answer), /was started but has not answered yet/);
    assert.deepEqual(await plugin.starts(), []);
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("the lock is made with `wx`: exactly one of many acquires it, and a release only removes one's own", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-lock-"));
  try {
    const locks = Array.from({ length: 8 }, () => createLock(dir));
    const results = await Promise.all(locks.map((lock) => lock.acquire()));
    assert.equal(results.filter(Boolean).length, 1);
    const held = JSON.parse(await readFile(path.join(dir, LOCK_NAME), "utf8"));
    assert.equal(held.pid, process.pid);
    assert.ok(Number.isFinite(held.time));
    await writeFile(path.join(dir, LOCK_NAME), JSON.stringify({ pid: process.pid + 1, time: Date.now() }));
    await locks[0].release();
    assert.ok((await stat(path.join(dir, LOCK_NAME))).isFile(), "somebody else's lock stays");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a new computer: the data folder does not exist yet; the first tool call makes it, private, and starts one server", skip, async () => {
  const plugin = await makePlugin();
  try {
    await rm(plugin.data, { recursive: true, force: true });
    const program = startProgram(plugin);
    const reply = await program.tool(1, "list_agents");
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    assert.equal(textOf(reply), "fake answered list_agents from 0.4.3");
    assert.equal((await plugin.starts()).length, 1);
    assert.equal((await stat(plugin.data)).mode & 0o777, 0o700);
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("without app/ next to the program everything is as before: a tool call says Agent OS is not open and starts nothing", skip, async () => {
  const plugin = await makePlugin({ withApp: false });
  try {
    const program = startProgram(plugin);
    assert.equal(textOf(await program.tool(1, "list_agents")).startsWith(NOT_OPEN), true);
    assert.deepEqual(await plugin.starts(), []);
    await assert.rejects(stat(path.join(plugin.data, "plugin-app")));
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("copies that no process uses are removed; one a living process uses stays", skip, async () => {
  const plugin = await makePlugin();
  try {
    const copies = path.join(plugin.data, "plugin-app");
    const dead = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", "0"]);
      child.once("exit", () => resolve(child.pid));
    });
    await mkdir(path.join(copies, "0.4.0-old"), { recursive: true });
    await writeFile(path.join(copies, "0.4.0-old", ".pid"), String(dead));
    await mkdir(path.join(copies, "0.4.1-nopid"), { recursive: true });
    await mkdir(path.join(copies, "0.4.2-live"), { recursive: true });
    await writeFile(path.join(copies, "0.4.2-live", ".pid"), String(process.pid));
    const program = startProgram(plugin);
    await program.tool(1, "list_agents");
    const names = (await readdir(copies)).sort();
    assert.ok(!names.includes("0.4.0-old") && !names.includes("0.4.1-nopid"), names.join());
    assert.ok(names.includes("0.4.2-live"));
    assert.equal(names.length, 2);
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("an older server that the plug-in started and that is not busy is ended and replaced; a busy one, and the desktop app, are used as they are", skip, async () => {
  const plugin = await makePlugin({ version: "0.4.0" });
  try {
    const first = startProgram(plugin);
    assert.equal(textOf(await first.tool(1, "list_agents")), "fake answered list_agents from 0.4.0");
    const [old] = await plugin.starts();
    // an update brings a newer app/; the server is busy: it is used as it is
    await plugin.writeApp("0.4.9");
    await writeFile(path.join(plugin.data, "busy"), "");
    assert.equal(textOf(await first.tool(2, "list_agents")), "fake answered list_agents from 0.4.0");
    assert.equal((await plugin.starts()).length, 1);
    // not busy: ended, and the new one answers
    await rm(path.join(plugin.data, "busy"));
    assert.equal(textOf(await first.tool(3, "list_agents")), "fake answered list_agents from 0.4.9");
    assert.equal((await plugin.starts()).length, 2);
    await until(() => !pidAlive(old.pid));
    // the desktop app (startedBy "app") with an older version is never ended
    const desk = await makePlugin({ version: "0.4.0" });
    try {
      await writeFile(path.join(desk.data, "as-app"), "");
      const p = startProgram(desk);
      await p.tool(1, "list_agents");
      await desk.writeApp("0.9.0");
      assert.equal(textOf(await p.tool(2, "list_agents")), "fake answered list_agents from 0.4.0");
      assert.equal((await desk.starts()).length, 1);
      await p.end();
    } finally {
      await desk.cleanup();
    }
    await first.end();
  } finally {
    await plugin.cleanup();
  }
});

async function until(predicate, timeoutMs = 8000) {
  const stop = Date.now() + timeoutMs;
  while (Date.now() < stop) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error("timed out");
}

test("a server that stops right after it starts gives a short plain sentence, not a hang", skip, async () => {
  const plugin = await makePlugin();
  try {
    await writeFile(path.join(plugin.data, "crash-on-start"), "");
    const program = startProgram(plugin);
    const answer = await program.tool(1, "list_agents");
    assert.equal(answer.result.isError, true);
    assert.match(textOf(answer), /^Agent OS could not be started: it stopped right after it started/);
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("open_agent_os with a server of its own: the server opens its page, and the answer never holds an address", skip, async () => {
  const plugin = await makePlugin();
  try {
    const program = startProgram(plugin);
    const opened = await program.tool(1, "open_agent_os");
    assert.equal(textOf(opened), "Agent OS is open in the browser.");
    assert.equal((await plugin.starts()).length, 1, "it started the server first");
    await writeFile(path.join(plugin.data, "no-open"), "");
    const failed = await program.tool(2, "open_agent_os");
    assert.equal(failed.result.isError, true);
    assert.ok(!/https?:\/\/|\/open\//.test(JSON.stringify([opened, failed])));
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("versionLess compares numbers, not text", () => {
  assert.equal(versionLess("0.4.3", "0.4.10"), true);
  assert.equal(versionLess("0.4.10", "0.4.3"), false);
  assert.equal(versionLess("0.4.3", "0.4.3"), false);
  assert.equal(versionLess("junk", "0.0.1"), true);
});

const switchedOff = async (plugin) => {
  await mkdir(path.join(plugin.data, "config"), { recursive: true });
  await writeFile(path.join(plugin.data, "config", "mcp-access.json"), JSON.stringify({ localConnect: false, localConnectChosen: true, allowStart: false }));
};

test("connecting switched off by the person: no call starts anything, and the answer says where to switch it on", skip, async () => {
  const plugin = await makePlugin();
  try {
    await switchedOff(plugin);
    const program = startProgram(plugin);
    for (const id of [1, 2, 3]) {
      const reply = await program.tool(id, "list_agents");
      assert.equal(reply.result.isError, true);
      assert.match(textOf(reply), /lets no program connect right now, so nothing was started\..*under Safety/);
    }
    assert.deepEqual(await plugin.starts(), [], "not one server, however often it is asked");
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("connecting switched off, and the person wants the page: one server is started for it, never a second one", skip, async () => {
  const plugin = await makePlugin();
  try {
    await switchedOff(plugin);
    await writeFile(path.join(plugin.data, "no-connection"), "");
    const program = startProgram(plugin);
    assert.match(textOf(await program.tool(1, "open_agent_os")), /opening in the browser/);
    await until(async () => (await plugin.starts()).length === 1);
    assert.equal((await program.tool(2, "open_agent_os")).result.isError, true);
    assert.equal((await plugin.starts()).length, 1);
    assert.equal((await plugin.starts())[0].env.openPage, "1");
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("a server that is alive but does not answer is waited for: asking again never leaves a second one behind", skip, async () => {
  const plugin = await makePlugin();
  try {
    await writeFile(path.join(plugin.data, "no-connection"), "");
    const program = startProgram(plugin, { env: { AGENT_OS_START_WAIT_MS: "1500" } });
    assert.equal((await program.tool(1, "list_agents")).result.isError, true);
    assert.equal((await program.tool(2, "list_agents")).result.isError, true);
    assert.equal((await plugin.starts()).length, 1);
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});

test("a leftover .pid whose number now belongs to another program does not block a start", skip, async () => {
  const plugin = await makePlugin();
  try {
    const old = path.join(plugin.data, "plugin-app", "0.4.0-aaaaaaaaaaaa");
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, ".pid"), String(process.pid));
    const program = startProgram(plugin);
    assert.equal(textOf(await program.tool(1, "list_agents")), "fake answered list_agents from 0.4.3");
    await program.end();
  } finally {
    await plugin.cleanup();
  }
});
