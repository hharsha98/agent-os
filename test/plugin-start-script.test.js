// plugin/server/start.sh: finds a Node 22 or newer in the usual places and starts the plug-in program with it; with none it
// answers MCP by itself, just enough to say what is missing. All with fake Nodes (small shell scripts) in a temporary HOME:
// the real Node of this computer is never on the PATH given to the script.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile, copyFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(root, "plugin", "server", "start.sh");
const skip = { skip: process.platform === "win32" ? "POSIX shell script" : false };
const SENTENCE = "Agent OS needs Node 22 or newer, and none was found on this computer. Install it from nodejs.org, then start this chat again.";

// A folder with the few programs the script itself needs and no Node.
async function sandbox() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os start "));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  for (const name of ["sed", "head", "dirname", "sh", "cat"]) {
    for (const from of [`/usr/bin/${name}`, `/bin/${name}`]) {
      try {
        await symlink(from, path.join(bin, name));
        break;
      } catch {
        // try the other place
      }
    }
  }
  const home = path.join(dir, "home with space");
  await mkdir(home);
  // the plug-in folder, with a space in its name too
  const plugin = path.join(dir, "plug in", "server");
  await mkdir(plugin, { recursive: true });
  await copyFile(SCRIPT, path.join(plugin, "start.sh"));
  await chmod(path.join(plugin, "start.sh"), 0o755);
  await writeFile(path.join(plugin, "agent-os-mcp.mjs"), "// the program\n");
  return { dir, bin, home, script: path.join(plugin, "start.sh"), program: path.join(plugin, "agent-os-mcp.mjs") };
}

// A fake node: asked the version question (-e) it says yes or no; started with a file it prints who it is and what it got.
async function fakeNode(file, { good = true } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nif [ "$1" = "-e" ]; then exit ${good ? 0 : 1}; fi\necho "RAN $0 $*"\n`);
  await chmod(file, 0o755);
}

function run(sb, input, { path: pathValue = sb.bin, extra = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", [sb.script, "--arg one"], {
      env: { HOME: sb.home, PATH: pathValue, AGENT_OS_START_ONLY_HOME_PLACES: "1", ...extra },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const lines = (text) => text.split("\n").filter(Boolean);

test("a Node 22 or newer in a usual place is found, and the program is started with it, with paths that have spaces", skip, async () => {
  const places = [
    ".agent-os/node/bin/node",
    ".hermes/node/bin/node",
    ".nvm/versions/node/v22.3.0/bin/node",
    ".volta/bin/node",
    ".volta/tools/image/node/22.3.0/bin/node",
    ".local/share/fnm/node-versions/v22.3.0/installation/bin/node",
    "Library/Application Support/fnm/node-versions/v22.3.0/installation/bin/node"
  ];
  for (const place of places) {
    const sb = await sandbox();
    try {
      const node = path.join(sb.home, place);
      await fakeNode(node);
      const { code, out, err } = await run(sb, "");
      assert.equal(code, 0, `${place}: ${err}`);
      assert.equal(out.trim(), `RAN ${node} ${sb.program} --arg one`, place);
      assert.equal(err, "");
    } finally {
      await rm(sb.dir, { recursive: true, force: true });
    }
  }
});

test("the PATH comes first; a Node that is too old is skipped; with two versions the one that works is used", skip, async () => {
  const sb = await sandbox();
  try {
    await fakeNode(path.join(sb.home, ".nvm/versions/node/v20.0.0/bin/node"), { good: false });
    await fakeNode(path.join(sb.home, ".nvm/versions/node/v22.9.0/bin/node"));
    const viaNvm = await run(sb, "");
    assert.match(viaNvm.out, /v22\.9\.0\/bin\/node/);
    await fakeNode(path.join(sb.bin, "node"));
    const viaPath = await run(sb, "");
    assert.equal(viaPath.out.trim(), `RAN ${path.join(sb.bin, "node")} ${sb.program} --arg one`, "the PATH wins");
    await fakeNode(path.join(sb.bin, "node"), { good: false });
    assert.match((await run(sb, "")).out, /v22\.9\.0/, "an old Node on the PATH is not used");
  } finally {
    await rm(sb.dir, { recursive: true, force: true });
  }
});

test("only a Node that is too old: it is not used, and the script answers by itself", skip, async () => {
  const sb = await sandbox();
  try {
    await fakeNode(path.join(sb.bin, "node"), { good: false });
    const { out } = await run(sb, '{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    assert.equal(out.includes("RAN"), false);
    assert.deepEqual(JSON.parse(lines(out)[0]), { jsonrpc: "2.0", id: 1, result: {} });
  } finally {
    await rm(sb.dir, { recursive: true, force: true });
  }
});

test("no Node: initialize, ping, tools/list (one tool) and tools/call are answered, ids are echoed, the sentence is the plain one", skip, async () => {
  const sb = await sandbox();
  try {
    const input = [
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "abc-1", method: "ping" },
      { jsonrpc: "2.0", id: 7, method: "tools/list" },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "agent_os_status", arguments: {} } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "give_task", arguments: { task: "x" } } },
      { jsonrpc: "2.0", id: 10, method: "nothing/here" }
    ]
      .map((m) => JSON.stringify(m))
      .join("\n");
    const { code, out, err } = await run(sb, `${input}\n`);
    assert.equal(code, 0);
    assert.equal(err, "");
    const replies = lines(out).map((line) => JSON.parse(line));
    assert.equal(replies.length, 6, "the notification gets no answer");
    assert.deepEqual(replies.map((r) => r.id), [0, "abc-1", 7, 8, 9, 10]);
    assert.ok(replies.every((r) => r.jsonrpc === "2.0"));
    assert.equal(replies[0].result.protocolVersion, "2025-06-18");
    assert.deepEqual(replies[0].result.capabilities, { tools: {} });
    assert.equal(replies[0].result.instructions, SENTENCE);
    assert.deepEqual(replies[1].result, {});
    assert.deepEqual(replies[2].result.tools.map((t) => t.name), ["agent_os_status"]);
    assert.equal(replies[2].result.tools[0].inputSchema.type, "object");
    for (const call of [replies[3], replies[4]]) assert.equal(call.result.content[0].text, SENTENCE);
    assert.equal(replies[5].error.code, -32601);
  } finally {
    await rm(sb.dir, { recursive: true, force: true });
  }
});

test("no Node: odd input never crashes it and nothing but JSON ever goes to standard output", skip, async () => {
  const sb = await sandbox();
  try {
    const odd = [
      "not json at all",
      "",
      "   ",
      "[1,2,3]",
      '{"jsonrpc":"2.0","id":1',
      "{\"a\":\"\u0001\u0002\"}",
      `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"${"x".repeat(100000)}"}}`,
      '{"jsonrpc":"2.0","id":{"nested":1},"method":"ping"}',
      '{"jsonrpc":"2.0","id":"a\\"b","method":"ping"}',
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      '{"jsonrpc":"2.0","id":3,"method":"ping"} trailing',
      '{"jsonrpc":"2.0","id":4,"method":"ping"}'
    ].join("\n");
    const { code, out, err } = await run(sb, `${odd}\n{"jsonrpc":"2.0","id":99,"method":"ping"}`);
    assert.equal(code, 0);
    assert.equal(err, "");
    for (const line of lines(out)) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, "2.0");
      assert.ok("result" in parsed || "error" in parsed);
    }
    const ids = lines(out).map((line) => JSON.parse(line).id);
    assert.ok(ids.includes(99), "the last line without a newline is answered too");
    assert.ok(ids.includes(4));
  } finally {
    await rm(sb.dir, { recursive: true, force: true });
  }
});

test("all three plug-in configurations start `sh` with this script, and the script is plain POSIX sh", async () => {
  for (const [file, expected] of [
    ["plugin/.claude-plugin/plugin.json", "${CLAUDE_PLUGIN_ROOT}/server/start.sh"],
    ["plugin/.codex-plugin/mcp.json", "./server/start.sh"],
    ["plugin/.cursor-plugin/mcp.json", "${CURSOR_PLUGIN_ROOT}/server/start.sh"]
  ]) {
    const config = JSON.parse(await readFile(path.join(root, file), "utf8"));
    const server = config.mcpServers["agent-os"];
    assert.equal(server.command, "sh", file);
    assert.deepEqual(server.args, [expected], file);
  }
  const text = await readFile(SCRIPT, "utf8");
  assert.match(text, /^#!\/bin\/sh\n/);
  assert.equal(/\s\[\[\s|^\s*function\s|<\(|^\s*(source|local)\s/m.test(text), false, "no bash-only syntax");
});
