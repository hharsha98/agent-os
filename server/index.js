import { fullTaskLockGuard } from "./runtime/tasks/full-lock-guard.js";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertAdminRequest, authRequired, clearAdminCookie, requireAdminWhenPublic, sessionStatus, setAdminCookie } from "./runtime/auth.js";
import {
  claimOpenHandler,
  claimSessionHandler,
  hostAllowlistMiddleware,
  isLocalMode,
  localSessionGate,
  localSessionStatusHandler,
  loginLine,
  openAddressHandler,
  originCheckMiddleware,
  requestIsFromWindow,
  requireLocalMode,
  securityHeadersMiddleware
} from "./runtime/local-session.js";
import { getBuilderReplayOverlay } from "./runtime/builder-overlay.js";
import {
  getBuilderBootstrap,
  getBuilderLogs,
  getBuilderStatus,
  prepareBuilderBootstrap,
  runBuilderSmokeTest,
  startBuilderSupervisor,
  stopBuilderSupervisor
} from "./runtime/builder-service.js";
import { configureConnection, getConnections } from "./runtime/connections.js";
import { assertAdminToken, prepareExport } from "./runtime/exporter.js";
import { listInstallRecipes, prepareInstall } from "./runtime/installers.js";
import {
  addMemory,
  configureMemoryVector,
  exportMemory,
  getMemoryState,
  importMemory,
  rebuildMemoryVectorIndex,
  searchMemory,
  updateMemory
} from "./runtime/memory.js";
import { getMemoryContext } from "./runtime/memory-context.js";
import {
  getElizaStatus
} from "./runtime/eliza.js";
import { loadLocalEnv } from "./runtime/env.js";
import { RUNTIME_VERSION, runtimePaths } from "./runtime/store.js";
import { createAlwaysReady, createAlwaysReadyRouter } from "./runtime/always-ready.js";
import {
  getExecutionGateStatus,
  getMachineControlStatus,
  isMachineControlActive,
  setExecutionGateStatus,
  setMachineControlStatus
} from "./runtime/execution-gate.js";
import { getLocalAgentDashboardStatus } from "./runtime/local-agents.js";
import { DEMO_BADGE, isDemoPublic } from "./runtime/demo-public.js";
import { isLiveChatEnabled } from "./runtime/live-flags.js";
import { dispatchLiveChat, getLiveStatus, runLiveMission } from "./runtime/live-chat.js";
import {
  getPublicDemoBuilder,
  publicDemoStatus,
  runPublicDemoBuilder,
  runPublicDemoChat,
  runPublicDemoMachine,
  runPublicDemoTimeline,
  savePublicDemoBuilder
} from "./runtime/demo-actions.js";
import { generateAgentWorkflow, refineAgentWorkflow } from "./runtime/agent-os-builder.js";
import { getCodexApiStatus, runCodexPreview, testCodexApi } from "./runtime/codex-api.js";
import { configureApiIntegration, listApiIntegrations, testApiIntegration } from "./runtime/api-integrations.js";
import { getAgentOsReadiness, getKernelStatus } from "./runtime/kernel.js";
import { exportVaultMarkdown } from "./runtime/vault-export.js";
import { getWorkspaceFile, listWorkspaceFiles, resolveWorkspaceFile, sendFileStream, streamWorkspaceFile, writeWorkspaceText } from "./runtime/workspace.js";
import {
  cancelVideoRun,
  createSelfModuleItem,
  getSelfModuleState,
  getVideoRun,
  getVideoWorkerStatus,
  isLocalSelfModule,
  isParkedSelfModule,
  queueVideoJob,
  resolveVideoRunOutput,
  runGoalLoop,
  runSeoAudit,
  runSeoDiscovery,
  runSeoRankSnapshot,
  runVideoJob,
} from "./runtime/self-modules.js";
import { updateSelfModuleItem } from "./runtime/self-item-update.js";
import {
  configureSkill,
  fetchSkillMarketplaceFeed,
  getSkill,
  getSkillLogs,
  getSkillMarketplace,
  getSkillPublishers,
  getSkillRegistry,
  importMarketplaceSkill,
  importSkillBundle,
  installSkill,
  prepareSkillDependencies,
  saveSkillMarketplaceFeed,
  setSkillPublisherAllowed,
  setSkillPublisherBlocked,
  setSkillEnabled,
  testSkill,
  trustSkillPublisher,
  updateSkill,
  updateSkillPublisherPolicy,
  updateSkillPublisherReputation,
  untrustSkillPublisher,
  uninstallSkill
} from "./runtime/skills.js";
import {
  getModule,
  getModuleLogs,
  getModuleRuns,
  getAgentRuns,
  getModuleSession,
  getModuleSessions,
  getModules,
  getOsAudit,
  getOsStatus,
  messageModuleSession,
  modulesToLegacySnapshot,
  runModule,
  startModuleSession,
  stopModuleSession,
  testModule
} from "./runtime/modules.js";
import {
  configureRouter,
  getRouterHealth,
  getRouterStatus,
  runRouter
} from "./runtime/router.js";
import {
  approveSchedulerJob,
  getSchedulerHistory,
  getSchedulerJob,
  getSchedulerState,
  pauseSchedulerJob,
  rejectSchedulerJob,
  resumeSchedulerJob,
  runSchedulerJob,
  runSchedulerTick,
  saveSchedulerJob,
  startSchedulerLoop,
  updateSchedulerJob
} from "./runtime/scheduler.js";
import {
  getSetupState,
  saveSetupState,
  startFirstSetupWorkflow
} from "./runtime/setup.js";
import {
  configureProviderSetup,
  getOllamaDoctor,
  getProviderModelInventory,
  getProviderSetupState,
  prepareProviderModel,
  testProviderSetup
} from "./runtime/provider-setup.js";
import {
  configureUsageBudget,
  getUsageReconciliation,
  getUsageState,
  importUsageBilling,
  previewUsageBillingImport,
  recordUsageEvent,
  runUsageReconciliation
} from "./runtime/usage.js";
import {
  getWorkflow,
  deleteWorkflow,
  getWorkflowRun,
  getWorkflowRunEvents,
  getWorkflowRunReplay,
  listWorkflows,
  resumeWorkflowRun,
  runWorkflow,
  saveWorkflow
} from "./runtime/workflows.js";
import { getDesktopContext, getVoiceControlStatus, runVoiceCommand } from "./runtime/voice-control.js";
import { installShutdownHandlers, registerShutdownTask } from "./runtime/shutdown.js";
import { getRunManager } from "./runtime/runs/run-manager.js";
import { createRunsRouter } from "./runtime/runs/routes.js";
import { createAgentsRouter } from "./runtime/agents/routes.js";
import { createTeamRoomsRouter } from "./runtime/team-room/routes.js";
import { recoverStaleRooms } from "./runtime/team-room/moderator.js";
import { createSetupRouter } from "./runtime/setup/routes.js";
import { getUpdateChecks } from "./runtime/updates/checks.js";
import { createUpdatesRouter } from "./runtime/updates/routes.js";
import { createBuildersRouter } from "./runtime/builders/routes.js";
import { createOnboardingRouter } from "./runtime/onboarding.js";
import { createSecretsRouter } from "./runtime/secrets/routes.js";
import { createOpenRouterCallbackHandler, createOpenRouterStartHandler } from "./runtime/setup/openrouter-oauth.js";
import { setServerPort } from "./runtime/server-info.js";
import { createHooksRouter } from "./runtime/sessions/hooks.js";
import { createMcpAccessRouter } from "./runtime/mcp/routes.js";
import { connectionFilePath, createConnectionFile } from "./runtime/mcp/connection-file.js";
import { createLocalDoor } from "./runtime/mcp/local-door.js";
import { createMcpRouter } from "./runtime/mcp/server.js";
import { refuseTurningOnWhileComputerTaskWorks } from "./runtime/tasks/lock.js";
import { createTasksRouter } from "./runtime/tasks/routes.js";
import { createChatAnswerRouter, createChatRouter, isShownInChat, onPairingWaiting } from "./runtime/tasks/chat-answer.js";
import { getTaskManager, onQuestionWaiting } from "./runtime/tasks/manager.js";
import { checkStart as checkCleanStart } from "./runtime/tasks/clean-stop.js";
import { turnOnForNewInstall } from "./runtime/tasks/full-autonomy.js";
import { createPluginHost, isPluginStarted, notePageSeen } from "./runtime/plugin-host.js";
import { isSetupJobRunning } from "./runtime/setup/jobs.js";
import { localConnectIsUndecided, setMcpLocalConnect } from "./runtime/mcp-access.js";
import { createClaudeAgentsPoller } from "./runtime/sessions/claude-agents-poll.js";
import { getSessionManager } from "./runtime/sessions/manager.js";
import { createOpenclawApprovals } from "./runtime/sessions/openclaw-approvals.js";
import { enforceRecordingCap } from "./runtime/sessions/recorder.js";
import { createRecordingsRouter, createSessionsRouter } from "./runtime/sessions/routes.js";
import { excludeFromSessionEnv, getLoginShellEnv } from "./runtime/sessions/shell-env.js";
import { attachSessionsUpgrade } from "./runtime/sessions/ws.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, "..");
// A packaged desktop build ships dist/ next to the bundled server instead of
// alongside a repo checkout, so it can point this at that resources folder.
const dist = process.env.AGENT_OS_STATIC_DIR
  ? path.resolve(process.env.AGENT_OS_STATIC_DIR)
  : path.join(root, "dist");
const envFile = loadLocalEnv({ root });
// The keys the local .env file just added to process.env are Agent OS's own
// configuration, not the person's environment: they are kept out of the login
// shell sessions read their environment from, and out of its fallback
// (decision Q11a).
excludeFromSessionEnv(envFile.applied);
const app = express();
// "/API/runs" and "/api/runs" are different addresses. (Express's default
// treats them as the same, which once let the session gate be skipped by
// changing a letter's case; the gate also compares lower-cased paths.)
app.set("case sensitive routing", true);
const isPackaged = process.env.AGENT_OS_PACKAGED === "1";
function parsePort(raw) {
  if (raw === undefined || raw === "") return 8090;
  const parsed = Number(raw);
  // 0 asks the OS for a free port, which the desktop app needs since it
  // never knows in advance which port is open on the user's machine.
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return 8090;
  return parsed;
}
// Reassigned once listen() resolves the real port (relevant when PORT=0);
// every closure below reads this variable live instead of a snapshot.
// The desktop shell passes AGENT_OS_PORT=0 (Task D1, decision Q11a). An
// un-prefixed PORT would reach every session through the login shell, and an
// agent's own dev server would then bind a random port. PORT still works for
// `npm start`, Docker and the tests.
// An empty or blank AGENT_OS_PORT (a shell that exports it with no value) counts
// as not set, so PORT still applies; "??" alone would let "" win over it.
if (process.env.AGENT_OS_PORT !== undefined && process.env.AGENT_OS_PORT.trim() === "") {
  delete process.env.AGENT_OS_PORT;
}
let port = parsePort(process.env.AGENT_OS_PORT ?? process.env.PORT);
function bindAddress() {
  // Loopback unless HOST is set. Containers set HOST=0.0.0.0 so a published
  // host port can reach the process; publish that port on 127.0.0.1.
  const raw = String(process.env.HOST || "127.0.0.1").trim();
  return /^[A-Za-z0-9_.:%-]+$/.test(raw) ? raw : "127.0.0.1";
}
const bindHost = bindAddress();

// Host allow-list and Origin check run first, in every mode, before body
// parsing — a request from a browser tab on an untrusted origin never
// reaches a route handler. No wildcard CORS: same-origin is everything the
// UI needs, so no Access-Control-Allow-Origin is ever sent.
app.use(hostAllowlistMiddleware());
app.use(originCheckMiddleware());
app.use(securityHeadersMiddleware());
// While a helper has FULL access to this Mac, every change over HTTP is refused except Stop, No and switching things off
// (tasks/full-lock-guard.js). Before every route on purpose: /hooks, /mcp, /chat and everything under /api.
app.use(fullTaskLockGuard());
// Claude Code's hook endpoints (spec SP4, Task X2a). Claude calls them, not a
// browser, so they sit outside the cookie-gated /api/ prefix and check a
// bearer token per session instead; they come before the 2 MB JSON parser
// because they read their own body (at most 256 KB kept) and answer 204
// before any work (H5). The Host allowlist and the Origin check above still
// run first, and outside local mode every /hooks address answers 403.
app.use("/hooks", createHooksRouter({ manager: getSessionManager() }));
// "Connected apps (MCP)" (server/runtime/mcp/server.js): another app on this computer, such as LoopBay, calls
// /mcp, not a browser, so it has no session cookie and sits outside the cookie-gated /api/ prefix. Instead EVERY
// request (any method) needs the key the person made on the Safety page, as "Authorization: Bearer <key>", or it
// answers 401. It comes before the 2 MB JSON parser because the router reads its own body (at most 1 MB). The
// Host allow-list and the Origin check above still run first, so a web page from another origin is refused
// before the key is even looked at, and outside local mode every /mcp address answers 404.
app.use("/mcp", createMcpRouter());
// "The Yes in the chat" (server/runtime/tasks/chat-answer.js): the Claude Code plug-in calls /chat like /mcp: same place,
// same Host allow-list and Origin check above, MCP key needed, no session cookie, local mode only.
app.use("/chat", requireLocalMode, createChatRouter({ manager: getTaskManager() }));
app.use(express.json({ limit: "2mb" }));
// Local-mode only: every /api and /oauth request needs
// the session cookie or the x-agent-os-token header. Demo and public mode
// use their own gates (demo stays anonymous; public keeps the admin token).
// Getters, not the current value of `port` — with PORT=0 that's still 0 here
// and only becomes the real bound port once listen()'s callback runs below.
app.use(localSessionGate(() => port));

app.get("/api/session", localSessionStatusHandler(() => port));
app.post("/api/session/claim", claimSessionHandler(() => port));
// A server the plug-in started (AGENT_OS_STARTED_BY=plugin) opens the page at a one-time address, never at the launch link.
// Only there do these two routes exist (everywhere else the address stays unknown, as before).
const pluginStarted = isPluginStarted();
if (pluginStarted) {
  app.get("/open/:nonce", openAddressHandler(() => port));
  app.post("/api/session/claim-open", claimOpenHandler(() => port));
  // An open Agent OS page asks for the tasks every 2 seconds: that is how the server knows a page is looking.
  app.use("/api/tasks", (req, _res, next) => {
    if (requestIsFromWindow(req, () => port)) notePageSeen();
    next();
  });
}

// Where OpenRouter sends the person's normal browser back to after they press
// Authorize. That browser has no Agent OS session cookie, so this ONE path is
// the only /oauth/ address localSessionGate lets through; the host and origin
// checks above still ran, and the one-time `state` is the real proof.
app.get("/oauth/openrouter/callback", createOpenRouterCallbackHandler());
// The one-time address the person's browser is opened on first: it hands that
// browser its own cookie, then redirects to OpenRouter. Also session-free (the
// gate lets exactly this shape through); the single-use nonce is the proof.
app.get("/oauth/openrouter/start/:nonce", createOpenRouterStartHandler());

app.get("/api/admin/session", (req, res) => {
  res.json(sessionStatus(req));
});

app.post("/api/admin/login", (req, res, next) => {
  try {
    assertAdminRequest(req);
    setAdminCookie(res, req.body?.adminToken || req.get("x-hermes-admin-token") || "");
    res.json({ ok: true, session: sessionStatus(req) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/logout", (_req, res) => {
  clearAdminCookie(res);
  res.json({ ok: true });
});

app.get("/api/execution-gate", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getExecutionGateStatus());
  } catch (error) {
    next(error);
  }
});

// While a helper controls this Mac, the level can go down but not up (tasks/lock.js): the helper could be the one clicking.
app.post("/api/admin/execution-gate", refuseTurningOnWhileComputerTaskWorks("enabled"), async (req, res, next) => {
  try {
    assertAdminRequest(req);
    const enabling = req.body?.enabled === true || req.body?.enabled === "true" || req.body?.enabled === 1 || req.body?.enabled === "1";
    if (enabling && req.body?.confirm !== true) {
      res.status(400).json({ ok: false, error: "confirm required" });
      return;
    }
    res.json(await setExecutionGateStatus(req.body || {}, { updatedBy: "dashboard-admin" }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/machine-control", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(getMachineControlStatus());
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/machine-control", refuseTurningOnWhileComputerTaskWorks("enable"), async (req, res, next) => {
  try {
    assertAdminRequest(req);
    res.json(await setMachineControlStatus(req.body || {}));
  } catch (error) {
    if (error?.status) {
      res.status(error.status).json({ ok: false, error: error.message });
      return;
    }
    next(error);
  }
});

// Open by design (no login), so it answers from constants and never starts an agent program:
// getOsStatus() runs every installed agent with --version, and any web page could repeat that.
app.get("/api/health", (_req, res, next) => {
  try {
    const demoPublic = isDemoPublic();
    res.json({
      ok: true,
      service: "agent-os-runtime",
      version: RUNTIME_VERSION,
      mode: process.env.NODE_ENV || "development",
      timestamp: new Date().toISOString(),
      bind: bindHost,
      port,
      packaged: isPackaged,
      demoPublic,
      liveChat: isLiveChatEnabled(),
      badge: demoPublic ? DEMO_BADGE : isLiveChatEnabled() ? "Live operator · single machine" : null
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/os/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getOsStatus());
  } catch (error) {
    next(error);
  }
});

app.get("/api/os/foundation", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json({
      elizaOS: await getElizaStatus(),
      builder: await getBuilderStatus()
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/os/kernel", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getKernelStatus());
  } catch (error) {
    next(error);
  }
});

app.get("/api/os/readiness", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getAgentOsReadiness());
  } catch (error) {
    next(error);
  }
});

app.get("/api/os/audit", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getOsAudit());
  } catch (error) {
    next(error);
  }
});

app.get("/api/voice/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getVoiceControlStatus());
  } catch (error) {
    next(error);
  }
});

app.get("/api/voice/context", requireAdminWhenPublic, async (req, res, next) => {
  try {
    if (!(await isMachineControlActive())) {
      res.status(403).json({ error: "machine_control_off" });
      return;
    }
    res.json(await getDesktopContext({
      includeUiElements: req.query?.ui !== "0" && req.query?.ui !== "false"
    }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/voice/command", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runVoiceCommand(req.body || {}, { runWorkflow, runModule }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/setup", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getSetupState());
  } catch (error) {
    next(error);
  }
});

app.post("/api/setup", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await saveSetupState(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/setup/start-first-workflow", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await startFirstSetupWorkflow());
  } catch (error) {
    next(error);
  }
});

app.get("/api/setup/providers", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getProviderSetupState());
  } catch (error) {
    next(error);
  }
});

app.post("/api/setup/providers/:id/configure", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureProviderSetup(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/setup/providers/:id/test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await testProviderSetup(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/setup/providers/ollama/doctor", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getOllamaDoctor());
  } catch (error) {
    next(error);
  }
});

app.get("/api/setup/providers/:id/models", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getProviderModelInventory(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/setup/providers/:id/pull-model", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await prepareProviderModel(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/router/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getRouterStatus());
  } catch (error) {
    next(error);
  }
});

app.get("/api/router", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getRouterStatus());
  } catch (error) {
    next(error);
  }
});

app.post("/api/router/configure", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureRouter(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/router/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runRouter(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/router/health", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getRouterHealth({ provider: req.query?.provider }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/usage", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getUsageState());
  } catch (error) {
    next(error);
  }
});

app.post("/api/usage/budget", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureUsageBudget(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/usage/record", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await recordUsageEvent({ ...(req.body || {}), operation: req.body?.operation || "manual" }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/usage/import/preview", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await previewUsageBillingImport(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/usage/import", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await importUsageBilling(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/usage/reconciliation", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getUsageReconciliation());
  } catch (error) {
    next(error);
  }
});

app.post("/api/usage/reconciliation/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runUsageReconciliation(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/scheduler", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getSchedulerState());
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/jobs", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await saveSchedulerJob(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/scheduler/jobs/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const job = await getSchedulerJob(req.params.id);
    if (!job) {
      res.status(404).json({ ok: false, error: "scheduler job not found" });
      return;
    }
    res.json(job);
  } catch (error) {
    next(error);
  }
});

app.put("/api/scheduler/jobs/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await updateSchedulerJob(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/jobs/:id/pause", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await pauseSchedulerJob(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/jobs/:id/resume", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await resumeSchedulerJob(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/jobs/:id/approve", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await approveSchedulerJob(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/jobs/:id/reject", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await rejectSchedulerJob(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/jobs/:id/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runSchedulerJob(req.params.id, { manual: true, payload: req.body || {} }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/scheduler/jobs/:id/history", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getSchedulerHistory(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/scheduler/tick", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runSchedulerTick(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/memory", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getMemoryState());
  } catch (error) {
    next(error);
  }
});

app.post("/api/memory/items", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await addMemory(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/memory/items/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await updateMemory(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/memory/search", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await searchMemory(req.query || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/memory/context", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getMemoryContext(req.query || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/memory/vector/config", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureMemoryVector(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/memory/vector/rebuild", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await rebuildMemoryVectorIndex(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/memory/import", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await importMemory(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/memory/export", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await exportMemory(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/skills", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getSkillRegistry());
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/import", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await importSkillBundle(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/skills/marketplace", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getSkillMarketplace());
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/marketplace/feeds", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await saveSkillMarketplaceFeed(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/marketplace/feeds/:id/fetch", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await fetchSkillMarketplaceFeed(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/marketplace/feeds/:feedId/import/:skillId", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await importMarketplaceSkill(req.params.feedId, req.params.skillId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/skills/publishers", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getSkillPublishers());
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/publishers/policy", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await updateSkillPublisherPolicy(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/publishers/:fingerprint/reputation", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await updateSkillPublisherReputation(req.params.fingerprint, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/publishers/:fingerprint/allow", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await setSkillPublisherAllowed(req.params.fingerprint, true, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/publishers/:fingerprint/allow/remove", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await setSkillPublisherAllowed(req.params.fingerprint, false));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/publishers/:fingerprint/block", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await setSkillPublisherBlocked(req.params.fingerprint, true, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/publishers/:fingerprint/block/remove", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await setSkillPublisherBlocked(req.params.fingerprint, false));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/trust/:fingerprint", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await trustSkillPublisher(req.params.fingerprint, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/trust/:fingerprint/remove", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await untrustSkillPublisher(req.params.fingerprint));
  } catch (error) {
    next(error);
  }
});

app.get("/api/skills/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const skill = await getSkill(req.params.id);
    if (!skill) {
      res.status(404).json({ ok: false, error: "skill not found" });
      return;
    }
    res.json(skill);
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/install", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await installSkill(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/dependencies/prepare", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await prepareSkillDependencies(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/configure", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureSkill(req.params.id, req.body?.fields || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/update", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await updateSkill(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/enable", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await setSkillEnabled(req.params.id, true));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/disable", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await setSkillEnabled(req.params.id, false));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/uninstall", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await uninstallSkill(req.params.id, { removeBundle: Boolean(req.body?.removeBundle) }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/skills/:id/test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await testSkill(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/skills/:id/logs", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getSkillLogs(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/modules", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json({ modules: await getModules() });
  } catch (error) {
    next(error);
  }
});

app.get("/api/modules/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const module = await getModule(req.params.id);
    if (!module) {
      res.status(404).json({ ok: false, error: "module not found" });
      return;
    }
    res.json(module);
  } catch (error) {
    next(error);
  }
});

app.post("/api/modules/:id/test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await testModule(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/modules/:id/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runModule(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/modules/:id/logs", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getModuleLogs(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/modules/:id/runs", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getModuleRuns(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/agent-runs", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getAgentRuns({ limit: req.query.limit }));
  } catch (error) {
    next(error);
  }
});

// List/read/stream/stop only — starting a run is never reachable over HTTP.
app.use("/api/runs", requireAdminWhenPublic, createRunsRouter());

// Fixed adapters only (Hermes, OpenClaw, …): no route here accepts a
// command, args, or binary path from the request body.
app.use("/api/agents", requireAdminWhenPublic, createAgentsRouter());

// Team Room: a moderated discussion between Hermes and OpenClaw. Like the
// agents router, it takes no command or path from the request body.
app.use("/api/team-rooms", requireAdminWhenPublic, createTeamRoomsRouter());

// Setup Assistant: check the computer, plan, and run the official installers
// unattended. Distinct from the legacy /api/setup* routes registered above
// (provider onboarding) -- no sub-path here collides with those.
app.use("/api/setup", requireAdminWhenPublic, createSetupRouter());

// Which brain (the person's plan, OpenRouter, or a local model) Claude Code,
// Codex and Cursor use, and the saved OpenRouter key they use it with. Both are
// under /api/, so the local session gate covers them; the key is never returned.
app.use("/api/builders", requireAdminWhenPublic, createBuildersRouter());
app.use("/api/secrets", requireAdminWhenPublic, createSecretsRouter());

// The "Get started" checklist on Home: real state (what is installed, set up,
// signed in, run) plus the person's skip/hide choices. Under /api/, so the
// local session gate covers it like every other route.
app.use("/api/onboarding", requireAdminWhenPublic, createOnboardingRouter());

// Sessions (SP3): each agent's own terminal, in a folder the person picks, and
// their recordings. Local mode only: in the public demo and the admin-token
// public mode every one of these addresses answers 404 not_available.
const sessionManager = getSessionManager();
// OpenClaw approvals (SP4, ruling R16): OpenClaw is asked only while an
// OpenClaw session is open, and an approval is answered only from the
// person's click (POST /api/sessions/approvals/resolve).
const openclawApprovals = createOpenclawApprovals({ manager: sessionManager });
registerShutdownTask("openclaw-approvals", () => openclawApprovals.stop());
// The Safety page's controls for the key and the start switch: cookie-gated like every /api address.
// The two ways in besides the main address: the private connection file ("Programs on this Mac") and the fixed-port door
// ("Another app with a key"). Both are opened and closed to match the switches, and both are taken away when Agent OS quits.
const mcpConnectionFile = createConnectionFile({ getPort: () => port });
const mcpDoor = createLocalDoor();
registerShutdownTask("mcp-connection-file", () => mcpConnectionFile.remove());
registerShutdownTask("mcp-door", () => mcpDoor.close());
process.on("exit", () => mcpConnectionFile.removeSync());
// The plug-in's own server: it opens the page when a question waits, and ends by itself when nobody needs it (plugin-host.js).
const alwaysReady = createAlwaysReady({ home: runtimePaths().root });
const pluginHost = pluginStarted
  ? createPluginHost({
      alwaysReady: { isOn: alwaysReady.isOn, turnOff: alwaysReady.disable, findNewer: alwaysReady.findNewer, remember: alwaysReady.remember },
      getPort: () => port,
      connectionFile: mcpConnectionFile,
      connectionFilePath,
      isStillWaiting: async (id) => (await getTaskManager().get(id))?.state === "waiting_for_yes",
      // A question that Claude Code already shows needs no page; the first Allow does, at once.
      isShownInChat,
      onPairingWaiting,
      probes: {
        tasks: async () => (await getTaskManager().list()).some((task) => ["waiting_for_yes", "installing", "working"].includes(task.state)),
        runs: async () => (await getRunManager().listRuns({ limit: 50 })).some((run) => run.status === "queued" || run.status === "running"),
        sessions: async () => (await sessionManager.list({ liveOnly: true })).length > 0,
        setup: async () => isSetupJobRunning()
      }
    })
  : null;
app.use("/api/always-ready", requireLocalMode, createAlwaysReadyRouter({ alwaysReady, isWindow: (req) => requestIsFromWindow(req, () => port) }));
app.use("/api/mcp-access", requireLocalMode, createMcpAccessRouter({ getPort: () => port, connectionFile: mcpConnectionFile, door: mcpDoor }));
// Tasks handed over by a connected app: the person's Yes or No lives here, behind the session like every /api address.
app.use("/api/tasks", requireLocalMode, createTasksRouter({ manager: getTaskManager(), isWindow: (req) => requestIsFromWindow(req, () => port) }));
app.use("/api/chat-answer", requireLocalMode, createChatAnswerRouter({ isWindow: (req) => requestIsFromWindow(req, () => port) }));
app.use("/api/sessions", requireLocalMode, createSessionsRouter({ manager: sessionManager, approvals: openclawApprovals }));
app.use("/api/recordings", requireLocalMode, createRecordingsRouter({ manager: sessionManager }));
// Agent updates (SP5): which agents have a newer version, and the one service that updates them (a Setup
// job, or a terminal session for Hermes). Local mode only, like the sessions it can start. The checks
// themselves start after the server is listening (below) and stop when Agent OS quits.
app.use("/api/updates", requireLocalMode, createUpdatesRouter({ manager: sessionManager }));
registerShutdownTask("update-checks", () => getUpdateChecks().stop());
// Claude Code's own list of its sessions as a fallback for alerts (SP4, R12): one poller for every
// live Claude Code session, stopped when Agent OS quits.
const claudeAgentsPoller = createClaudeAgentsPoller({ manager: sessionManager });
registerShutdownTask("claude-agents-poll", () => claudeAgentsPoller.stop());

app.get("/api/modules/:id/sessions", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getModuleSessions(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/modules/:id/sessions", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await startModuleSession(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/modules/:id/sessions/:sessionId", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getModuleSession(req.params.id, req.params.sessionId));
  } catch (error) {
    next(error);
  }
});

app.post("/api/modules/:id/sessions/:sessionId/stop", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await stopModuleSession(req.params.id, req.params.sessionId));
  } catch (error) {
    next(error);
  }
});

app.post("/api/modules/:id/sessions/:sessionId/messages", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await messageModuleSession(req.params.id, req.params.sessionId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/installers", requireAdminWhenPublic, (_req, res) => {
  res.json({ installers: listInstallRecipes() });
});

app.post("/api/modules/:id/install", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await prepareInstall(req.params.id, { execute: Boolean(req.body?.execute) }));
  } catch (error) {
    next(error);
  }
});

function rejectParkedSelfModule(res, id) {
  res.status(404).json({
    ok: false,
    error: `${id} is parked for this release.`
  });
}

app.get("/api/self/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    if (isParkedSelfModule(req.params.id)) {
      rejectParkedSelfModule(res, req.params.id);
      return;
    }
    if (!isLocalSelfModule(req.params.id)) {
      res.status(404).json({ ok: false, error: "self module not found" });
      return;
    }
    res.json(await getSelfModuleState(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/:id/items", requireAdminWhenPublic, async (req, res, next) => {
  try {
    if (isParkedSelfModule(req.params.id)) {
      rejectParkedSelfModule(res, req.params.id);
      return;
    }
    if (!isLocalSelfModule(req.params.id)) {
      res.status(404).json({ ok: false, error: "self module not found" });
      return;
    }
    res.status(201).json(await createSelfModuleItem(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/self/:id/items/:itemId", requireAdminWhenPublic, async (req, res, next) => {
  try {
    if (isParkedSelfModule(req.params.id)) {
      rejectParkedSelfModule(res, req.params.id);
      return;
    }
    if (!isLocalSelfModule(req.params.id)) {
      res.status(404).json({ ok: false, error: "self module not found" });
      return;
    }
    res.json(await updateSelfModuleItem(req.params.id, req.params.itemId, req.body || {}));
  } catch (error) {
    if (error && error.statusCode === 404) {
      res.status(404).json({ ok: false, error: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/self/goals/:goalId/loop", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runGoalLoop(req.params.goalId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/seo/:briefId/audit", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runSeoAudit(req.params.briefId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/seo/:briefId/discover", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runSeoDiscovery(req.params.briefId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/seo/:briefId/rank", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runSeoRankSnapshot(req.params.briefId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/self/video/worker", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getVideoWorkerStatus());
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/video/:jobId/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runVideoJob(req.params.jobId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/video/:jobId/queue", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await queueVideoJob(req.params.jobId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/self/video/runs/:runId", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getVideoRun(req.params.runId));
  } catch (error) {
    next(error);
  }
});

app.post("/api/self/video/runs/:runId/cancel", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await cancelVideoRun(req.params.runId));
  } catch (error) {
    next(error);
  }
});

app.get("/api/self/video/runs/:runId/download/:fileName", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const file = await resolveVideoRunOutput(req.params.runId, req.params.fileName);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `attachment; filename="${String(file.downloadName || "download").replace(/"/g, "")}"`);
    sendFileStream(file.filePath, res, next);
  } catch (error) {
    next(error);
  }
});

app.get("/api/connections", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getConnections());
  } catch (error) {
    next(error);
  }
});

app.post("/api/connections/:id/configure", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureConnection(req.params.id, req.body?.fields || {}, { confirm: req.body?.confirm === true }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/connections/:id/test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await testModule(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.get("/api/local-agents", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getLocalAgentDashboardStatus());
  } catch (error) {
    next(error);
  }
});

app.get("/api/product/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    const agents = await getLocalAgentDashboardStatus();
    const memory = await getMemoryState().catch(() => null);
    const chatTried = Boolean(
      memory?.memories?.some((item) =>
        item?.namespace === "agent-runs" ||
        (Array.isArray(item?.tags) && item.tags.includes("agent-run"))
      )
    );
    const demoPublic = isDemoPublic();
    const live = demoPublic ? null : await getLiveStatus();
    res.json({
      ok: true,
      hosted: false,
      edition: demoPublic ? "public-demo" : "local-v1",
      demoPublic,
      liveChat: Boolean(live?.liveChat),
      badge: demoPublic ? DEMO_BADGE : live?.badge || null,
      name: "Agent OS",
      publicSummary: demoPublic
        ? `${DEMO_BADGE}. Simulated agents only. Your Claude, Cursor, Codex, and Hermes are not connected.`
        : live?.liveChat
          ? "Live operator mode on this machine. Chat and missions call OmniRoute, Hermes, or OpenClaw when those backends are configured. Dry-run stays available."
          : "Local-first dashboard. Dry-run by default. Not a hosted multi-tenant app.",
      port,
      bind: bindHost,
      env: {
        loaded: Boolean(envFile.loaded),
        publicMode: process.env.HERMES_AGENT_OS_PUBLIC_MODE === "1",
        requireAuth: process.env.HERMES_AGENT_OS_REQUIRE_AUTH === "1",
        demoPublic
      },
      executionGate: agents.executionGate,
      agents: agents.summary,
      firstRun: demoPublic
        ? [
            { id: "runtime", label: "Public demo is up", done: true, detail: `Listening on ${bindHost}:${port}. ${DEMO_BADGE}.` },
            { id: "fleet", label: "Demo fleet online", done: true, detail: "Simulated agents are labeled Demo. Your real Claude is not connected." },
            { id: "chat", label: "Run a simulated timeline", done: chatTried, detail: "Unified Chat returns a multi-step plan and can write a sandbox note." },
            { id: "exec", label: "Host shell stays locked", done: !agents.executionGate.enabled, detail: agents.executionGate.publicSummary }
          ]
        : [
        { id: "runtime", label: "Runtime is up", done: true, detail: `Listening on port ${port}.` },
        { id: "env", label: "Optional .env loaded", done: Boolean(envFile.loaded), detail: envFile.loaded ? "Local .env values applied without overriding the process environment." : "Copy .env.example to .env only if you need keys. The app runs without it." },
        {
          id: "chat",
          label: live?.liveChat ? "Send a live chat turn" : "Try Unified Chat in dry-run",
          done: chatTried,
          detail: chatTried
            ? "At least one agent handoff is in local Memory."
            : live?.liveChat
              ? "Hermes and OpenClaw call the live lane. Leave the dry-run toggle on when you only want a plan."
              : "Claude and Hermes return dry-run plans until AGENT_OS_LIVE_CHAT=1."
        },
        {
          id: "exec",
          label: live?.liveChat ? "Live lane" : "Keep live execution off",
          done: live?.liveChat ? true : !agents.executionGate.enabled,
          detail: live?.liveChat
            ? "AGENT_OS_LIVE_CHAT is on. Native CLIs still need HERMES_AGENT_OS_ENABLE_EXEC=1."
            : agents.executionGate.publicSummary
        }
      ]
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/workspace", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await listWorkspaceFiles({
      query: req.query?.query,
      kind: req.query?.kind
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/workspace/file", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getWorkspaceFile(String(req.query?.id || "")));
  } catch (error) {
    next(error);
  }
});

app.get("/api/workspace/raw", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const file = await resolveWorkspaceFile(String(req.query?.id || ""));
    streamWorkspaceFile(file, res, next);
  } catch (error) {
    next(error);
  }
});

app.post("/api/workspace/files", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await writeWorkspaceText(req.body || {}, { savedBy: "you" }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/workspace/vault/export", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await exportVaultMarkdown());
  } catch (error) {
    next(error);
  }
});

app.get("/api/agent-os/codex/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getCodexApiStatus());
  } catch (error) {
    next(error);
  }
});

app.post("/api/agent-os/codex/test", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await testCodexApi());
  } catch (error) {
    next(error);
  }
});

app.post("/api/agent-os/codex/preview", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runCodexPreview(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/agent-os/api-integrations", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await listApiIntegrations());
  } catch (error) {
    next(error);
  }
});

app.post("/api/agent-os/api-integrations/:id/configure", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await configureApiIntegration(req.params.id, req.body?.fields || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/agent-os/api-integrations/:id/test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await testApiIntegration(req.params.id, req.body?.fields || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/workflows", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json({ workflows: await listWorkflows() });
  } catch (error) {
    next(error);
  }
});

app.post("/api/workflows", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await saveWorkflow(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/agent-os/workflows/generate", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.status(201).json(await generateAgentWorkflow(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/agent-os/workflows/refine", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await refineAgentWorkflow(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/workflows/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const workflow = await getWorkflow(req.params.id);
    if (!workflow) {
      res.status(404).json({ ok: false, error: "workflow not found" });
      return;
    }
    res.json(workflow);
  } catch (error) {
    next(error);
  }
});

app.put("/api/workflows/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await saveWorkflow({ ...(req.body || {}), id: req.params.id }));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/workflows/:id", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await deleteWorkflow(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/workflows/:id/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runWorkflow(req.params.id, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/workflows/:id/runs/:runId", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const run = await getWorkflowRun(req.params.id, req.params.runId);
    if (!run) {
      res.status(404).json({ ok: false, error: "run not found" });
      return;
    }
    res.json(run);
  } catch (error) {
    next(error);
  }
});

app.get("/api/workflows/:id/runs/:runId/events", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const events = await getWorkflowRunEvents(req.params.id, req.params.runId);
    if (!events) {
      res.status(404).json({ ok: false, error: "run not found" });
      return;
    }
    if (String(req.get("accept") || "").includes("text/event-stream")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });
      for (const event of events.events) {
        res.write(`event: ${event.type || "workflow_event"}\n`);
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.write("event: run_status\n");
      res.write(`data: ${JSON.stringify({ workflowId: events.workflowId, runId: events.runId, status: events.status, eventCount: events.eventCount })}\n\n`);
      res.end();
      return;
    }
    res.json(events);
  } catch (error) {
    next(error);
  }
});

app.get("/api/workflows/:id/runs/:runId/replay", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const replay = await getWorkflowRunReplay(req.params.id, req.params.runId);
    if (!replay) {
      res.status(404).json({ ok: false, error: "run not found" });
      return;
    }
    res.json(replay);
  } catch (error) {
    next(error);
  }
});

app.post("/api/workflows/:id/runs/:runId/resume", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await resumeWorkflowRun(req.params.id, req.params.runId, req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/export/prepare", async (req, res, next) => {
  try {
    if (isPackaged) {
      res.status(409).json({ error: "not_available_in_desktop_app" });
      return;
    }
    assertAdminToken(req);
    res.json(await prepareExport({ sourceRoot: root, requestedBy: "api" }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/builder/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getBuilderStatus());
  } catch (error) {
    next(error);
  }
});

app.get("/api/builder/bootstrap", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getBuilderBootstrap());
  } catch (error) {
    next(error);
  }
});

app.post("/api/builder/bootstrap/prepare", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await prepareBuilderBootstrap(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/builder/smoke-test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runBuilderSmokeTest(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/builder/start", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await startBuilderSupervisor());
  } catch (error) {
    next(error);
  }
});

app.post("/api/builder/stop", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await stopBuilderSupervisor());
  } catch (error) {
    next(error);
  }
});

app.get("/api/builder/logs", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getBuilderLogs({ limit: req.query?.limit }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/builder/replay-overlay", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await getBuilderReplayOverlay(req.query.workflowId, req.query.runId));
  } catch (error) {
    next(error);
  }
});

// Compatibility aliases for the previous dashboard build.
app.get("/api/integrations", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    const [status, modules] = await Promise.all([getOsStatus(), getModules()]);
    res.json(modulesToLegacySnapshot(status, modules));
  } catch (error) {
    next(error);
  }
});

app.get("/api/connections/templates", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getConnections());
  } catch (error) {
    next(error);
  }
});

app.post("/api/integrations/:id/test", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await testModule(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/agents/:id/message", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const message = String(req.body?.message || "").trim();
    if (!message) {
      res.status(400).json({ ok: false, error: "message is required" });
      return;
    }
    res.json(await runModule(req.params.id, { message }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/live/status", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getLiveStatus());
  } catch (error) {
    next(error);
  }
});

app.post("/api/live/chat", requireAdminWhenPublic, async (req, res, next) => {
  try {
    const result = await dispatchLiveChat(req.body || {});
    res.status(result.mode === "invalid" ? 400 : 200).json(result);
  } catch (error) {
    next(error);
  }
});

app.post("/api/live/mission", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runLiveMission(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/demo/status", requireAdminWhenPublic, (_req, res) => {
  res.json(publicDemoStatus(isDemoPublic()));
});

app.post("/api/demo/chat", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runPublicDemoChat(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/demo/timeline", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runPublicDemoTimeline(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/demo/machine/preview", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runPublicDemoMachine(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.get("/api/demo/builder", requireAdminWhenPublic, async (_req, res, next) => {
  try {
    res.json(await getPublicDemoBuilder());
  } catch (error) {
    next(error);
  }
});

app.post("/api/demo/builder", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await savePublicDemoBuilder(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.post("/api/demo/builder/run", requireAdminWhenPublic, async (req, res, next) => {
  try {
    res.json(await runPublicDemoBuilder(req.body || {}));
  } catch (error) {
    next(error);
  }
});

app.use(express.static(dist));

app.get("*", (_req, res) => {
  res.sendFile(path.join(dist, "index.html"));
});

app.use((error, _req, res, _next) => {
  // express.json() rejects unreadable JSON with the raw request text in
  // error.body, and its message quotes the start of that text, which could be
  // a pasted API key. Never echo or log either of them.
  if (typeof error?.type === "string" && typeof error?.body === "string") {
    console.error(`Request body rejected (${error.type}).`);
    res.status(error.status || 400).json({ ok: false, error: "The request body could not be read." });
    return;
  }
  console.error(error);
  res.status(error?.status || 500).json({
    ...(error?.body && typeof error.body === "object" ? error.body : {}),
    ok: false,
    error: error?.message || "Internal server error",
    audit: error?.audit
  });
});

// A data folder Agent OS never used before starts with "Full autonomy" ON (an update of an older install is left as it was). This is
// the very first write to the folder's config, before the clean-stop marker below (tasks/full-autonomy.js).
if (isLocalMode()) await turnOnForNewInstall();

// FIRST of all (macOS, local mode): was the last end a normal one? If not, every chat pairing and "let apps start" are dropped,
// before anything reads them and before the server answers its first request (tasks/clean-stop.js).
if (isLocalMode()) {
  try {
    await checkCleanStart();
  } catch (error) {
    console.error(error);
  }
}

// Sessions (planning decision Q13): a session still marked live on disk
// belonged to a server that is gone now. Mark it "ended (Agent OS quit)"
// BEFORE listening, so no request (and no reopened window) ever sees it as
// running; then keep the recordings under their 1 GB cap. A failure is logged
// and the server still starts. Local mode only: sessions do not exist in the
// public demo or the admin-token public mode, so nothing there rewrites a
// meta.json or removes a recording.
if (isLocalMode()) {
  try {
    await sessionManager.recoverStaleSessions();
  } catch (error) {
    console.error(error);
  }
  try {
    await enforceRecordingCap();
  } catch (error) {
    console.error(error);
  }
  // A handed task from before the restart may still keep the lock (tasks/lock.js), so that is known before the first request.
  await getTaskManager().load();
}

const server = app.listen(port, bindHost, () => {
  // With PORT=0 the OS just picked a free port; every later reader of
  // `port` (closures above, and this callback) sees this updated value.
  port = server.address().port;
  // The OpenRouter sign-in needs the real port to build its callback address.
  setServerPort(port);
  console.log(`AGENT_OS_READY:${port}`);
  const demoPublic = isDemoPublic();
  console.log(
    demoPublic
      ? `Agent OS public demo · sandboxed http://${bindHost}:${port}`
      : `Agent OS (local v1, dry-run default) http://${bindHost}:${port}`
  );
  // The launch link is printed only for a person who starts the server by hand. The plug-in's server prints it nowhere:
  // nothing it writes (output, log) may carry the launch token.
  if (!demoPublic && !authRequired() && !pluginStarted) {
    console.log(loginLine(port, bindHost));
  }
  startSchedulerLoop();
  // Any run left "running"/"queued" on disk belonged to a process that is
  // gone now; mark it interrupted instead of leaving stale state around.
  getRunManager().recoverStaleRuns().catch((error) => console.error(error));
  // Handed tasks that were waiting or working when the last process died: say so on their records.
  getTaskManager().recover().catch((error) => console.error(error));
  // Now the real port is known: write the connection file (if "Programs on this Mac" is on) and open the door (if a key is set).
  // A problem is shown on the Safety page, never printed (nothing here may carry a key).
  // The plug-in's server: "Programs on this Mac" is on from the start on a new computer (installing the plug-in was the
  // person's choice); a person who switched it off keeps it off. Then the connection file is written, as below.
  const ways = async () => {
    if (pluginHost && (await localConnectIsUndecided().catch(() => false))) await setMcpLocalConnect(true).catch(() => {});
    await mcpConnectionFile.sync().catch(() => {});
    await mcpDoor.sync().catch(() => {});
  };
  ways();
  if (pluginHost) {
    pluginHost.start();
    onQuestionWaiting((id) => void pluginHost.onQuestion(id).catch(() => {}));
    // Started only so that the person can get to the page (see self-start.mjs openWhileOff).
    if (process.env.AGENT_OS_OPEN_PAGE === "1") void pluginHost.openPage({ explicit: true }).catch(() => {});
  }
  // Same for Team Rooms that were mid-discussion when the last process died.
  recoverStaleRooms().catch((error) => console.error(error));
  // Planning decision Q23: start reading the login shell's environment now,
  // in the background. It never delays AGENT_OS_READY (printed above); the
  // first new session waits for it (10 s at most). Sessions exist only in
  // local mode, so nothing runs in the public demo or public mode.
  if (isLocalMode()) getLoginShellEnv().catch((error) => console.error(error));
  // SP5: ask, read-only, whether each agent has a newer version, now and then every 24 hours. Only in local
  // mode (the updates routes exist only there). start() does nothing unless updateChecksEnabled() (checks.js):
  // the desktop app and `npm run dev` turn it on, a plain `node server/index.js` (every test server) does not.
  if (isLocalMode()) getUpdateChecks().start();
});

// The sessions WebSocket (/api/sessions/:id/attach). Express middleware never
// runs for an upgrade request, so ws.js makes its own checks (spec Security 1)
// and refuses every other upgrade with 403.
attachSessionsUpgrade(server, { getPort: () => port, manager: sessionManager });

installShutdownHandlers(server);
