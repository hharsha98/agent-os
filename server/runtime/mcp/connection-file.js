// "Programs on this Mac": the private file a program on this computer reads to find Agent OS and to get in.
//
// When the person turns the switch on and the server is listening, this writes <data folder>/mcp-connection.json:
//   { version: 1, url: "http://127.0.0.1:<real port>/mcp", key: "aos_local_...", pid, startedAt }
// The stdio program (./stdio.mjs) reads it for every request, so a restart of the app (new port, new key) is followed
// without the client doing anything.
//
// What keeps this safe:
//   - the key is made here, from 32 random bytes, and is NEW every time the file is written. Only its SHA-256 is kept in
//     memory and handed to ../mcp-access.js, which accepts it only while the switch is on. It is never logged and never
//     part of a status answer;
//   - the file is written next to its final place and renamed over it in one step, with mode 0600 (only this account),
//     so nobody ever reads half a file or a file with open permissions. A symbolic link at that path is never followed
//     or replaced: the write is refused and the status says so;
//   - after writing, the data folder and the file are checked again. If either can be read by others, or the folder
//     belongs to someone else, the file is deleted again and the status says why. The key must not stay where it can leak;
//   - the file is removed on a normal quit and when the switch goes off, but only if it is still OURS (it holds the
//     key whose hash we kept). A file written by another copy of Agent OS is left alone.
import crypto from "node:crypto";
import { promises as fs, unlinkSync, readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { isLocalMode } from "../local-session.js";
import { getMcpAccessStatus, setLocalKeyHash } from "../mcp-access.js";
import { ensureRuntimeStore, runtimePaths } from "../store.js";

export const CONNECTION_FILE_NAME = "mcp-connection.json";
export const LOCAL_KEY_PREFIX = "aos_local_";
const MAX_FILE_BYTES = 8192;

export function connectionFilePath() {
  return path.join(runtimePaths().root, CONNECTION_FILE_NAME);
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function newLocalKey() {
  return LOCAL_KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
}

export function connectionUrl(port) {
  return `http://127.0.0.1:${port}/mcp`;
}

export const PROBLEMS = {
  folderNotMine: "Another account owns the Agent OS data folder, so no key was written. Use a data folder of your own.",
  folderOpen: "Other accounts can read the Agent OS data folder, so no key was written. Make the folder private (only you) and turn the switch off and on again.",
  fileOpen: "Other accounts could read the connection file, so it was deleted. Make the Agent OS data folder private (only you) and turn the switch off and on again.",
  notPlain: "Something that is not a plain file is where the connection file goes, so no key was written. Remove it and turn the switch off and on again.",
  couldNotWrite: "The connection file could not be written, so programs cannot connect."
};

// What is wrong with the folder or the file, in a plain sentence, or null when both are private. `uid` is the account
// that runs this server (null where there are no such numbers: Windows keeps its own file rights).
export function describePrivacyProblem({ folderStat, fileStat, uid, platform = process.platform }) {
  if (platform === "win32") return null;
  if (folderStat) {
    if (uid !== null && uid !== undefined && folderStat.uid !== uid) return PROBLEMS.folderNotMine;
    if ((folderStat.mode & 0o077) !== 0) return PROBLEMS.folderOpen;
  }
  if (fileStat && (fileStat.mode & 0o077) !== 0) return PROBLEMS.fileOpen;
  return null;
}

// -> the connection file's settings for the running server. `getPort` is a function: with PORT=0 the real port is known late.
// `prepareRoot` makes the data folder (private, if it can); tests pass a stand-in to keep a folder as it is.
export function createConnectionFile({
  getPort,
  prepareRoot = ensureRuntimeStore,
  getuid = typeof process.getuid === "function" ? () => process.getuid() : () => null,
  platform = process.platform,
  now = () => new Date()
} = {}) {
  // The hash of the key in the file we wrote, or null. The key itself is not kept here.
  let ownHash = null;
  let problem = null;
  let startedAt = null;
  let chain = Promise.resolve();

  // One change at a time, so a quick on-off-on cannot leave a file nobody owns.
  const inTurn = (work) => {
    const turn = chain.then(work, work);
    chain = turn.catch(() => {});
    return turn;
  };

  const status = () => ({ ok: problem === null, problem });

  async function readOurs(file) {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  const isOurs = (parsed) => ownHash !== null && typeof parsed?.key === "string" && sha256Hex(parsed.key) === ownHash;

  async function removeOurs() {
    const file = connectionFilePath();
    const parsed = await readOurs(file);
    if (isOurs(parsed)) await fs.unlink(file).catch(() => {});
  }

  function forget() {
    ownHash = null;
    startedAt = null;
    setLocalKeyHash(null);
  }

  async function giveUp(text) {
    await removeOurs();
    forget();
    problem = text;
  }

  async function write(port) {
    let root;
    try {
      await prepareRoot();
      root = runtimePaths().root;
    } catch {
      await giveUp(PROBLEMS.couldNotWrite);
      return;
    }
    const uid = getuid();
    // 1. The folder first: the key must never be written into a folder others can read.
    let beforeProblem = null;
    try {
      beforeProblem = describePrivacyProblem({ folderStat: await fs.stat(root), fileStat: null, uid, platform });
    } catch {
      beforeProblem = PROBLEMS.couldNotWrite;
    }
    if (beforeProblem) {
      await giveUp(beforeProblem);
      return;
    }
    // 2. A link or a folder in the way is never followed, replaced or removed.
    const file = connectionFilePath();
    try {
      const there = await fs.lstat(file);
      if (!there.isFile()) {
        await giveUp(PROBLEMS.notPlain);
        return;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        await giveUp(PROBLEMS.couldNotWrite);
        return;
      }
    }
    // Already written by us for this port: nothing to do (and no needless new key).
    const current = await readOurs(file);
    if (isOurs(current) && current.url === connectionUrl(port) && current.pid === process.pid) {
      problem = null;
      return;
    }
    // 3. A new key, written beside the file and renamed over it.
    const key = newLocalKey();
    const hash = sha256Hex(key);
    startedAt = startedAt || now().toISOString();
    const text = `${JSON.stringify({ version: 1, url: connectionUrl(port), key, pid: process.pid, startedAt }, null, 2)}\n`;
    const temp = path.join(root, `.${CONNECTION_FILE_NAME}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
    try {
      // "wx": must not exist yet, and a link at that name is never followed.
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        await handle.writeFile(text, "utf8");
        if (platform !== "win32") await handle.chmod(0o600);
      } finally {
        await handle.close();
      }
      // The key counts from the moment the file shows it.
      setLocalKeyHash(hash);
      await fs.rename(temp, file);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => {});
      await giveUp(PROBLEMS.couldNotWrite);
      return;
    }
    ownHash = hash;
    // 4. Look again: if anything can be read by others, the key must not stay.
    let afterProblem = null;
    try {
      afterProblem = describePrivacyProblem({ folderStat: await fs.stat(root), fileStat: await fs.lstat(file), uid, platform });
    } catch {
      afterProblem = PROBLEMS.couldNotWrite;
    }
    if (afterProblem) {
      await giveUp(afterProblem);
      return;
    }
    problem = null;
  }

  return {
    status,
    // Brings the file in line with the switch, the mode and the port: written when all three say yes, removed otherwise.
    sync() {
      return inTurn(async () => {
        const access = await getMcpAccessStatus();
        if (!access.localConnect || !isLocalMode()) {
          await removeOurs();
          forget();
          problem = null;
          return status();
        }
        const port = Number(getPort());
        // Not listening yet: nothing to point at. The server calls sync() again once it listens.
        if (!Number.isInteger(port) || port <= 0 || port > 65535) return status();
        await write(port);
        return status();
      });
    },
    // A normal quit: take the file away, but only ours.
    remove() {
      return inTurn(async () => {
        await removeOurs();
        forget();
        problem = null;
      });
    },
    // For the last moment of the process, where nothing can wait.
    removeSync() {
      try {
        const file = connectionFilePath();
        if (ownHash === null || !lstatSync(file).isFile()) return;
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (isOurs(parsed)) unlinkSync(file);
      } catch {
        // best effort
      }
    }
  };
}
