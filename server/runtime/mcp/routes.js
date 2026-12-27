// The Safety page's side of "Connected apps (MCP)": make or revoke the key and flip the start switch.
// Mounted at /api/mcp-access in local mode only, behind the normal session cookie like every /api address,
// so only the person at this computer's Agent OS window can reach it; the connected app itself never can.
//
//   GET    /            { keySet, keyCreatedAt, allowStart, url, headerName }   (never the key)
//   POST   /key         { key, headerValue, ...status }   the ONLY answer that ever carries the key
//   DELETE /key         status                            the key stops working at once
//   PUT    /allow-start { on: true | false } -> status
import express from "express";
import { createMcpKey, getMcpAccessStatus, revokeMcpKey, setMcpAllowStart } from "../mcp-access.js";
import { getServerPort } from "../server-info.js";
import { computerTaskLockBody, isComputerTaskWorking } from "../tasks/lock.js";

// `getPort` is a function, not a number: with PORT=0 the real port is only known after listen().
export function createMcpAccessRouter({ getPort = getServerPort } = {}) {
  const router = express.Router();

  // The key (or the "no key" answer) must never be kept by a browser or a proxy.
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/", async (_req, res, next) => {
    try {
      res.json({ ...(await getMcpAccessStatus()), url: `http://127.0.0.1:${getPort()}/mcp`, headerName: "Authorization" });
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
      res.json({ key, headerValue: `Bearer ${key}`, ...status });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/key", async (_req, res, next) => {
    try {
      res.json(await revokeMcpKey());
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

  return router;
}
