// The window's side of handed tasks. Mounted at /api/tasks in local mode, behind the session like every /api address,
// so only the person at this computer's Agent OS window can answer. A connected app's MCP key opens /mcp and nothing
// here: it can ask a question but never answer it.
//
//   GET  /              { tasks: TaskView[], chatAnswer }  newest first, waiting and working ones first, at most 30; chatAnswer is
//                       { allowed, pending: { code } | null } (the Yes in the chat, ./chat-answer.js) or null if it cannot be read
//   GET  /step-questions   -> { ask: boolean }   "Don't ask me during a full task" (tasks/step-questions.js); ask false = the helper does not ask
//   PUT  /step-questions   { ask: true|false } -> 200 { ask } | 400 | 403 { error:"window_only" } (turning questions OFF only from the window itself);
//                       refused 409 while a full task holds the lock (full-lock-guard.js: deny by default, not in its table)
//   POST /:id/answer    (a "yes" only from the window's own page, not with the launch token alone) { answer: "yes"|"no", fingerprint } -> 200 { task } | 400 | 404 { error:"not_found" } | 409 { error, message }
//   POST /:id/step      (a "Yes" only from the window) { questionId, allow: true|false } -> 200 { task } | 400 | 403 | 404 | 409 { error, message }
//                       the person's answer to a risky step the helper of a FULL task asked about (stepQuestion on the task)
//   POST /:id/stop      -> 200 { task } | 404   (on a task whose end Hermes has not confirmed: asks Hermes once more)
//   POST /:id/ended     (window only, like a "yes") the person says that Hermes has stopped -> 200 { task } | 403 | 404
import express from "express";
import { TASK_ID_PATTERN } from "./store.js";
import { getChatAnswer } from "./chat-answer.js";
import { getTaskManager } from "./manager.js";
import { getAskSteps, setAskSteps } from "./step-questions.js";

// `isWindow(req)` says whether a request comes from the Agent OS window itself (not a script holding the launch token).
// It is asked for every "yes". With none given, a "yes" is refused: this fails closed.
export function createTasksRouter({ manager, isWindow, chatStatus = () => getChatAnswer().status() } = {}) {
  const router = express.Router();
  const tasks = () => manager || getTaskManager();

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/", async (_req, res, next) => {
    try {
      const list = await tasks().list();
      // A failing status never breaks the task list.
      const chatAnswer = await Promise.resolve()
        .then(() => chatStatus())
        .catch(() => null);
      res.json({ tasks: list, chatAnswer: chatAnswer ?? null });
    } catch (error) {
      next(error);
    }
  });

  // Before every "/:id" route, so an id can never swallow it (those are all POST today; this keeps it so).
  router.get("/step-questions", async (_req, res, next) => {
    try {
      res.json({ ask: await getAskSteps() });
    } catch (error) {
      next(error);
    }
  });

  router.put("/step-questions", async (req, res, next) => {
    try {
      const ask = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body.ask : undefined;
      if (typeof ask !== "boolean") {
        res.status(400).json({ error: "invalid_ask", message: "Send ask: true or false." });
        return;
      }
      // Like a Yes: the more open way (no questions) is only for the person at the window, never a script with the launch token.
      if (ask === false && !(typeof isWindow === "function" && isWindow(req) === true)) {
        res.status(403).json({ error: "window_only", message: "Only the Agent OS window can turn the questions off." });
        return;
      }
      res.json(await setAskSteps(ask));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/answer", async (req, res, next) => {
    try {
      if (!TASK_ID_PATTERN.test(req.params.id)) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const { answer, fingerprint } = req.body || {};
      if ((answer !== "yes" && answer !== "no") || typeof fingerprint !== "string") {
        res.status(400).json({ error: "invalid_answer", message: "Send answer (yes or no) and the card's fingerprint." });
        return;
      }
      if (answer === "yes" && !(typeof isWindow === "function" && isWindow(req) === true)) {
        res.status(403).json({ error: "window_only", message: "Only the Agent OS window can say Yes." });
        return;
      }
      const result = await tasks().answer(req.params.id, { answer, fingerprint, from: "window" });
      if (result.ok) {
        res.json({ task: result.task });
      } else if (result.error === "not_found") {
        res.status(404).json({ error: "not_found" });
      } else {
        res.status(409).json({ error: result.error, message: result.message });
      }
    } catch (error) {
      next(error);
    }
  });

  // The same checks as a task's Yes: a Yes only from the Agent OS window itself (not a script with the launch token), a No from
  // anywhere that is let in. A connected app's MCP key opens /mcp and nothing here.
  router.post("/:id/step", async (req, res, next) => {
    try {
      if (!TASK_ID_PATTERN.test(req.params.id)) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const { questionId, allow } = req.body || {};
      if (typeof questionId !== "string" || !questionId || typeof allow !== "boolean") {
        res.status(400).json({ error: "invalid_answer", message: "Send questionId and allow (true or false)." });
        return;
      }
      if (allow === true && !(typeof isWindow === "function" && isWindow(req) === true)) {
        res.status(403).json({ error: "window_only", message: "Only the Agent OS window can say Yes." });
        return;
      }
      const result = await tasks().answerStep(req.params.id, { questionId, allow });
      if (result.ok) {
        res.json({ task: result.task });
      } else if (result.error === "not_found") {
        res.status(404).json({ error: "not_found" });
      } else {
        res.status(409).json({ error: result.error, message: result.message });
      }
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/stop", async (req, res, next) => {
    try {
      if (!TASK_ID_PATTERN.test(req.params.id)) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const task = await tasks().stop(req.params.id, { byPerson: true });
      if (!task) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  router.post("/:id/ended", async (req, res, next) => {
    try {
      if (!(typeof isWindow === "function" && isWindow(req) === true)) {
        res.status(403).json({ error: "window_only", message: "Only the Agent OS window can say that." });
        return;
      }
      const task = TASK_ID_PATTERN.test(req.params.id) ? await tasks().acceptEnd(req.params.id) : null;
      if (!task) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      // A full task: Hermes still works, or did not answer. The lock stays.
      if (task.refused) {
        res.status(409).json({ error: task.refused.code, message: task.refused.message });
        return;
      }
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
