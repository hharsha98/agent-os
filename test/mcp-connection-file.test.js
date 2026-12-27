// "Programs on this Mac": the private connection file (server/runtime/mcp/connection-file.js). Mode and owner checks,
// a link in the way, a new key at every start, the key dead when the switch goes off, and only our own file removed.
// Every test uses its own temp AGENT_OS_HOME. Nothing real is started or touched.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CONNECTION_FILE_NAME,
  PROBLEMS,
  connectionFilePath,
  createConnectionFile,
  describePrivacyProblem,
  newLocalKey
} from "../server/runtime/mcp/connection-file.js";
import { createMcpKey, getMcpAccessStatus, setLocalKeyHash, setMcpLocalConnect, verifyMcpKey } from "../server/runtime/mcp-access.js";

const posixSkip = { skip: process.platform === "win32" ? "file modes are POSIX-only" : false };
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

async function withHome(fn, extraEnv = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-conn-"));
  const names = ["AGENT_OS_HOME", "HERMES_AGENT_OS_REQUIRE_AUTH", "HERMES_AGENT_OS_PUBLIC_MODE", "DEMO_PUBLIC", "HERMES_AGENT_OS_DEMO_PUBLIC"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.AGENT_OS_HOME = home;
  for (const [name, value] of Object.entries(extraEnv)) process.env[name] = value;
  try {
    return await fn(home);
  } finally {
    setLocalKeyHash(null);
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

const filesIn = async (dir) => (await readdir(dir)).sort();
const readFileJson = async () => JSON.parse(await readFile(connectionFilePath(), "utf8"));
const exists = (file) => stat(file).then(() => true, () => false);

test("a new key looks like aos_local_ plus 32 random bytes, and is never the same twice", () => {
  const keys = new Set(Array.from({ length: 20 }, newLocalKey));
  assert.equal(keys.size, 20);
  for (const key of keys) assert.match(key, /^aos_local_[A-Za-z0-9_-]{43}$/);
});

test("with the switch off nothing is written, and the status is fine", posixSkip, async () => {
  await withHome(async () => {
    const file = createConnectionFile({ getPort: () => 4321 });
    assert.deepEqual(await file.sync(), { ok: true, problem: null });
    assert.equal(await exists(connectionFilePath()), false);
  });
});

test("with the switch on and the server listening: the file has the documented shape, mode 0600 and a key that works", posixSkip, async () => {
  await withHome(async (home) => {
    await setMcpLocalConnect(true);
    const file = createConnectionFile({ getPort: () => 4321 });
    assert.deepEqual(await file.sync(), { ok: true, problem: null });
    assert.equal(connectionFilePath(), path.join(home, CONNECTION_FILE_NAME));
    const written = await readFileJson();
    assert.deepEqual(Object.keys(written).sort(), ["key", "pid", "startedAt", "url", "version"]);
    assert.equal(written.version, 1);
    assert.equal(written.url, "http://127.0.0.1:4321/mcp");
    assert.match(written.key, /^aos_local_[A-Za-z0-9_-]{43}$/);
    assert.equal(written.pid, process.pid);
    assert.ok(Date.parse(written.startedAt) > 0);
    assert.equal((await stat(connectionFilePath())).mode & 0o777, 0o600);
    assert.equal(await verifyMcpKey(written.key), true);
    // No temp file is left beside it.
    assert.deepEqual((await filesIn(home)).filter((name) => name.endsWith(".tmp")), []);
  });
});

test("the key is nowhere else: not in the config folder, not in any status answer", posixSkip, async () => {
  await withHome(async (home) => {
    await setMcpLocalConnect(true);
    const file = createConnectionFile({ getPort: () => 4321 });
    const status = await file.sync();
    const { key } = await readFileJson();
    assert.equal(JSON.stringify(status).includes(key), false);
    assert.equal(JSON.stringify(await getMcpAccessStatus()).includes(key), false);
    for (const name of await readdir(path.join(home, "config"))) {
      assert.equal((await readFile(path.join(home, "config", name), "utf8")).includes(key), false, name);
    }
  });
});

test("the key is new at every start of the server, and the old one stops working", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    await createConnectionFile({ getPort: () => 4321 }).sync();
    const first = (await readFileJson()).key;
    assert.equal(await verifyMcpKey(first), true);
    // "Start again": a new manager, as a new server process would have.
    await createConnectionFile({ getPort: () => 5555 }).sync();
    const second = await readFileJson();
    assert.notEqual(second.key, first);
    assert.equal(second.url, "http://127.0.0.1:5555/mcp");
    assert.equal(await verifyMcpKey(first), false);
    assert.equal(await verifyMcpKey(second.key), true);
  });
});

test("asking again with nothing changed keeps the same key (no needless new one)", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const file = createConnectionFile({ getPort: () => 4321 });
    await file.sync();
    const first = (await readFileJson()).key;
    await file.sync();
    await file.sync();
    assert.equal((await readFileJson()).key, first);
  });
});

test("the key is dead the moment the switch goes off, and the file goes away", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const file = createConnectionFile({ getPort: () => 4321 });
    await file.sync();
    const { key } = await readFileJson();
    await setMcpLocalConnect(false);
    // Even before the file is taken away, the key no longer counts.
    assert.equal(await verifyMcpKey(key), false);
    await file.sync();
    assert.equal(await exists(connectionFilePath()), false);
    // And turned on again, it is a different key.
    await setMcpLocalConnect(true);
    await file.sync();
    const again = (await readFileJson()).key;
    assert.notEqual(again, key);
    assert.equal(await verifyMcpKey(key), false);
    assert.equal(await verifyMcpKey(again), true);
  });
});

test("nothing is written while the server does not listen yet", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    for (const port of [0, undefined, NaN, -5, 70000]) {
      await createConnectionFile({ getPort: () => port }).sync();
      assert.equal(await exists(connectionFilePath()), false, String(port));
    }
  });
});

test("outside local mode nothing is written", posixSkip, async () => {
  await withHome(
    async () => {
      await setMcpLocalConnect(true);
      await createConnectionFile({ getPort: () => 4321 }).sync();
      assert.equal(await exists(connectionFilePath()), false);
    },
    { DEMO_PUBLIC: "1" }
  );
});

test("a normal quit removes the file and the key, but only if the file is still ours", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const mine = createConnectionFile({ getPort: () => 4321 });
    await mine.sync();
    const { key } = await readFileJson();
    await mine.remove();
    assert.equal(await exists(connectionFilePath()), false);
    assert.equal(await verifyMcpKey(key), false);
    // Another copy of Agent OS wrote its own file meanwhile: ours must not remove it.
    await mine.sync();
    const theirs = { version: 1, url: "http://127.0.0.1:9999/mcp", key: newLocalKey(), pid: 1, startedAt: new Date().toISOString() };
    await writeFile(connectionFilePath(), JSON.stringify(theirs), { mode: 0o600 });
    await mine.remove();
    assert.deepEqual(await readFileJson(), theirs);
  });
});

test("removeSync (the last moment of the process) also only removes our own file", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const mine = createConnectionFile({ getPort: () => 4321 });
    await mine.sync();
    mine.removeSync();
    assert.equal(await exists(connectionFilePath()), false);
    const theirs = { version: 1, url: "http://127.0.0.1:9999/mcp", key: newLocalKey(), pid: 1, startedAt: "x" };
    await writeFile(connectionFilePath(), JSON.stringify(theirs), { mode: 0o600 });
    mine.removeSync();
    assert.deepEqual(await readFileJson(), theirs);
  });
});

test("a symbolic link at the file's path is never followed or replaced", posixSkip, async () => {
  await withHome(async (home) => {
    await setMcpLocalConnect(true);
    const target = path.join(home, "somewhere-else.txt");
    await writeFile(target, "precious\n");
    await symlink(target, connectionFilePath());
    const file = createConnectionFile({ getPort: () => 4321 });
    const status = await file.sync();
    assert.equal(status.ok, false);
    assert.equal(status.problem, PROBLEMS.notPlain);
    assert.equal(await readFile(target, "utf8"), "precious\n", "the link's target was not written through");
    assert.equal((await lstat(connectionFilePath())).isSymbolicLink(), true, "the link itself is still there");
    // And nothing opens for it: no key is accepted.
    assert.equal(await verifyMcpKey(newLocalKey()), false);
  });
});

test("a folder where the file should be is refused too", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    await mkdir(connectionFilePath());
    const status = await createConnectionFile({ getPort: () => 4321 }).sync();
    assert.equal(status.ok, false);
    assert.equal(status.problem, PROBLEMS.notPlain);
  });
});

test("a data folder others can read: no key is left there, and the status says so", posixSkip, async () => {
  await withHome(async (home) => {
    await setMcpLocalConnect(true);
    await chmod(home, 0o755);
    // A stand-in that leaves the folder as it is (the real one would make it private for us).
    const file = createConnectionFile({ getPort: () => 4321, prepareRoot: async () => {} });
    const status = await file.sync();
    assert.deepEqual(status, { ok: false, problem: PROBLEMS.folderOpen });
    assert.equal(await exists(connectionFilePath()), false);
    assert.deepEqual((await filesIn(home)).filter((name) => name.startsWith(".mcp-connection")), []);
    // Fixed, it works (and the problem goes away).
    await chmod(home, 0o700);
    assert.deepEqual(await file.sync(), { ok: true, problem: null });
    assert.equal(await exists(connectionFilePath()), true);
  });
});

test("the real folder preparation makes an open folder private before anything is written", posixSkip, async () => {
  await withHome(async (home) => {
    await setMcpLocalConnect(true);
    await chmod(home, 0o755);
    const status = await createConnectionFile({ getPort: () => 4321 }).sync();
    assert.deepEqual(status, { ok: true, problem: null });
    assert.equal((await stat(home)).mode & 0o077, 0);
  });
});

test("a data folder that another account owns is refused", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const me = process.getuid();
    const file = createConnectionFile({ getPort: () => 4321, getuid: () => me + 1 });
    const status = await file.sync();
    assert.deepEqual(status, { ok: false, problem: PROBLEMS.folderNotMine });
    assert.equal(await exists(connectionFilePath()), false);
    assert.equal(await verifyMcpKey(newLocalKey()), false);
  });
});

test("describePrivacyProblem: owner, folder mode and file mode, and nothing to check on Windows", () => {
  const ok = { mode: 0o40700, uid: 501 };
  const open = { mode: 0o40755, uid: 501 };
  assert.equal(describePrivacyProblem({ folderStat: ok, fileStat: { mode: 0o100600, uid: 501 }, uid: 501, platform: "darwin" }), null);
  assert.equal(describePrivacyProblem({ folderStat: open, fileStat: null, uid: 501, platform: "darwin" }), PROBLEMS.folderOpen);
  assert.equal(describePrivacyProblem({ folderStat: ok, fileStat: null, uid: 502, platform: "linux" }), PROBLEMS.folderNotMine);
  for (const mode of [0o100640, 0o100604, 0o100644, 0o100660, 0o100666]) {
    assert.equal(describePrivacyProblem({ folderStat: ok, fileStat: { mode, uid: 501 }, uid: 501, platform: "darwin" }), PROBLEMS.fileOpen, mode.toString(8));
  }
  assert.equal(describePrivacyProblem({ folderStat: open, fileStat: { mode: 0o100666, uid: 1 }, uid: 501, platform: "win32" }), null);
});

test("quick changes one after another end in a file that matches the last one", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const file = createConnectionFile({ getPort: () => 4321 });
    await Promise.all([file.sync(), file.remove(), file.sync(), file.sync()]);
    const written = await readFileJson();
    assert.equal(await verifyMcpKey(written.key), true);
    await Promise.all([file.sync(), file.remove()]);
    assert.equal(await exists(connectionFilePath()), false);
  });
});

test("the HTTP key and the local key never share a file or a hash", posixSkip, async () => {
  await withHome(async () => {
    await setMcpLocalConnect(true);
    const { key: httpKey } = await createMcpKey();
    await createConnectionFile({ getPort: () => 4321 }).sync();
    const { key } = await readFileJson();
    assert.notEqual(sha(httpKey), sha(key));
    assert.equal(await verifyMcpKey(httpKey), true);
    assert.equal(await verifyMcpKey(key), true);
  });
});
