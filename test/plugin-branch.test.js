// A new computer installs the plug-in from the branch `plugin`: it must hold the server part, and grow without force.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { commitPluginBranch } from "../scripts/plugin-branch.mjs";

test("the plugin branch holds the whole built plug-in, also node_modules, and each build is added on top", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-os-branch-test-"));
  const repo = path.join(dir, "repo");
  const plugin = path.join(dir, "plugin");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const put = async (name, text) => {
    await mkdir(path.dirname(path.join(plugin, name)), { recursive: true });
    await writeFile(path.join(plugin, name), text);
  };
  try {
    await mkdir(repo);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    await writeFile(path.join(repo, ".gitignore"), "node_modules\n");
    git("add", ".");
    git("commit", "-qm", "start");
    const head = git("rev-parse", "HEAD");
    await put("server/start.sh", "#!/bin/sh\n");
    await chmod(path.join(plugin, "server/start.sh"), 0o755);
    await put(".claude-plugin/marketplace.json", "{}");
    await put(".claude-plugin/plugin.json", '{"version":"1.2.3"}');
    await put("server/app/web/index.html", "<p>");
    assert.throws(() => commitPluginBranch({ repo, pluginDir: plugin }), /server\/app\/server\.mjs is missing/);

    await put("server/app/server.mjs", "1");
    await put("server/app/node_modules/x/index.js", "2");
    const first = commitPluginBranch({ repo, pluginDir: plugin });
    assert.equal(first.changed, true);
    const files = git("ls-tree", "-r", "--name-only", "plugin").split("\n");
    assert.ok(files.includes("server/app/server.mjs") && files.includes("server/app/node_modules/x/index.js"));
    assert.ok(!files.includes(".gitignore"), "nothing of main is in it");
    if (process.platform !== "win32") assert.match(git("ls-tree", "plugin", "server/start.sh"), /^100755/);
    assert.equal(commitPluginBranch({ repo, pluginDir: plugin }).changed, false);

    await put("server/app/server.mjs", "3");
    const second = commitPluginBranch({ repo, pluginDir: plugin });
    assert.equal(git("rev-parse", "plugin^"), first.commit);
    assert.equal(git("rev-parse", "plugin"), second.commit);
    // the checkout and its index are as they were
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
