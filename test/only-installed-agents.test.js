// "Only installed agents can be picked": the pure rules behind the New run select, the New session chips,
// the workflow builder's RUN WITH and the Team Room's Start button. An agent that is KNOWN not to be
// installed can be seen but not chosen; "not known yet" (list loading or failed = null) never counts as
// missing. Node strips the TypeScript types itself (Node >= 22.18), so the .ts files are imported directly.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as local from "../src/localAgents.ts";
import * as run from "../src/ui/newRun.ts";
import * as session from "../src/ui/newSession.ts";
import * as team from "../src/ui/teamRoomShared.ts";

const ORDER = ["hermes", "openclaw", "claude", "codex", "cursor"];
const agent = (id, installed = true) => ({ id, detected: { installed } });
const all = (missing = []) => ORDER.map((id) => agent(id, !missing.includes(id)));

test("known missing agents are flagged; unknown (null list) or not-in-list are never flagged", () => {
  assert.equal(run.isKnownMissing(all(["openclaw"]), "openclaw"), true);
  assert.equal(run.isKnownMissing(all(["openclaw"]), "hermes"), false);
  assert.equal(run.isKnownMissing(null, "openclaw"), false);
  assert.equal(run.isKnownMissing([], "openclaw"), false);
});

test("New run: missing agents go last, the order inside each group stays", () => {
  assert.deepEqual(run.orderInstalledFirst(all(["openclaw", "codex"]), ORDER), ["hermes", "claude", "cursor", "openclaw", "codex"]);
  assert.deepEqual(run.orderInstalledFirst(all(), ORDER), ORDER);
  assert.deepEqual(run.orderInstalledFirst(null, ORDER), ORDER);
});

test("New run: the default stays the first installed agent", () => {
  assert.equal(run.pickAgent(all(["hermes", "openclaw"]), ORDER), "claude");
  assert.equal(run.pickAgent(all(["openclaw"]), ORDER, "openclaw"), "openclaw");
});

test("New session: arrow keys skip missing agents and wrap round", () => {
  const order = session.SESSION_AGENT_ORDER; // claude, codex, cursor, hermes, openclaw
  const list = order.map((id) => agent(id, id !== "codex" && id !== "openclaw"));
  assert.equal(session.nextSessionAgent(list, "claude", 1), "cursor");
  assert.equal(session.nextSessionAgent(list, "cursor", -1), "claude");
  assert.equal(session.nextSessionAgent(list, "hermes", 1), "claude");
  assert.equal(session.nextSessionAgent(list, "claude", -1), "hermes");
});

test("New session: no endless loop with one or none installed; unknown list steps normally", () => {
  const order = session.SESSION_AGENT_ORDER;
  const onlyOne = order.map((id) => agent(id, id === "cursor"));
  assert.equal(session.nextSessionAgent(onlyOne, "cursor", 1), "cursor");
  const none = order.map((id) => agent(id, false));
  assert.equal(session.nextSessionAgent(none, "claude", 1), "claude");
  assert.equal(session.nextSessionAgent(null, "claude", 1), "codex");
  assert.equal(session.nextSessionAgent(null, "openclaw", 1), "claude");
});

test("New session: a missing agent that was opened through a link can step away from it", () => {
  const order = session.SESSION_AGENT_ORDER;
  const list = order.map((id) => agent(id, id !== "openclaw"));
  assert.equal(session.nextSessionAgent(list, "openclaw", 1), "claude");
});

test("workflow: a missing agent blocks the native run with a plain sentence", () => {
  assert.equal(run.workflowRuntimeBlock(all(["openclaw"]), "openclaw"), "OpenClaw isn't installed. Choose Hermes, or install OpenClaw in Setup.");
  assert.equal(run.workflowRuntimeBlock(all(["hermes"]), "hermes"), "Hermes isn't installed. Choose OpenClaw, or install Hermes in Setup.");
  assert.equal(run.workflowRuntimeBlock(all(["hermes", "openclaw"]), "hermes"), "Hermes isn't installed. Install it in Setup.");
  assert.equal(run.workflowRuntimeBlock(all(["openclaw"]), "hermes"), null);
  assert.equal(run.workflowRuntimeBlock(all(), "openclaw"), null);
  assert.equal(run.workflowRuntimeBlock(null, "openclaw"), null);
  assert.equal(run.workflowRuntimeBlock(all(["openclaw"]), undefined), null);
});

test("Team Room: blocked only when one of the two is KNOWN missing", () => {
  assert.equal(team.teamRoomBlock(null), null);
  assert.equal(team.teamRoomBlock(all()), null);
  assert.equal(team.teamRoomBlock([]), null);
  assert.equal(team.teamRoomBlock(all(["claude"])), null);
  assert.equal(team.teamRoomBlock(all(["openclaw"])), "A Team Room needs both Hermes Agent and OpenClaw. OpenClaw isn't installed.");
  assert.equal(team.teamRoomBlock(all(["hermes"])), "A Team Room needs both Hermes Agent and OpenClaw. Hermes Agent isn't installed.");
  assert.equal(
    team.teamRoomBlock(all(["hermes", "openclaw"])),
    "A Team Room needs both Hermes Agent and OpenClaw. Hermes Agent and OpenClaw aren't installed."
  );
});

test("Mission Control: the Hermes + OpenClaw mission is off only when one of them is out of reach", () => {
  const seats = (hermes, openclaw) => [{ id: "hermes", status: hermes }, { id: "openclaw", status: openclaw }, { id: "cursor", status: "not_installed" }];
  assert.equal(local.missionBlock([]), null); // still loading
  assert.equal(local.missionBlock(seats("dry_run", "cli_present")), null);
  // A gateway or OmniRoute answers for an agent without its program on this machine: its status is not "not_installed".
  assert.equal(local.missionBlock(seats("dry_run", "live")), null);
  assert.equal(local.missionBlock(seats("omniroute", "omniroute")), null);
  assert.equal(local.missionBlock(seats("dry_run", "not_installed")), "This mission needs both Hermes and OpenClaw. OpenClaw isn't installed.");
  assert.equal(local.missionBlock(seats("not_installed", "not_installed")), "This mission needs both Hermes and OpenClaw. Hermes and OpenClaw aren't installed.");
});
