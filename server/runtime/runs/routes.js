// Read-only + stream + stop HTTP surface for runs. There is deliberately no
// POST route here that starts a run from a request: only server-side adapters call
// manager.startRun(plan) directly with a plan built from fixed recipes. Two
// exceptions, both narrow:
//   1. continuing a run that stopped at a plan limit (below): it takes no command
//      or task from the request, only a choice among options the server itself
//      worked out from the finished run;
//   2. the connected-apps endpoint (server/runtime/mcp/server.js): an app that holds
//      the person's key may start read-only runs of Claude Code, Codex or Cursor
//      (no edits, no brain choice, no automatic continue) when the person has
//      switched that on and the safety level allows runs. See SECURITY.md.
import express from "express";
import { continueDeps } from "../agents/routes.js";
import { continueOptions, continueRun } from "../builders/continue.js";
import { builderErrorResponse } from "../builders/resolve.js";
import { getRunManager } from "./run-manager.js";

const RUN_ID_PATTERN = /^[a-z0-9_-]{6,64}$/;
const PING_INTERVAL_MS = 15000;

function validateRunId(req, res, next) {
  if (!RUN_ID_PATTERN.test(String(req.params.id || ""))) {
    res.status(400).json({ ok: false, error: "invalid run id" });
    return;
  }
  next();
}

export function createRunsRouter(manager = getRunManager()) {
  const router = express.Router();

  router.get("/", async (req, res, next) => {
    try {
      const runs = await manager.listRuns({
        limit: req.query.limit,
        agentId: req.query.agentId,
        kind: req.query.kind
      });
      res.json({ runs });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id", validateRunId, async (req, res, next) => {
    try {
      const run = await manager.getRun(req.params.id);
      if (!run) {
        res.status(404).json({ ok: false, error: "run not found" });
        return;
      }
      res.json(run);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/events", validateRunId, async (req, res, next) => {
    try {
      const run = await manager.getRun(req.params.id);
      if (!run) {
        res.status(404).json({ ok: false, error: "run not found" });
        return;
      }
      const events = await manager.readEvents(req.params.id, Number(req.query.from) || 0);
      res.json({ events });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/stream", validateRunId, async (req, res, next) => {
    try {
      const run = await manager.getRun(req.params.id);
      if (!run) {
        res.status(404).json({ ok: false, error: "run not found" });
        return;
      }

      const lastEventId = Number(req.get("last-event-id"));
      const fromQuery = Number(req.query.from);
      const from = Number.isFinite(lastEventId)
        ? lastEventId + 1
        : Number.isFinite(fromQuery)
          ? fromQuery
          : 0;

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });

      const send = (event) => {
        res.write(`id: ${event.seq}\n`);
        res.write(`event: ${event.type || "message"}\n`);
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      const sendEnd = (status) => {
        res.write("event: end\n");
        res.write(`data: ${JSON.stringify({ status })}\n\n`);
      };

      // Subscribe before replaying, and hold live events until the replay is
      // written. Otherwise a run that ends while we read the log from disk
      // broadcasts "end" before anyone is listening, and the stream hangs.
      let finished = false;
      let replayed = false;
      let lastSeq = from - 1;
      const held = [];
      let ping = null;

      function cleanup() {
        if (ping) clearInterval(ping);
        unsubscribe();
      }

      function finish(status) {
        if (finished) return;
        finished = true;
        sendEnd(status);
        cleanup();
        res.end();
      }

      function handle(event) {
        if (finished) return;
        if (event.type === "end") {
          finish(event.status);
          return;
        }
        if (typeof event.seq === "number" && event.seq <= lastSeq) return;
        if (typeof event.seq === "number") lastSeq = event.seq;
        send(event);
      }

      const unsubscribe = manager.subscribe(req.params.id, (event) => {
        if (!replayed) {
          held.push(event);
          return;
        }
        handle(event);
      });
      req.on("close", cleanup);

      const replay = await manager.readEvents(req.params.id, from);
      for (const event of replay) handle(event);
      replayed = true;
      for (const event of held.splice(0)) handle(event);
      if (finished) return;

      const current = await manager.getRun(req.params.id);
      if (!current || (current.status !== "queued" && current.status !== "running")) {
        finish(current?.status || "unknown");
        return;
      }

      ping = setInterval(() => {
        res.write(": ping\n\n");
      }, PING_INTERVAL_MS);
      ping.unref?.();
    } catch (error) {
      next(error);
    }
  });

  function fail(error, res, next) {
    const mapped = builderErrorResponse(error);
    if (mapped) {
      res.status(mapped.status).json(mapped.body);
      return;
    }
    next(error);
  }

  // A run that stopped at its plan's limit carries `limit` ({ kind, message,
  // resetsAt? }) on its metadata. This lists the ways to carry on:
  //   { runId, agentId, limit, continuedBy, onLimit, perRunBudgetUsd,
  //     canContinue, unavailableReason?, auto: { eligible, optionId, reason? },
  //     options: [{ id, agentId, label, brain: { mode, model }, approach: "fork" | "handoff",
  //                 available, reason?, estimateUsd (dollars or null), estimateTokens,
  //                 estimateNote, warnings: [] }] }
  // estimateUsd is the cost to START carrying on (reading the old conversation or
  // the summary), not of the whole new work. 404 run_not_found.
  router.get("/:id/continue-options", validateRunId, async (req, res, next) => {
    try {
      res.json(await continueOptions(req.params.id, continueDeps(manager)));
    } catch (error) {
      fail(error, res, next);
    }
  });

  // Starts the chosen way of carrying on; answers with the NEW run's metadata
  // (continuedFrom = this run; this run then has continuedBy). The body is
  // { confirm: true, target: { agentId, brain?: { mode, model? } } } where target
  // matches one of the options above (brain.model may name another model).
  // Needs execution switched on, like starting any run.
  //   400 confirm must be true / invalid_continue_target, 403 execution_gate_off,
  //   404 run_not_found, 409 not_continuable / continue_in_progress /
  //   openrouter_key_missing / local_model_missing / agent_not_installed, 429 too_many_runs
  router.post("/:id/continue", validateRunId, async (req, res, next) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ ok: false, error: "confirm must be true" });
        return;
      }
      const target = req.body?.target;
      if (!target || typeof target !== "object" || typeof target.agentId !== "string") {
        res.status(400).json({ ok: false, error: "invalid_continue_target", message: "Say which agent to continue with." });
        return;
      }
      const brain = target.brain && typeof target.brain === "object" ? { mode: target.brain.mode, model: target.brain.model } : undefined;
      res.json(await continueRun(req.params.id, { agentId: target.agentId, brain }, continueDeps(manager)));
    } catch (error) {
      fail(error, res, next);
    }
  });

  router.post("/:id/stop", validateRunId, async (req, res, next) => {
    try {
      const run = await manager.stopRun(req.params.id);
      if (!run) {
        res.status(404).json({ ok: false, error: "run not found" });
        return;
      }
      res.json(run);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
