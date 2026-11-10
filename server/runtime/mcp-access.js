// What a connected app (the /mcp endpoint, server/runtime/mcp/server.js) needs to be let in: one key and
// one switch. Saved in <config>/mcp-access.json like the execution gate's setting.
//
// The key is shown to the person ONCE, when it is made. Only its SHA-256 is kept (a key is 256 random bits,
// so a plain hash is enough: there is nothing to guess), so even someone who reads this file cannot use it
// to get in. The key is never logged, never written anywhere else and never part of any status answer.
//
// The switch ("Let connected apps start runs") is off until the person turns it on, and it goes back off
// when the key is revoked. Neither the key nor the switch can change the safety level.
import crypto from "node:crypto";
import { readJson, runtimePaths, writeJson } from "./store.js";

const CONFIG_FILE = "mcp-access.json";
const KEY_PREFIX = "aos_mcp_";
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
    allowStart: keyHash ? config.allowStart === true : false
  };
}

async function save(config) {
  await writeJson(configPath(), { ...config, updatedAt: new Date().toISOString() });
}

function publicStatus(config) {
  return { keySet: config.keyHash !== null, keyCreatedAt: config.keyCreatedAt, allowStart: config.allowStart };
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
    return { key, ...publicStatus(next) };
  });
}

// No key means no way in, so the start switch goes off too: a later key starts from "read only".
export function revokeMcpKey() {
  return inTurn(async () => {
    const next = { keyHash: null, keyCreatedAt: null, allowStart: false };
    await save(next);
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
    // With no key there is nothing for the switch to belong to, so it stays off.
    const next = { ...config, allowStart: on && config.keyHash !== null };
    await save(next);
    return publicStatus(next);
  });
}

// Compares hashes, not keys, so the comparison takes the same time whatever the input is.
export async function verifyMcpKey(presented) {
  if (typeof presented !== "string" || presented.length < MIN_PRESENTED || presented.length > MAX_PRESENTED) return false;
  const { keyHash } = await readConfig();
  if (!keyHash) return false;
  const wanted = Buffer.from(keyHash, "hex");
  const given = sha256(presented);
  return wanted.length === given.length && crypto.timingSafeEqual(wanted, given);
}
