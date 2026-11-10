// The connected-apps key and switch (server/runtime/mcp-access.js): the key's shape, that only its hash is
// kept, that a new key replaces the old one at once, that revoking also turns the start switch off, and that
// no status answer ever carries the hash or the key. Every test uses its own temp AGENT_OS_HOME.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import crypto from "node:crypto";

import { createMcpKey, getMcpAccessStatus, revokeMcpKey, setMcpAllowStart, verifyMcpKey } from "../server/runtime/mcp-access.js";
import { runtimePaths } from "../server/runtime/store.js";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-mcp-access-"));
  const previous = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (previous === undefined) delete process.env.AGENT_OS_HOME;
    else process.env.AGENT_OS_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

async function allFileTexts(dir) {
  const texts = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) texts.push(...(await allFileTexts(full)));
    else texts.push(await readFile(full, "utf8"));
  }
  return texts;
}

test("a fresh install has no key and the start switch is off", async () => {
  await withHome(async () => {
    assert.deepEqual(await getMcpAccessStatus(), { keySet: false, keyCreatedAt: null, allowStart: false });
    assert.equal(await verifyMcpKey("aos_mcp_anything-at-all-here"), false);
  });
});

test("a new key has the documented shape and is returned only by createMcpKey", async () => {
  await withHome(async () => {
    const made = await createMcpKey();
    assert.match(made.key, /^aos_mcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.keySet, true);
    assert.ok(Date.parse(made.keyCreatedAt) > 0);
    const status = await getMcpAccessStatus();
    assert.deepEqual(Object.keys(status).sort(), ["allowStart", "keyCreatedAt", "keySet"]);
    assert.equal(JSON.stringify(status).includes(made.key), false);
  });
});

test("the config file holds only the hash: the key text is nowhere in the config folder", async () => {
  await withHome(async (home) => {
    const { key } = await createMcpKey();
    const file = JSON.parse(await readFile(path.join(runtimePaths().config, "mcp-access.json"), "utf8"));
    assert.equal(file.keyHash, crypto.createHash("sha256").update(key).digest("hex"));
    assert.match(file.keyHash, /^[0-9a-f]{64}$/);
    for (const text of await allFileTexts(home)) assert.equal(text.includes(key), false);
  });
});

test("verifyMcpKey accepts the key and refuses anything else", async () => {
  await withHome(async () => {
    const { key } = await createMcpKey();
    assert.equal(await verifyMcpKey(key), true);
    assert.equal(await verifyMcpKey(`${key}x`), false);
    assert.equal(await verifyMcpKey(key.slice(0, -1)), false);
    assert.equal(await verifyMcpKey(""), false);
    assert.equal(await verifyMcpKey("short"), false);
    assert.equal(await verifyMcpKey("x".repeat(201)), false);
    assert.equal(await verifyMcpKey(undefined), false);
    assert.equal(await verifyMcpKey(12345678), false);
    assert.equal(await verifyMcpKey(["a", "b"]), false);
  });
});

test("a new key replaces the old one at once", async () => {
  await withHome(async () => {
    const first = await createMcpKey();
    const second = await createMcpKey();
    assert.notEqual(first.key, second.key);
    assert.equal(await verifyMcpKey(first.key), false);
    assert.equal(await verifyMcpKey(second.key), true);
  });
});

test("revoking clears the key and turns the start switch off", async () => {
  await withHome(async () => {
    const { key } = await createMcpKey();
    await setMcpAllowStart(true);
    assert.equal((await getMcpAccessStatus()).allowStart, true);
    const status = await revokeMcpKey();
    assert.deepEqual(status, { keySet: false, keyCreatedAt: null, allowStart: false });
    assert.equal(await verifyMcpKey(key), false);
    // A key made later starts from "read only" again.
    await createMcpKey();
    assert.equal((await getMcpAccessStatus()).allowStart, false);
  });
});

test("the start switch takes only a real true or false", async () => {
  await withHome(async () => {
    await createMcpKey();
    assert.equal((await setMcpAllowStart(true)).allowStart, true);
    assert.equal((await setMcpAllowStart(false)).allowStart, false);
    for (const bad of ["true", 1, 0, null, undefined, {}, []]) {
      await assert.rejects(() => setMcpAllowStart(bad), /on must be true or false/);
    }
    assert.equal((await getMcpAccessStatus()).allowStart, false);
  });
});

test("a slow switch change can never bring back a revoked key", async () => {
  // Started at the same moment, in both orders: afterwards there is no key, the switch is off, and the old key fails.
  for (const order of ["switch first", "revoke first"]) {
    await withHome(async () => {
      const { key } = await createMcpKey();
      const work = order === "switch first" ? [setMcpAllowStart(true), revokeMcpKey()] : [revokeMcpKey(), setMcpAllowStart(true)];
      await Promise.all(work);
      assert.deepEqual(await getMcpAccessStatus(), { keySet: false, keyCreatedAt: null, allowStart: false }, order);
      assert.equal(await verifyMcpKey(key), false, order);
      const file = JSON.parse(await readFile(path.join(runtimePaths().config, "mcp-access.json"), "utf8"));
      assert.equal(file.keyHash, null, order);
      assert.equal(file.allowStart, false, order);
    });
  }
});

test("many changes at once end in a state that matches the last one asked", async () => {
  await withHome(async () => {
    const { key } = await createMcpKey();
    const results = await Promise.all([setMcpAllowStart(true), setMcpAllowStart(false), setMcpAllowStart(true), createMcpKey()]);
    const replacement = results[3].key;
    assert.equal(await verifyMcpKey(key), false);
    assert.equal(await verifyMcpKey(replacement), true);
    assert.equal((await getMcpAccessStatus()).allowStart, true);
  });
});

test("replacing the key keeps the switch where the person left it", async () => {
  await withHome(async () => {
    await createMcpKey();
    await setMcpAllowStart(true);
    await createMcpKey();
    assert.equal((await getMcpAccessStatus()).allowStart, true);
  });
});
