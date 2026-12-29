// "The Yes in the chat": after the person has allowed it ONCE in the Agent OS window, one click on "Hand over" in
// Claude Code's own question counts as their Yes for a handed task (design note
// docs/superpowers/specs/2026-12-27-yes-in-the-chat-design.md).
//
// Two pieces live here:
//   1. createChatAnswer(): the memory of which "chat keys" are allowed. A chat key (aos_chat_ + 32 random bytes) says
//      "a person pressed the button". The MCP key can still never say Yes. A chat key is made by the server, handed out
//      once, and kept only as a SHA-256 hash, in <config>/chat-answer.json (private, 0600, at most 5 keys, oldest goes).
//      A new key is NOT good yet: it waits as a "pending pairing" (memory only, 10 minutes) with a 4-digit code that
//      Claude Code's chat shows and the Agent OS window shows too. Only the window (cookie + page key, not the launch
//      token) can allow it, by sending that code back when the person presses Allow. That is the one deliberate step.
//   2. Two routers. /chat is what the Claude Code plug-in calls (local mode, MCP key needed, no browser Origin).
//      /api/chat-answer is the window's side (behind the session like every /api address).
// No key, code or task text is ever logged, and nothing here prints anything.
import crypto from "node:crypto";
import express from "express";
import { readJson, runtimePaths, writeJson } from "../store.js";
import { verifyMcpKey } from "../mcp-access.js";
import { bearerToken } from "../sessions/hooks.js";
import { TASK_ID_PATTERN } from "./store.js";
import { getTaskManager } from "./manager.js";
import { computerTaskLockBody, isComputerTaskWorking } from "./lock.js";
import { onChatPairingsDropped } from "./permission-files.js";

const CONFIG_FILE = "chat-answer.json";
const KEY_PREFIX = "aos_chat_";
export const CHAT_KEY_HEADER = "x-agent-os-chat-key";
export const MAX_KEYS = 5;
export const PENDING_MS = 10 * 60 * 1000;
export const SHOWN_MS = 10 * 60 * 1000;
const MAX_PAIRINGS = 6;
const MAX_WRONG_CODES = 5;
const MAX_SHOWN = 200;
const MIN_PRESENTED = 16;
const MAX_PRESENTED = 200;
const BODY_LIMIT = "16kb";
// How long one Yes may be held while its key waits for Allow, and how often the server looks meanwhile.
export const MAX_HOLD_SECONDS = 20;
const LOOK_MS = 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest();
}

function configPath() {
  return `${runtimePaths().config}/${CONFIG_FILE}`;
}

// What is on disk, cleaned: only entries whose hash is exactly 64 hex characters count, at most MAX_KEYS of them.
async function readKeys() {
  const raw = await readJson(configPath(), {});
  const list = raw && typeof raw === "object" && Array.isArray(raw.keys) ? raw.keys : [];
  const keys = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.hash !== "string" || !/^[0-9a-f]{64}$/.test(entry.hash)) continue;
    keys.push({ hash: entry.hash, createdAt: typeof entry.createdAt === "string" ? entry.createdAt : null });
  }
  return keys.slice(-MAX_KEYS);
}

function sameHash(wanted, given) {
  return wanted instanceof Buffer && wanted.length === given.length && crypto.timingSafeEqual(wanted, given);
}

export function createChatAnswer({ now = Date.now } = {}) {
  // Every write runs one after another and reads the file again inside its turn (same idea as mcp-access.js).
  let chain = Promise.resolve();
  const inTurn = (work) => {
    const turn = chain.then(work, work);
    chain = turn.catch(() => {});
    return turn;
  };
  const save = (keys) => writeJson(configPath(), { keys, updatedAt: new Date(now()).toISOString() });

  // Memory only. After pair() returns the key, only its hash is held here.
  let pending = null; // { hash: Buffer, code: string, createdAt: number, wrong: number }
  const pairings = []; // timestamps, for the "6 in 10 minutes" limit
  const shown = new Map(); // task id -> when a chat showed it
  const listeners = new Set();

  // After a full task changed the pairings' file (permission-files.js) every pairing is dropped, the waiting one too.
  onChatPairingsDropped(() => {
    pending = null;
  });

  const pendingNow = () => {
    if (pending && now() - pending.createdAt >= PENDING_MS) pending = null;
    return pending;
  };

  // The person needs the Agent OS page now: a pairing waits for Allow, or the chat closed its question without an answer.
  // The plug-in's own server listens and brings the page forward. Nothing secret is passed.
  function pageNeeded() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // a listener that fails never breaks the caller
      }
    }
  }

  function pair() {
    const t = now();
    while (pairings.length && t - pairings[0] >= PENDING_MS) pairings.shift();
    if (pairings.length >= MAX_PAIRINGS) return { ok: false, error: "too_many" };
    pairings.push(t);
    const key = KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
    const code = String(crypto.randomInt(0, 10000)).padStart(4, "0");
    pending = { hash: sha256(key), code, createdAt: t, wrong: 0 };
    pageNeeded();
    return { ok: true, key, code };
  }

  async function status() {
    const keys = await readKeys();
    const waiting = pendingNow();
    return { allowed: keys.length, pending: waiting ? { code: waiting.code } : null };
  }

  // The person pressed Allow in the window, which sends the code it showed. The pending key becomes an allowed one.
  function allow(code) {
    return inTurn(async () => {
      const waiting = pendingNow();
      if (!waiting || typeof code !== "string" || !/^\d{4}$/.test(code)) return { ok: false, error: "not_waiting" };
      const same = crypto.timingSafeEqual(Buffer.from(code, "utf8"), Buffer.from(waiting.code, "utf8"));
      if (!same) {
        waiting.wrong += 1;
        if (waiting.wrong >= MAX_WRONG_CODES) pending = null;
        return { ok: false, error: "not_waiting" };
      }
      const hash = waiting.hash.toString("hex");
      pending = null;
      const keys = (await readKeys()).filter((entry) => entry.hash !== hash);
      keys.push({ hash, createdAt: new Date(now()).toISOString() });
      await save(keys.slice(-MAX_KEYS));
      return { ok: true };
    });
  }

  // "No": the waiting pairing is dropped; its key never works.
  function refuse() {
    pending = null;
  }

  // "Take it back": every allowed key and any waiting pairing are gone.
  function revokeAll() {
    return inTurn(async () => {
      pending = null;
      await save([]);
    });
  }

  // "allowed" (a Yes may be taken), "waiting" (made, not yet allowed in the window) or "unknown".
  async function checkKey(presented) {
    if (typeof presented !== "string" || presented.length < MIN_PRESENTED || presented.length > MAX_PRESENTED) return "unknown";
    const given = sha256(presented);
    // In turn with the writes: while Allow is being saved the key is no longer pending and not yet in the file, and a held
    // Yes that looked right then would hear "unknown" and give up.
    return inTurn(async () => {
      let found = false;
      for (const entry of await readKeys()) {
        if (sameHash(Buffer.from(entry.hash, "hex"), given)) found = true;
      }
      if (found) return "allowed";
      const waiting = pendingNow();
      return waiting && sameHash(waiting.hash, given) ? "waiting" : "unknown";
    });
  }

  // The chat says that it shows this question now (so the plug-in's own server need not open the page for it), or that it
  // was closed there without an answer (then the page is needed after all).
  function noteShown(taskId, on = true) {
    const t = now();
    const was = shown.delete(taskId);
    if (!on) {
      if (was) pageNeeded();
      return;
    }
    shown.set(taskId, t);
    for (const [id, when] of shown) {
      if (t - when >= SHOWN_MS || shown.size > MAX_SHOWN) shown.delete(id);
      else break; // oldest first: everything after is newer
    }
  }

  // Answered in the chat: no longer open there, and the page is not needed for it. If the task comes back as a question
  // (Hermes has no AI model yet), it counts as not shown, so the page is brought forward.
  function noteAnswered(taskId) {
    shown.delete(taskId);
  }

  function isShownInChat(taskId) {
    const when = shown.get(taskId);
    return when !== undefined && now() - when < SHOWN_MS;
  }

  function onPairingWaiting(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { pair, status, allow, refuse, revokeAll, checkKey, noteShown, noteAnswered, isShownInChat, onPairingWaiting };
}

let singleton = null;
export function getChatAnswer() {
  if (!singleton) singleton = createChatAnswer();
  return singleton;
}
export const isShownInChat = (taskId) => getChatAnswer().isShownInChat(taskId);
export const onPairingWaiting = (listener) => getChatAnswer().onPairingWaiting(listener);

// ---- /chat -------------------------------------------------------------------------------------

function sendTaskResult(res, result) {
  if (result.ok) res.json({ task: result.task });
  else if (result.error === "not_found") res.status(404).json({ error: "not_found" });
  else res.status(409).json({ error: result.error, message: result.message });
}

// Mounted in local mode only (server/index.js adds requireLocalMode), after the Host allow-list, next to /mcp.
// `verifyKey` checks the MCP key; a test may give another one.
export function createChatRouter({ manager, chat, verifyKey = verifyMcpKey } = {}) {
  const router = express.Router();
  const tasks = () => manager || getTaskManager();
  const chatState = () => chat || getChatAnswer();

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    // A browser page always names an Origin; the plug-in never does. Whatever the method, a named Origin is refused.
    if (req.get("origin") !== undefined) {
      res.status(403).json({ error: "origin_not_allowed" });
      return;
    }
    next();
  });

  router.use(async (req, res, next) => {
    try {
      const token = bearerToken(req.get("authorization"));
      if (token && (await verifyKey(token))) {
        next();
        return;
      }
      res.status(401).json({ error: "bad_key" });
    } catch (error) {
      next(error);
    }
  });

  // A path with an id that cannot be an id is simply not there.
  router.param("id", (req, res, next, id) => {
    if (!TASK_ID_PATTERN.test(id)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    next();
  });

  router.get("/tasks/:id", async (req, res, next) => {
    try {
      const task = await tasks().get(req.params.id);
      if (!task) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  const body = express.json({ limit: BODY_LIMIT, strict: true, type: () => true });

  router.post("/pair", body, (_req, res, next) => {
    try {
      const made = chatState().pair();
      if (!made.ok) {
        res.status(429).json({ error: "too_many", message: "Too many pairings in a short time. Wait a few minutes." });
        return;
      }
      res.json({ key: made.key, code: made.code });
    } catch (error) {
      next(error);
    }
  });

  // { on: true } right before the chat shows the question, { on: false } when it was closed there without an answer.
  router.post("/tasks/:id/showing", body, async (req, res, next) => {
    try {
      const on = req.body && typeof req.body === "object" ? req.body.on : undefined;
      if (typeof on !== "boolean") {
        res.status(400).json({ error: "invalid_showing", message: "Send on: true or false." });
        return;
      }
      if (!(await tasks().get(req.params.id))) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      chatState().noteShown(req.params.id, on);
      res.json({ on });
    } catch (error) {
      next(error);
    }
  });

  router.post("/tasks/:id/answer", body, async (req, res, next) => {
    try {
      const { answer, fingerprint } = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      if ((answer !== "yes" && answer !== "no") || typeof fingerprint !== "string") {
        res.status(400).json({ error: "invalid_answer", message: "Send answer (yes or no) and the card's fingerprint." });
        return;
      }
      if (answer === "yes") {
        const check = () => chatState().checkKey(req.get(CHAT_KEY_HEADER));
        let verdict = await check();
        // The plug-in may ask to be held until the person has pressed Allow or No: it has no time of its own to wait
        // (Claude Code gives a plug-in 10 seconds per call, and a request that is under way does not count).
        const asked = Number(req.body.waitSeconds);
        const until = Date.now() + (asked > 0 ? Math.min(asked, MAX_HOLD_SECONDS) : 0) * 1000;
        while (verdict === "waiting" && Date.now() < until && !res.destroyed) {
          await sleep(LOOK_MS);
          verdict = await check();
          // Answered on the page meanwhile, stopped or expired: nothing is left to wait for.
          if (verdict === "waiting" && (await tasks().get(req.params.id))?.state !== "waiting_for_yes") break;
        }
        if (res.destroyed) return; // the chat went away: its Yes must not land later
        if (verdict === "waiting") {
          res.status(403).json({ error: "chat_waiting", message: "The Agent OS window has not allowed this yet. Open Agent OS and allow it there." });
          return;
        }
        if (verdict !== "allowed") {
          res.status(403).json({ error: "chat_not_allowed", message: "This chat is not allowed to say Yes. Pair it again." });
          return;
        }
      }
      const result = await tasks().answer(req.params.id, { answer, fingerprint, from: "chat" });
      if (result.ok) chatState().noteAnswered(req.params.id);
      else chatState().noteShown(req.params.id, false); // refused: the question is closed in the chat, so the page is needed
      sendTaskResult(res, result);
    } catch (error) {
      next(error);
    }
  });

  router.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // Broken JSON and too large bodies are plain answers, never a stack trace and never the text that was sent.
  router.use((error, _req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error?.type === "entity.parse.failed") res.status(400).json({ error: "bad_json", message: "The request body is not valid JSON." });
    else if (error?.type === "entity.too.large") res.status(413).json({ error: "too_large", message: "The request body is too large." });
    else res.status(500).json({ error: "internal_error" });
  });

  return router;
}

// ---- /api/chat-answer ------------------------------------------------------------------------------

// `isWindow(req)` says whether a request comes from the Agent OS window itself (not a script holding the launch token).
// With none given, allow and DELETE are refused: this fails closed.
export function createChatAnswerRouter({ chat, isWindow } = {}) {
  const router = express.Router();
  const chatState = () => chat || getChatAnswer();
  const fromWindow = (req) => typeof isWindow === "function" && isWindow(req) === true;
  const windowOnly = (req, res, next) => {
    if (fromWindow(req)) {
      next();
      return;
    }
    res.status(403).json({ error: "window_only", message: "Only the Agent OS window can do this." });
  };

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/", async (_req, res, next) => {
    try {
      res.json(await chatState().status());
    } catch (error) {
      next(error);
    }
  });

  router.post("/allow", windowOnly, async (req, res, next) => {
    try {
      // Hermes has the mouse and keyboard then, so a click on Allow may not be the person's.
      if (isComputerTaskWorking()) {
        res.status(409).json(computerTaskLockBody());
        return;
      }
      const code = req.body && typeof req.body === "object" ? req.body.code : undefined;
      if (typeof code !== "string" || !/^\d{4}$/.test(code)) {
        res.status(400).json({ error: "invalid_code", message: "Send the 4-digit code." });
        return;
      }
      const result = await chatState().allow(code);
      if (!result.ok) {
        res.status(409).json({ error: "not_waiting", message: "Nothing is waiting with that code. Press Hand over in the chat again." });
        return;
      }
      res.json(await chatState().status());
    } catch (error) {
      next(error);
    }
  });

  router.post("/refuse", async (_req, res, next) => {
    try {
      chatState().refuse();
      res.json(await chatState().status());
    } catch (error) {
      next(error);
    }
  });

  router.delete("/", windowOnly, async (_req, res, next) => {
    try {
      await chatState().revokeAll();
      res.json(await chatState().status());
    } catch (error) {
      next(error);
    }
  });

  return router;
}
