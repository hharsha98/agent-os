#!/usr/bin/env node
// Puts the built plug-in (build/plugin/) as one commit on the local branch `plugin`, which holds nothing else.
// Why a branch: the server bundle is not in git on main, so an install from main would have no Agent OS to start.
//   claude plugin marketplace add hharsha98/agent-os#plugin
//   codex plugin marketplace add hharsha98/agent-os --ref plugin
// It never pushes and never touches your checkout: it uses its own index file. Each run adds a commit on top of the last
// one, so pushing the branch never needs force. Run `npm run build:plugin` first.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function commitPluginBranch({ repo = root, pluginDir = path.join(root, "build", "plugin"), branch = "plugin" } = {}) {
  for (const needed of ["server/app/server.mjs", "server/app/web/index.html", "server/start.sh", ".claude-plugin/marketplace.json"]) {
    if (!existsSync(path.join(pluginDir, needed))) throw new Error(`${needed} is missing in ${pluginDir}. Run npm run build:plugin first.`);
  }
  const temp = mkdtempSync(path.join(os.tmpdir(), "agent-os-plugin-branch-"));
  const git = (args, extra = {}) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...extra }).trim();
  try {
    const gitDir = path.resolve(repo, git(["rev-parse", "--absolute-git-dir"]));
    const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: pluginDir, GIT_INDEX_FILE: path.join(temp, "index") };
    // -f: the bundle has a node_modules folder, which ignore rules would leave out.
    git(["add", "-f", "-A", "."], { cwd: pluginDir, env });
    const tree = git(["write-tree"], { cwd: pluginDir, env });
    const ask = (ref) => {
      try {
        return git(["rev-parse", "--verify", "--quiet", ref]);
      } catch {
        return "";
      }
    };
    const parent = ask(`refs/heads/${branch}`) || ask(`refs/remotes/origin/${branch}`);
    if (parent && ask(`${parent}^{tree}`) === tree) return { commit: parent, changed: false };
    const version = JSON.parse(readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8")).version;
    const message = `Agent OS plug-in ${version}, built from ${git(["rev-parse", "--short", "HEAD"])}`;
    const commit = git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]);
    git(["update-ref", `refs/heads/${branch}`, commit]);
    return { commit, changed: true };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { commit, changed } = commitPluginBranch();
  console.log(changed ? `Branch plugin is now at ${commit.slice(0, 7)}. Nothing was pushed.` : "Branch plugin already has this build.");
}
