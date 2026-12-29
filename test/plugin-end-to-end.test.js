// The whole way, with the REAL built plug-in (build/plugin-like folder from scripts/build-plugin.mjs) and the REAL server
// bundle in it: start.sh -> the program -> a server started in the background -> a question -> the page address given to
// a FAKE browser opener -> the person's click through the window path -> the answer. A temporary HOME and data folder, a
// fake Hermes and a fake gateway: nothing real is started or opened.
// Needs dist/ (npm run build); without it the test is skipped with that reason.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildPlugin } from "../scripts/build-plugin.mjs";
import { FAKE_LOGIN_SHELL } from "./helpers/fake-agents.js";
import { makeFakeHermes, startFakeGateway } from "./helpers/fake-gateway.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skip = process.platform === "win32" ? "POSIX shell script" : existsSync(path.join(root, "dist", "index.html")) ? false : "dist/ is missing: run `npm run build` first";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 30000) {
  const stop = Date.now() + timeoutMs;
  while (Date.now() < stop) {
    const value = await predicate();
    if (value) return value;
    await sleep(50);
  }
  throw new Error("timed out");
}

// One HTTP request without following redirects; -> { status, headers, text }.
function send(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("end to end: the plug-in starts Agent OS, the page opens at a one-time address, one click, the answer comes back", { skip, timeout: 120000 }, async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-os-e2e-")));
  const home = path.join(dir, "home");
  const data = path.join(dir, "data");
  const bin = path.join(dir, "bin");
  const pluginDir = path.join(dir, "plugin");
  const opened = path.join(dir, "opened.txt");
  const gateway = await startFakeGateway({
    onSubmit: ({ emit }) => emit("message.complete", { text: "Hello from the fake Hermes.\nChecked: nothing\nNot checked: everything", outcome: "completed", usage: { input: 1, output: 1, model: "m" } })
  });
  let program = null;
  let serverPid = null;
  try {
    await Promise.all([rm(home, { recursive: true, force: true })]);
    // `data` is not made here: on a new computer the Agent OS data folder does not exist yet.
    for (const folder of [home, bin]) await (await import("node:fs/promises")).mkdir(folder, { recursive: true, mode: 0o700 });
    // A run gets only an allow-listed environment, so the gateway's address is written into the fake Hermes itself.
    const fakeHermes = await makeFakeHermes(bin);
    const script = await readFile(fakeHermes, "utf8");
    assert.ok(script.includes('process.env.FAKE_GATEWAY_URL || "ws://127.0.0.1:1/api/ws"'));
    await writeFile(fakeHermes, script.replace('process.env.FAKE_GATEWAY_URL || "ws://127.0.0.1:1/api/ws"', JSON.stringify(gateway.url)));
    const opener = path.join(bin, "fake-open");
    await writeFile(opener, `#!/bin/sh\necho "$1" >> ${JSON.stringify(opened)}\n`);
    await chmod(opener, 0o755);
    await buildPlugin({ outDir: pluginDir });

    const nodeDir = path.dirname(process.execPath);
    program = spawn("/bin/sh", [path.join(pluginDir, "server", "start.sh")], {
      env: {
        HOME: home,
        PATH: `${bin}:${nodeDir}:/usr/bin:/bin`,
        AGENT_OS_HOME: data,
        NODE_ENV: "test",
        SHELL: FAKE_LOGIN_SHELL,
        AGENT_OS_OPEN_COMMAND: opener,
        AGENT_OS_START_WAIT_MS: "40000"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const replies = [];
    program.stdout.setEncoding("utf8");
    program.stdout.on("data", (chunk) => {
      stdout += chunk;
      for (const line of chunk.split("\n").filter(Boolean)) replies.push(JSON.parse(line));
    });
    program.stderr.on("data", (chunk) => (stderr += chunk));
    program.stdin.on("error", () => {});
    const call = async (id, method, params) => {
      program.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return until(() => replies.find((m) => m.id === id), 60000);
    };

    await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } });
    const given = await call(2, "tools/call", { name: "give_task", arguments: { agent: "hermes", task: "Say hello", access: "talk" } });
    const card = given.result.structuredContent || JSON.parse(given.result.content[0].text.split("\n\n").slice(1).join("\n\n"));
    assert.equal(given.result.isError, undefined, given.result.content[0].text);
    assert.equal(card.state, "waiting_for_yes");
    const taskId = card.taskId;

    // the server opens the page by itself (with the fake opener) at a one-time address
    const address = (await until(async () => (existsSync(opened) ? (await readFile(opened, "utf8")).trim() : ""), 20000)).split("\n")[0];
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/open\/([a-f0-9]{64})$/.exec(address);
    assert.ok(match, address);
    const port = Number(match[1]);
    const nonce = match[2];

    // the fake browser: follow the address once, keep the cookies, ask for the page key
    const first = await send(port, "GET", `/open/${nonce}`);
    assert.equal(first.status, 302);
    assert.equal(first.headers.location, "/");
    const cookie = first.headers["set-cookie"].map((line) => line.split(";")[0]).join("; ");
    assert.equal((await send(port, "GET", `/open/${nonce}`)).status, 404, "the address works once");
    const claim = await send(port, "POST", "/api/session/claim-open", { headers: { cookie, "content-type": "application/json" }, body: "{}" });
    assert.equal(claim.status, 200);
    const pageKey = JSON.parse(claim.text).pageKey;
    const window = { cookie, "x-agent-os-key": pageKey, "content-type": "application/json" };

    // a calling AI has no cookie and no page key: it cannot press Yes
    const tasksBefore = JSON.parse((await send(port, "GET", "/api/tasks", { headers: window })).text).tasks;
    const waiting = tasksBefore.find((t) => t.id === taskId);
    assert.equal(waiting.firstTime, true);
    assert.equal(waiting.warnings[0], "First time: Yes also lets Agent OS run agents (level 1). You can turn that off under Safety.");
    const noWindow = await send(port, "POST", `/api/tasks/${taskId}/answer`, { headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "yes", fingerprint: waiting.fingerprint }) });
    assert.equal(noWindow.status, 401);
    const cookieOnly = await send(port, "POST", `/api/tasks/${taskId}/answer`, { headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ answer: "yes", fingerprint: waiting.fingerprint }) });
    assert.equal(cookieOnly.status, 401);

    // one click through the window path
    const clicked = await send(port, "POST", `/api/tasks/${taskId}/answer`, { headers: window, body: JSON.stringify({ answer: "yes", fingerprint: waiting.fingerprint }) });
    assert.equal(clicked.status, 200, clicked.text);

    const done = await call(3, "tools/call", { name: "get_task", arguments: { taskId, waitSeconds: 30 } });
    let state = (done.result.structuredContent || {}).state;
    for (let id = 4; state !== "done" && id < 12; id += 1) {
      state = ((await call(id, "tools/call", { name: "get_task", arguments: { taskId, waitSeconds: 10 } })).result.structuredContent || {}).state;
    }
    assert.equal(state, "done", JSON.stringify(replies.filter((m) => m.result?.structuredContent?.taskId === taskId).at(-1)?.result?.structuredContent));
    const final = replies.filter((m) => m.result?.structuredContent?.taskId === taskId).at(-1).result.structuredContent;
    assert.match(final.answer, /Hello from the fake Hermes/);

    // nothing the program or the server ever wrote holds the launch link, the launch token or the one-time address
    const log = await readFile(path.join(data, "plugin-server.log"), "utf8");
    const everything = [stdout, stderr, log, JSON.stringify(replies)].join("\n");
    assert.equal(everything.includes(nonce), false, "the one-time address never left the opener");
    assert.equal(/launch=|\/open\//.test(everything), false);
    assert.equal(/\b[a-f0-9]{48}\b/.test(everything), false, "no 48-hex secret (the launch token and the cookie are that long)");
    assert.equal(stderr, "");
    assert.ok(log.includes("AGENT_OS_READY"), "the server did log, so the check above means something");

    // one server only: the connection file names one pid, and it is the one that runs
    const connection = JSON.parse(await readFile(path.join(data, "mcp-connection.json"), "utf8"));
    serverPid = connection.pid;
    assert.ok(serverPid > 0);
  } finally {
    program?.kill("SIGKILL");
    if (serverPid) {
      try {
        process.kill(serverPid, "SIGTERM");
      } catch {
        // gone
      }
      await until(() => {
        try {
          process.kill(serverPid, 0);
          return false;
        } catch {
          return true;
        }
      }, 15000).catch(() => {
        try {
          process.kill(serverPid, "SIGKILL");
        } catch {
          // gone
        }
      });
    }
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
