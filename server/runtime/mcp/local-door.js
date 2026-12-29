// "Another app with a key": a second, tiny listener for programs that cannot start a command and can only call an
// address (LoopBay, a company's own system). It exists so that address never changes: the main server picks a new port
// at every start, this door keeps one.
//
// What keeps it narrow:
//   - 127.0.0.1 only, never another address, and ONLY /mcp. Every other path answers 404 with no body at all;
//   - the same Host allow-list, the same Origin check and the same router (key first) as the main server, so a web page
//     from another origin is refused here exactly as there;
//   - it listens only in local mode, only while a key is set, and it closes the moment the key is revoked;
//   - one fixed port, 47329. AGENT_OS_MCP_PORT replaces it ("off" switches the door off; 0 lets the system choose, for
//     tests). If the port is taken it does NOT try another one: the status says "port_taken" and the person decides;
//   - a plain `node server/index.js` in a test run never opens it unless AGENT_OS_MCP_PORT is set;
//   - nothing is logged.
// This file never calls the tasks address: a Yes can only be given in the Agent OS window.
import express from "express";
import { hostAllowlistMiddleware, isLocalMode, originCheckMiddleware } from "../local-session.js";
import { getMcpAccessStatus } from "../mcp-access.js";
import { createMcpRouter } from "./server.js";

export const DOOR_PORT = 47329;
const HOST = "127.0.0.1";

// A test run is NODE_ENV=test, or a child of node:test (which sets NODE_TEST_CONTEXT). In one, a fixed port must be asked for.
export function isTestRun(env = process.env) {
  return env.NODE_ENV === "test" || Boolean(env.NODE_TEST_CONTEXT);
}

// -> { enabled, port } : what the settings say, before any key is looked at.
export function doorSetting(env = process.env) {
  const raw = String(env.AGENT_OS_MCP_PORT ?? "").trim().toLowerCase();
  if (raw === "off") return { enabled: false, port: null };
  if (raw === "") return isTestRun(env) ? { enabled: false, port: null } : { enabled: true, port: DOOR_PORT };
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port > 65535) return { enabled: false, port: null };
  return { enabled: true, port };
}

// The app the door serves. Exported so a test can ask it questions without opening a port of its own.
export function createDoorApp({ router = createMcpRouter() } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("case sensitive routing", true);
  app.use(hostAllowlistMiddleware());
  app.use(originCheckMiddleware());
  app.use((req, res, next) => {
    const pathOnly = req.originalUrl.split("?")[0];
    if (pathOnly === "/mcp" || pathOnly === "/mcp/") {
      next();
      return;
    }
    res.status(404).end();
  });
  app.use("/mcp", router);
  app.use((_req, res) => {
    res.status(404).end();
  });
  app.use((_error, _req, res, _next) => {
    if (res.headersSent) res.end();
    else res.status(500).end();
  });
  return app;
}

export function createLocalDoor({ env = process.env, createApp = createDoorApp } = {}) {
  let server = null;
  let state = "off";
  let shownPort = null;
  let chain = Promise.resolve();
  const inTurn = (work) => {
    const turn = chain.then(work, work);
    chain = turn.catch(() => {});
    return turn;
  };

  const status = () => ({
    state,
    port: shownPort,
    url: state === "listening" && shownPort ? `http://${HOST}:${shownPort}/mcp` : null
  });

  function listen(port) {
    return new Promise((resolve) => {
      const candidate = createApp().listen(port, HOST);
      candidate.once("listening", () => resolve(candidate));
      // Taken, or not allowed: say so and stay shut. Never another port.
      candidate.once("error", () => resolve(null));
    });
  }

  async function close() {
    if (!server) return;
    const closing = server;
    server = null;
    closing.closeAllConnections?.();
    await new Promise((resolve) => closing.close(() => resolve()));
  }

  return {
    status,
    // Opens or closes the door so it matches: local mode, a key set, and a port setting that is not "off".
    sync() {
      return inTurn(async () => {
        const setting = doorSetting(env);
        const access = await getMcpAccessStatus();
        const wanted = setting.enabled && isLocalMode() && access.keySet;
        if (!wanted) {
          await close();
          state = "off";
          // The port the door WOULD use, so the page can show the address before the key exists.
          shownPort = setting.enabled && setting.port ? setting.port : null;
          return status();
        }
        if (server) return status();
        const opened = await listen(setting.port);
        if (!opened) {
          state = "port_taken";
          shownPort = setting.port;
          return status();
        }
        server = opened;
        state = "listening";
        shownPort = opened.address().port;
        return status();
      });
    },
    close() {
      return inTurn(async () => {
        await close();
        state = "off";
        shownPort = null;
      });
    }
  };
}
