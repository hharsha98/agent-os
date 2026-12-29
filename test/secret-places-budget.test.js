// secretPlace must never be slow (it runs in the runner, which has to react to Stop): one budget for the whole call.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { secretPlace } from "../server/runtime/agents/secret-places.js";

async function withFolders(fn) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-os-secret-budget-")));
  const home = path.join(root, "home");
  const own = path.join(home, ".agent-os-data", "runs", "r1");
  await mkdir(own, { recursive: true });
  try {
    return await fn({ home, own, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const ctx = ({ home, own }) => ({ home, agentOsHome: path.join(home, ".agent-os-data"), cwd: own, ownDir: own });
// 100 ms on a normal computer. A shared build machine (CI) is slower and busy; a runaway loop would still take far longer than this.
const LIMIT_MS = process.env.CI ? 500 : 100;
const timed = (fn) => {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
};

test("a long chain of cd's is cheap: 500, 3000 and 6000 of them each end in under 100 ms (a hit that says it could not be checked is fine)", async () => {
  await withFolders(async (f) => {
    for (const count of [500, 3000, 6000]) {
      const command = `${"cd a && ".repeat(count)}ls`;
      const { value, ms } = timed(() => secretPlace("terminal", { command }, ctx(f)));
      assert.ok(ms < LIMIT_MS, `${count} cd's took ${ms.toFixed(0)} ms`);
      assert.ok(value === "" || value === "a place that could not be checked", `${count}: ${value}`);
    }
  });
});

test("ordinary long commands pass: a 30 KB heredoc that writes a program, 60 cd's, 48 KB of plain text", async () => {
  await withFolders(async (f) => {
    const program = Array.from({ length: 800 }, (_, i) => `print("line number ${i} of a harmless program")`).join("\n");
    const heredoc = `cat > tool.py <<'EOF'\n${program}\nEOF\npython3 tool.py`;
    assert.ok(heredoc.length > 30000 && heredoc.length < 48000);
    let r = timed(() => secretPlace("terminal", { command: heredoc }, ctx(f)));
    assert.equal(r.value, "", "the heredoc");
    assert.ok(r.ms < LIMIT_MS, `heredoc ${r.ms.toFixed(0)} ms`);
    r = timed(() => secretPlace("terminal", { command: `${"cd a && ".repeat(60)}ls` }, ctx(f)));
    assert.equal(r.value, "", "60 cd's");
    assert.ok(r.ms < LIMIT_MS, `60 cd's ${r.ms.toFixed(0)} ms`);
    const plain = "just some ordinary words about the weekend and the weather. ".repeat(800);
    assert.ok(plain.length > 46000 && plain.length < 50000);
    r = timed(() => secretPlace("write_file", { path: "notes.txt", content: plain }, ctx(f)));
    assert.equal(r.value, "");
    assert.ok(r.ms < LIMIT_MS, `48 KB ${r.ms.toFixed(0)} ms`);
  });
});

test("more than 64 KB of text is a hit that says it could not be checked", async () => {
  await withFolders(async (f) => {
    const big = "x ".repeat(40000);
    const { value, ms } = timed(() => secretPlace("terminal", { command: big }, ctx(f)));
    assert.equal(value, "a place that could not be checked");
    assert.ok(ms < LIMIT_MS);
  });
});

test("the budget is per call: a following call starts fresh; real secrets are still found fast", async () => {
  await withFolders(async (f) => {
    secretPlace("terminal", { command: `${"cd a && ".repeat(3000)}ls` }, ctx(f));
    assert.equal(secretPlace("terminal", { command: "ls" }, ctx(f)), "");
    assert.ok(secretPlace("terminal", { command: "cat ~/.ssh/id_ed25519" }, ctx(f)).length > 0);
  });
});

test("cat * in a folder that holds a link out of the own folder to a secret place is a hit; a folder without such a link is not", async () => {
  await withFolders(async (f) => {
    await mkdir(path.join(f.home, ".ssh"), { recursive: true });
    await writeFile(path.join(f.home, ".ssh", "id_ed25519"), "k");
    await writeFile(path.join(f.own, "plain.txt"), "x");
    assert.equal(secretPlace("terminal", { command: "cat *" }, ctx(f)), "", "no link");
    await symlink(path.join(f.home, ".ssh", "id_ed25519"), path.join(f.own, "innocent.txt"));
    assert.notEqual(secretPlace("terminal", { command: "cat *" }, ctx(f)), "", "a link to a key");
    assert.notEqual(secretPlace("terminal", { command: "cat ./*.txt" }, ctx(f)), "");
    assert.notEqual(secretPlace("terminal", { command: "cat ?nnocent.txt" }, ctx(f)), "");
    assert.equal(secretPlace("terminal", { command: "echo 2 * 3" }, ctx({ ...f, own: f.root })), "", "a calculation in a folder without links");
  });
});

test("a busy computer: every look takes long, but a plain command still passes and a key place is still caught", (t) => {
  const real = performance.now.bind(performance);
  let late = 0;
  t.mock.method(performance, "now", () => real() + (late += 60));
  const ctx = { home: "/Users/x", agentOsHome: "/Users/x/.hermes-agent-os", cwd: "/Users/x/p", ownDir: "/Users/x/p" };
  assert.equal(secretPlace("terminal", { command: "ls -la src && cat package.json" }, ctx), "");
  assert.equal(secretPlace("terminal", { command: "cat ~/.ssh/id_rsa" }, ctx), "~/.ssh");
});
