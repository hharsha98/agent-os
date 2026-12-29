// findScreenDriver: where the screen program that Hermes installed is, found in a fake home folder only.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { findScreenDriver, MIN_DRIVER_VERSION } from "../server/runtime/agents/openclaw-screen.js";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-os-screen-home-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
async function install(home, version, { arch = "arm64", mode = 0o755, platform = "darwin" } = {}) {
  const dir = path.join(home, ".hermes", "tools", `cua-driver-${version}-${platform}-${arch}`, "CuaDriver.app", "Contents", "MacOS");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "cua-driver");
  await writeFile(file, "#!/bin/sh\n");
  await chmod(file, mode);
  return file;
}

test("the minimum version is 0.82.0", () => assert.equal(MIN_DRIVER_VERSION, "0.82.0"));

test("the highest version wins, compared as numbers (0.100.0 beats 0.82.1)", async () => {
  await withHome(async (home) => {
    await install(home, "0.21.0");
    await install(home, "0.82.1");
    const found = await install(home, "0.100.0");
    assert.deepEqual(findScreenDriver({ home, platform: "darwin", arch: "arm64" }), { command: found, version: "0.100.0" });
  });
});

test("a version below 0.82.0, another system's arch, a missing or non-executable file: null", async () => {
  await withHome(async (home) => {
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }), null, "nothing installed");
    await install(home, "0.52.0");
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }), null, "too old");
    await install(home, "0.90.0", { arch: "x64" });
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }), null, "another arch");
    await install(home, "0.91.0", { mode: 0o644 });
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }), null, "not executable");
  });
});

test("a folder that is not a regular file, and odd folder names, are skipped", async () => {
  await withHome(async (home) => {
    const dir = path.join(home, ".hermes", "tools", "cua-driver-0.90.0-darwin-arm64", "CuaDriver.app", "Contents", "MacOS");
    await mkdir(path.join(dir, "cua-driver"), { recursive: true }); // a folder, not a file
    await mkdir(path.join(home, ".hermes", "tools", "cua-driver-latest-darwin-arm64"), { recursive: true });
    await mkdir(path.join(home, ".hermes", "tools", "cua-driver-0.95.0-beta-darwin-arm64"), { recursive: true });
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }), null);
    const real = await install(home, "0.83.0");
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }).command, real);
  });
});

test("a link instead of a regular file is not used, and other systems get null", async () => {
  await withHome(async (home) => {
    const real = await install(home, "0.85.0");
    await install(home, "0.86.0");
    const linkDir = path.join(home, ".hermes", "tools", "cua-driver-0.86.0-darwin-arm64", "CuaDriver.app", "Contents", "MacOS");
    await rm(path.join(linkDir, "cua-driver"));
    await symlink(real, path.join(linkDir, "cua-driver"));
    assert.equal(findScreenDriver({ home, platform: "darwin", arch: "arm64" }).version, "0.85.0");
    assert.equal(findScreenDriver({ home, platform: "linux", arch: "arm64" }), null);
    assert.equal(findScreenDriver({ home: "/nonexistent-agent-os-home", platform: "darwin", arch: "arm64" }), null);
  });
});
