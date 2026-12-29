// What a connected app (the /mcp endpoint, server/runtime/mcp/server.js) needs to be let in: one key and
// one switch. Saved in <config>/mcp-access.json like the execution gate's setting.
//
// The key is shown to the person ONCE, when it is made. Only its SHA-256 is kept (a key is 256 random bits,
// so a plain hash is enough: there is nothing to guess), so even someone who reads this file cannot use it
// to get in. The key is never logged, never written anywhere else and never part of any status answer.
//
// The switch ("Let connected apps start runs and ask for tasks") is off until the person turns it on, and it goes back off
// when the key is revoked (and no other way in is on). Neither the key nor the switch can change the safety level.
//
// There is a second way in, "Programs on this Mac" (localConnect, see ./mcp/connection-file.js and ./mcp/stdio.mjs):
// a switch, and a key that is made fresh at every start of the server and lives only in memory (as a hash) and in a
// private file. That key counts ONLY while the switch is on. The start switch belongs to "a key or the local way in".
import crypto from "node:crypto";
import { readJson, runtimePaths, writeJson } from "./store.js";
import { switchKeyYesOff } from "./tasks/key-yes.js";

const CONFIG_FILE = "mcp-access.json";
const KEY_PREFIX = "aos_mcp_";
// The key of the local connection file lives in connection-file.js; only its SHA-256 is handed over, and only here.
let localKeyHash = null;
const MIN_PRESENTED = 8;
const MAX_PRESENTED = 200;

function configPath() {
  return `${runtimePaths().config}/${CONFIG_FILE}`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest();
}

// What is on disk, cleaned: a hash only counts when it is exactly 64 hex characters.
async function readConfig() {
  const raw = await readJson(configPath(), {});
  const config = raw && typeof raw === "object" ? raw : {};
  const keyHash = typeof config.keyHash === "string" && /^[0-9a-f]{64}$/.test(config.keyHash) ? config.keyHash : null;
  return {
    keyHash,
    keyCreatedAt: keyHash && typeof config.keyCreatedAt === "string" ? config.keyCreatedAt : null,
    localConnect: config.localConnect === true,
    // true once the person (or the plug-in on a new computer) has decided; a server the plug-in starts never overrules it.
    localConnectChosen: config.localConnectChosen === true,
    allowStart: keyHash || config.localConnect === true ? config.allowStart === true : false,
    // When Agent OS switched "let connected apps start" off by itself because it had not closed normally (tasks/clean-stop.js).
    // It stays until the person turns the switch on again.
    notCleanAt: typeof config.notCleanAt === "string" && config.notCleanAt ? config.notCleanAt : null
  };
}

async function save(config) {
  await writeJson(configPath(), { ...config, updatedAt: new Date().toISOString() });
}

export async function localConnectIsUndecided() {
  const raw = await readJson(configPath(), null);
  return !raw || typeof raw !== "object" || Object.keys(raw).length === 0;
}

function publicStatus(config) {
  return {
    keySet: config.keyHash !== null,
    keyCreatedAt: config.keyCreatedAt,
    allowStart: config.allowStart,
    localConnect: config.localConnect,
    // Only present when it is true, so the status of a normal start has the shape it always had.
    ...(config.notCleanAt ? { notCleanStop: true } : {})
  };
}

export async function getMcpAccessStatus() {
  return publicStatus(await readConfig());
}

// Every write runs one after another, and each reads the file again inside its turn. Without that, a slow
// "allow starting" could read the file, wait while the key is revoked, and then write the revoked key's hash back.
let writeChain = Promise.resolve();
function inTurn(work) {
  const turn = writeChain.then(work, work);
  writeChain = turn.catch(() => {});
  return turn;
}

// Makes a new key and returns it. This is the only time it exists in readable form. A key made before
// stops working at once, because only the newest hash is kept.
export function createMcpKey() {
  return inTurn(async () => {
    const key = KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
    const config = await readConfig();
    const next = { ...config, keyHash: sha256(key).toString("hex"), keyCreatedAt: new Date().toISOString() };
    await save(next);
    // "Start tasks from apps with my key without asking" was said for the old key: a new key starts from "ask" again.
    await switchKeyYesOff();
    return { key, ...publicStatus(next) };
  });
}

// No key and no local way in means no way in, so the start switch goes off too: a later key starts from "read only".
// If "Programs on this Mac" is on, that way in still exists and the switch stays where the person left it.
export function revokeMcpKey() {
  return inTurn(async () => {
    const config = await readConfig();
    const next = { ...config, keyHash: null, keyCreatedAt: null, allowStart: config.localConnect && config.allowStart };
    await save(next);
    await switchKeyYesOff();
    return publicStatus(next);
  });
}

export function setMcpAllowStart(on) {
  if (typeof on !== "boolean") {
    const error = new Error("on must be true or false");
    error.status = 400;
    return Promise.reject(error);
  }
  return inTurn(async () => {
    const config = await readConfig();
    // With no key and no local way in there is nothing for the switch to belong to, so it stays off.
    const allowed = on && (config.keyHash !== null || config.localConnect);
    // The person turning it on again is the answer to "Agent OS switched this off": the notice goes.
    const next = { ...config, allowStart: allowed, notCleanAt: allowed ? null : config.notCleanAt };
    await save(next);
    return publicStatus(next);
  });
}

// After a start that did not follow a normal end (tasks/clean-stop.js): "let connected apps start" goes off, and the notice that
// says why is kept until the person turns it on again.
export function dropAfterUncleanStop(at = new Date().toISOString()) {
  return inTurn(async () => {
    const config = await readConfig();
    const next = { ...config, allowStart: false, notCleanAt: at };
    await save(next);
    await switchKeyYesOff();
    return publicStatus(next);
  });
}

// "Programs on this Mac". Turning it off also takes the start switch off when no key is left to hold it up.
export function setMcpLocalConnect(on) {
  if (typeof on !== "boolean") {
    const error = new Error("on must be true or false");
    error.status = 400;
    return Promise.reject(error);
  }
  return inTurn(async () => {
    const config = await readConfig();
    const next = { ...config, localConnect: on, localConnectChosen: true, allowStart: (on || config.keyHash !== null) && config.allowStart };
    await save(next);
    return publicStatus(next);
  });
}

// connection-file.js hands over the hash of the key it just wrote (a 64-character hex text), or null when the file is gone.
export function setLocalKeyHash(hex) {
  localKeyHash = typeof hex === "string" && /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
}

function sameHash(wanted, given) {
  return wanted !== null && wanted.length === given.length && crypto.timingSafeEqual(wanted, given);
}

// Compares hashes, not keys, so the comparison takes the same time whatever the input is. The key of the local
// connection file is only good while the person's "Programs on this Mac" switch is on.
export async function verifyMcpKey(presented) {
  if (typeof presented !== "string" || presented.length < MIN_PRESENTED || presented.length > MAX_PRESENTED) return false;
  const { keyHash, localConnect } = await readConfig();
  const given = sha256(presented);
  const isKey = sameHash(keyHash ? Buffer.from(keyHash, "hex") : null, given);
  const isLocal = sameHash(localKeyHash, given);
  return isKey || (localConnect && isLocal);
}

// Is this the key of the local connection file (and the switch on)? Only that key may ask the server about itself
// ("ping" with who started it, and "open the page"). The key of "Another app with a key" may not.
export async function isLocalKey(presented) {
  if (typeof presented !== "string" || presented.length < MIN_PRESENTED || presented.length > MAX_PRESENTED) return false;
  const { localConnect } = await readConfig();
  return localConnect && sameHash(localKeyHash, sha256(presented));
}
