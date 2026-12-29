// Where the screen program (cua-driver) is that Hermes installed. OpenClaw gets the screen through the same program, so
// nothing new is installed and macOS already allows it. Only a fixed place is looked at, under the home folder:
//   ~/.hermes/tools/cua-driver-<version>-darwin-<arch>/CuaDriver.app/Contents/MacOS/cua-driver
// macOS only. The path is never built from anything a task wrote.
import { lstatSync, readdirSync } from "node:fs";
import { accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";

export const MIN_DRIVER_VERSION = "0.82.0";

const numbers = (version) => version.split(".").map(Number);
// Compared as numbers, not text: 0.100.0 is newer than 0.82.1.
export function compareVersions(a, b) {
  const x = numbers(a);
  const y = numbers(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

// -> { command, version } | null. `arch` is for tests.
export function findScreenDriver({ home = os.homedir(), platform = process.platform, arch = process.arch } = {}) {
  if (platform !== "darwin") return null;
  const tools = path.join(home, ".hermes", "tools");
  let names;
  try {
    names = readdirSync(tools);
  } catch {
    return null;
  }
  const pattern = new RegExp(`^cua-driver-(\\d+\\.\\d+\\.\\d+)-darwin-${arch}$`);
  const found = [];
  for (const name of names) {
    const match = pattern.exec(name);
    if (match && compareVersions(match[1], MIN_DRIVER_VERSION) >= 0) found.push({ version: match[1], name });
  }
  found.sort((a, b) => compareVersions(b.version, a.version));
  for (const { version, name } of found) {
    const command = path.join(tools, name, "CuaDriver.app", "Contents", "MacOS", "cua-driver");
    try {
      if (!lstatSync(command).isFile()) continue; // a link or a folder is not used
      accessSync(command, constants.X_OK);
      return { command, version };
    } catch {
      // not there or not runnable: try the next older one
    }
  }
  return null;
}
