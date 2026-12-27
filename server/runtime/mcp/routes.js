// The Safety page's side of "Connected apps (MCP)": make or revoke the key and flip the start switch.
// Mounted at /api/mcp-access in local mode only, behind the normal session cookie like every /api address,
// so only the person at this computer's Agent OS window can reach it; the connected app itself never can.
//
//   GET    /            { keySet, keyCreatedAt, allowStart, localConnect, url, headerName,
//                           connectionFile: { ok, problem },
//                           door: { state: "listening" | "off" | "port_taken", port, url },
//                           command: { program, args } }                           (never a key)
//   POST   /key         { key, headerValue, ...status }   the ONLY answer that ever carries the key
//   DELETE /key         status                            the key stops working at once
//   PUT    /allow-start { on: true | false } -> status
//   PUT    /local-connect { on: true | false } -> status   "Programs on this Mac"
//
// `command` is what another app starts to talk to Agent OS (the stdio program): the Node that runs THIS server (in the
// desktop app, the one inside the app) and the program next to server.mjs in the bundle, or the source file when Agent OS
// runs from a checkout. With a data folder other than the default it also carries "--home <folder>".
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createMcpKey, getMcpAccessStatus, revokeMcpKey, setMcpAllowStart, setMcpLocalConnect } from "../mcp-access.js";
import { getServerPort } from "../server-info.js";
import { runtimePaths } from "../store.js";
import { computerTaskLockBody, isComputerTaskWorking } from "../tasks/lock.js";

export const STDIO_BUNDLE_NAME = "agent-os-mcp.mjs";

// The program another app starts. `metaUrl` is where this code runs from: server.mjs inside the bundle, or this file.
export function stdioCommand({
  metaUrl = import.meta.url,
  execPath = process.execPath,
  home = runtimePaths().root,
  defaultHome = path.join(os.homedir(), ".hermes-agent-os")
} = {}) {
  const here = fileURLToPath(metaUrl);
  const script = path.basename(here) === "server.mjs" ? path.join(path.dirname(here), STDIO_BUNDLE_NAME) : path.join(path.dirname(here), "stdio.mjs");
  const args = [script];
  if (path.resolve(home) !== path.resolve(defaultHome)) args.push("--home", path.resolve(home));
  return { program: execPath, args };
}

const NO_FILE = { ok: true, problem: null };
const NO_DOOR = { state: "off", port: null, url: null };

// `getPort` is a function, not a number: with PORT=0 the real port is only known after listen().
// `connectionFile` and `door` are the two ways in (./connection-file.js, ./local-door.js). Without them (a test that
// only needs the key) the router still works and reports both as off.
export function createMcpAccessRouter({ getPort = getServerPort, connectionFile = null, door = null, command = stdioCommand } = {}) {
  const router = express.Router();

  // Opens and closes the two ways in so they match the switches. A failure here must not hide the switch's own answer.
  async function applyWays() {
    await connectionFile?.sync().catch(() => {});
    await door?.sync().catch(() => {});
  }

  async function fullStatus() {
    return {
      ...(await getMcpAccessStatus()),
      url: `http://127.0.0.1:${getPort()}/mcp`,
      headerName: "Authorization",
      connectionFile: connectionFile?.status() ?? NO_FILE,
      door: door?.status() ?? NO_DOOR,
      command: command()
    };
  }

  // The key (or the "no key" answer) must never be kept by a browser or a proxy.
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/", async (_req, res, next) => {
    try {
      res.json(await fullStatus());
    } catch (error) {
      next(error);
    }
  });

  router.post("/key", async (_req, res, next) => {
    try {
      // A new key opens a new way in: not while a helper controls this Mac (deleting a key always works).
      if (isComputerTaskWorking()) {
        res.status(409).json(computerTaskLockBody());
        return;
      }
      const { key, ...status } = await createMcpKey();
      await applyWays();
      res.json({ key, headerValue: `Bearer ${key}`, ...status });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/key", async (_req, res, next) => {
    try {
      const status = await revokeMcpKey();
      await applyWays();
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  router.put("/allow-start", async (req, res, next) => {
    try {
      if (typeof req.body?.on !== "boolean") {
        res.status(400).json({ error: "on must be true or false" });
        return;
      }
      if (req.body.on === true && isComputerTaskWorking()) {
        res.status(409).json(computerTaskLockBody());
        return;
      }
      res.json(await setMcpAllowStart(req.body.on));
    } catch (error) {
      next(error);
    }
  });

  // "Programs on this Mac". Turning it on opens a way in, so it waits while a helper controls this Mac; off always works.
  router.put("/local-connect", async (req, res, next) => {
    try {
      if (typeof req.body?.on !== "boolean") {
        res.status(400).json({ error: "on must be true or false" });
        return;
      }
      if (req.body.on === true && isComputerTaskWorking()) {
        res.status(409).json(computerTaskLockBody());
        return;
      }
      await setMcpLocalConnect(req.body.on);
      await applyWays();
      res.json(await fullStatus());
    } catch (error) {
      next(error);
    }
  });

  return router;
}
