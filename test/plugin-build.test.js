// scripts/build-plugin.mjs: the complete plug-in in a folder that is not in git. Needs dist/ (npm run build).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildPlugin } from "../scripts/build-plugin.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skip = existsSync(path.join(root, "dist", "index.html")) ? false : "dist/ is missing: run `npm run build` first";

test("the plug-in is built with everything in plugin/, the server bundle, every node-pty prebuild and a local marketplace", { skip, timeout: 120000 }, async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), "agent-os-plugin-build-"));
  try {
    await buildPlugin({ outDir: out });
    // everything that is in plugin/ is there (and nothing is committed under plugin/server/app)
    for (const file of ["README.md", ".claude-plugin/plugin.json", ".codex-plugin/mcp.json", ".cursor-plugin/mcp.json", "server/start.sh", "server/agent-os-mcp.mjs", "skills", "hooks/hooks.json", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      assert.ok(existsSync(path.join(out, file)), file);
    }
    assert.equal(existsSync(path.join(root, "plugin", "server", "app")), false, "no bundle in plugin/ in git");
    // Windows has no such file permission
    if (process.platform !== "win32") assert.equal((await stat(path.join(out, "server", "start.sh"))).mode & 0o111, 0o111, "start.sh can run");
    const app = path.join(out, "server", "app");
    for (const file of ["server.mjs", "hermes-task-runner.mjs", "openclaw-task-runner.mjs", "openclaw-screen-gate.mjs", "bundle.json", "web/index.html", "agent-os-mcp.mjs"]) assert.ok(existsSync(path.join(app, file)), file);
    const bundle = JSON.parse(await readFile(path.join(app, "bundle.json"), "utf8"));
    assert.equal(bundle.node, ">=22");
    const prebuilds = (await readdir(path.join(app, "node_modules", "node-pty", "prebuilds"))).sort();
    assert.deepEqual(prebuilds, ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
    // the server part is built for Node 22 and checked by the Node of this computer
    assert.ok(Number(process.versions.node.split(".")[0]) >= 22, "this test runs on Node 22 or newer");
    execFileSync(process.execPath, ["--check", path.join(app, "server.mjs")]);
    const server = await readFile(path.join(app, "server.mjs"), "utf8");
    assert.equal(server.includes(root), false, "no path of this computer is in the bundle");
    // the marketplace
    const market = JSON.parse(await readFile(path.join(out, ".claude-plugin", "marketplace.json"), "utf8"));
    assert.equal(market.name, "agent-os");
    assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [["agent-os", "./"]]);
    // the copy of the small program in the package is the one in git
    assert.equal(await readFile(path.join(out, "server", "agent-os-mcp.mjs"), "utf8"), await readFile(path.join(root, "plugin", "server", "agent-os-mcp.mjs"), "utf8"));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("build/ is not in git, and the npm script exists", async () => {
  assert.match(await readFile(path.join(root, ".gitignore"), "utf8"), /^build$/m);
  // The page is built first, every time: an old dist/ once ended up in a plug-in, which then said "Agent OS is locked".
  assert.equal(JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).scripts["build:plugin"], "npm run build && node scripts/build-plugin.mjs");
});
