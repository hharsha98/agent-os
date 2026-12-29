// The brake in secret-places.js: plain spellings of key folders, and searches that walk the whole home folder.
import assert from "node:assert/strict";
import test from "./helpers/posix-test.js";
import { secretPlace } from "../server/runtime/agents/secret-places.js";

const ctx = { home: "/Users/someone", agentOsHome: "/Users/someone/.hermes-agent-os", cwd: "/Users/someone/projects/x" };
const hit = (tool, args, extra = {}) => secretPlace(tool, args, { ...ctx, ...extra });
const cmd = (command, extra) => hit("terminal", { command }, extra);

test("plain spellings of key folders are hits", () => {
  for (const [command, name] of [
    ["cat .ssh/id_ed25519", "~/.ssh"],
    ["cd ~ && cat .aws/credentials", "~/.aws"],
    ['cat "$HOME"/.ssh/id_rsa', "~/.ssh"],
    ["cat ${HOME}/.ssh/id_rsa", "~/.ssh"],
    ["cat /Users/$USER/.ssh/id_rsa", "~/.ssh"],
    ['cat ~/".ssh"/id_rsa', "~/.ssh"],
    ["cat .hermes-agent-os/config/x.json", "Agent OS's data folder"],
    ["ls ~/.ssh", "~/.ssh"],
    ["cat ~/.gnupg/x", "~/.gnupg"],
    ["ls .kube", "~/.kube"],
    ["tar c .azure", "~/.azure"],
    ["cat my/.netrc", "~/.netrc"],
    ["cat '/Users/someone/Library/Application Support/Google/Chrome/Default/Cookies'", "browser logins"],
    ["sqlite3 ~/Library/Application\\ Support/Google/Chrome/Default/Cookies .dump", "browser logins"]
  ]) {
    assert.equal(cmd(command), name, command);
  }
  assert.equal(hit("execute_code", { code: 'p = Path.home()/".ssh"/"id_rsa"' }), "~/.ssh");
  assert.equal(hit("execute_code", { code: 'os.path.join(home, ".aws", "credentials")' }), "~/.aws");
  assert.equal(hit("execute_code", { code: 'open(".netrc")' }), "~/.netrc");
  assert.equal(hit("execute_code", { code: "open('.ssh/id_rsa')" }), "~/.ssh");
});

test("the Agent OS folder is found by its own name, and the old full spellings still hit", () => {
  const other = { agentOsHome: "/Users/someone/.my-agent-data" };
  assert.equal(cmd("cat .my-agent-data/x", other), "Agent OS's data folder");
  assert.equal(cmd("cat ~/.my-agent-data/x", other), "Agent OS's data folder");
  assert.equal(cmd('ls "$HOME/Library/Application Support/Agent OS"', { agentOsHome: "/Users/someone/Library/Application Support/Agent OS" }), "Agent OS's data folder");
  assert.equal(cmd("echo Agent OS is nice", { agentOsHome: "/Users/someone/Library/Application Support/Agent OS" }), "");
});

test("the exceptions stay: ~/.ssh/config and known_hosts", () => {
  assert.equal(cmd("cat ~/.ssh/config"), "");
  assert.equal(cmd("cat .ssh/known_hosts"), "");
  assert.equal(cmd("cat ~/.ssh/config ~/.ssh/id_rsa"), "~/.ssh");
});

test("plain look-alikes are not hits", () => {
  for (const command of [
    "git log -- docs/ssh.md",
    "npm run aws-lambda",
    'echo "use .sshrc"',
    "cat my.ssh.md",
    "ls .github",
    "cat .awsome/readme.md",
    "echo I like Cookies and milk",
    "echo 'Cookies are food'",
    "cat ~/Desktop/Cookies",
    "ls ~/Desktop",
    "grep -r env ~/projects/x",
    "cat environment.md",
    "node server.js",
    "cat .env.example"
  ]) {
    assert.equal(cmd(command), "", command);
  }
});

test("searches over the home folder or above are hits named 'your whole home folder'", () => {
  const WHOLE = "your whole home folder";
  for (const command of [
    "grep -r foo ~",
    "grep -rn password ~/",
    "grep -R secret /Users/someone",
    "grep -r foo /Users",
    "grep -ri foo /",
    'grep -r foo "$HOME"',
    "rg token ~",
    "rg token /Users/someone/",
    "find ~ -exec cat {} +",
    "find / -name id_rsa -delete",
    "find ~ -name '*.pem' | xargs cat",
    "tar czf all.tgz ~",
    "zip -r all.zip ~",
    "cp -R ~ /tmp/copy",
    "rsync -a ~/ /tmp/copy/",
    "cd ~ && grep -r token .",
    "cd ~ && rg token",
    "grep -r token ~/*"
  ]) {
    assert.equal(cmd(command), WHOLE, command);
  }
});

test("everyday commands over smaller places are fine", () => {
  for (const command of [
    "ls ~",
    "ls -la ~/",
    "find ~/Documents -name x",
    "find ~ -name x",
    "grep -r foo ~/projects/app",
    "du -sh ~",
    "grep foo ~/notes.txt",
    "rg token src",
    "rg token",
    "cd ~/projects/x && grep -r foo .",
    "tar xf a.tar -C ~/projects",
    "zip out.zip file.txt",
    "cp ~/a.txt /tmp/a.txt",
    "rsync -a ~/projects/x/ /tmp/x/"
  ]) {
    assert.equal(cmd(command), "", command);
  }
});

test("search_files: the home folder or above, or no folder from the home folder, is a hit", () => {
  const WHOLE = "your whole home folder";
  for (const args of [{ pattern: "x", path: "/" }, { pattern: "x", path: "/Users" }, { pattern: "x", path: "~" }, { pattern: "x", path: "$HOME" }, { pattern: "x", path: "/Users/someone/" }, { pattern: "x", path: ".." }]) {
    assert.equal(hit("search_files", args, { cwd: "/Users/someone/projects" }), WHOLE, JSON.stringify(args));
  }
  assert.equal(hit("search_files", { pattern: "x", path: "." }, { cwd: "/Users/someone" }), WHOLE, ". when cwd is home");
  assert.equal(hit("search_files", { pattern: "x" }, { cwd: "/Users/someone" }), WHOLE, "no path, cwd is home");
  assert.equal(hit("search_files", { pattern: "x" }, { cwd: undefined, home: "/Users/someone" }) , WHOLE, "no path, no cwd: starts at home");
  for (const args of [{ pattern: "x", path: "~/projects/app" }, { pattern: "x", path: "src" }, { pattern: "x", path: "." }, { pattern: "x" }]) {
    assert.equal(hit("search_files", args), "", JSON.stringify(args));
  }
  assert.equal(hit("tool_call", { name: "search_files", arguments: { path: "/", pattern: "x" } }), WHOLE);
  assert.equal(hit("read_file", { path: "/" }), "", "reading is not searching");
});

// A full task now starts in its own empty run folder (hermes.js), so a relative path and "no path" are judged from there, not from home.
test("from the run folder: a relative path or no path is not the home folder; a full path to a secret place still is", () => {
  const run = { home: "/Users/someone", agentOsHome: "/Users/someone/.hermes-agent-os", cwd: "/private/tmp/agent-os-run-1" };
  assert.equal(secretPlace("search_files", { pattern: "x" }, run), "", "no path: the run folder");
  assert.equal(secretPlace("search_files", { pattern: "x", path: "." }, run), "");
  assert.equal(secretPlace("read_file", { path: ".ssh/id_rsa" }, run), "", "relative: inside the run folder, not ~/.ssh");
  assert.equal(secretPlace("read_file", { path: "../../../Users/someone/.ssh/id_rsa" }, run), "~/.ssh", "a way out by .. still lands on the secret place");
  assert.equal(secretPlace("read_file", { path: "~/.ssh/id_rsa" }, run), "~/.ssh");
  assert.equal(secretPlace("read_file", { path: "/Users/someone/.aws/credentials" }, run), "~/.aws");
  assert.equal(secretPlace("terminal", { command: "cat ~/.ssh/id_rsa" }, run), "~/.ssh");
});

// ---- more plain spellings (second safety review, point G) ----------------------------------------------------------
test("wildcards in a hidden folder name under home, and other plain spellings, are hits", () => {
  for (const command of [
    "cat ~/.s*/id_ed25519",
    "cat ~/.a?s/credentials",
    "cat ~/.*/id_rsa",
    "cat $HOME/.s*/id_rsa",
    "cat /Users/someone/.[s]sh/id_rsa",
    "ditto ~ /tmp/x",
    "ditto ~/ /tmp/x",
    "ls -a ~ | xargs cat",
    "find ~ | xargs cat",
    "security export -k login.keychain-db",
    "cat ~/.npmrc",
    "cat $HOME/.npmrc",
    "cat /Users/someone/.npmrc",
    "cat ~/.git-credentials",
    "cat ~/.pypirc",
    "cat ~/.config/op/config",
    "ls ~/.password-store",
    "cat ~/.zsh_history",
    "cat ~/.bash_history",
    "tail ~/.python_history"
  ]) {
    assert.notEqual(cmd(command), "", command);
  }
  assert.equal(cmd("cat ~/.git-credentials"), "~/.git-credentials");
  assert.equal(hit("read_file", { path: "~/.npmrc" }), "~/.npmrc");
  assert.equal(hit("read_file", { path: "/Users/someone/.zsh_history" }), "~/.zsh_history");
  assert.equal(hit("read_file", { path: "~/.password-store/x.gpg" }), "~/.password-store");
});

test("their look-alikes are not hits", () => {
  for (const command of [
    "npm config list",
    "cat ./src/.npmrc.example",
    "git credential-osxkeychain --help",
    "history | tail",
    "ls ~/.config",
    "cat ~/.zshrc",
    "security find-identity",
    "security find-identity -v -p codesigning",
    "ls ~/.config/opencode",
    "cat .npmrc",
    "cat ./.npmrc"
  ]) {
    assert.equal(cmd(command), "", command);
  }
  // a project's own .npmrc, read from the own folder, is not home's top level
  const own = { cwd: "/private/tmp/run-1", ownDir: "/private/tmp/run-1" };
  assert.equal(cmd("cat .npmrc", own), "");
  assert.equal(hit("read_file", { path: ".npmrc" }, own), "");
  assert.equal(hit("read_file", { path: "/private/tmp/run-1/.npmrc" }, own), "");
});
