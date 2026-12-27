# Agent OS plug-in

A small extra for Claude Code, Codex and Cursor (now Grok Build). It has no logic of its own. It brings three things:

- the connection to Agent OS, so you don't have to add it by hand,
- a skill (written instructions for the AI) that says when and how to hand over a task, also when the AI is stuck by itself,
- in Claude Code, a row above the prompt with a **Hand over** button. It writes the start of a request into the prompt box and sends nothing.

You don't need the plug-in. The connection alone does the same work: see [Connect the Agent OS MCP server](../docs/CONNECT-MCP.md). Use one of the two, not both, or every tool shows up twice.

## Before you install

- Agent OS is installed and open, and under Safety, Connected apps (MCP) these two switches are on: "Let programs on this Mac connect" and "Let connected apps start runs and ask for tasks".
- Node 20 or newer is installed (`node --version` shows it). Node is the program that runs the small helper file in `server/`.

## Install

| Program | Commands |
| --- | --- |
| Claude Code | `claude plugin marketplace add hharsha98/agent-os`, then `claude plugin install agent-os@agent-os` |
| Codex | `codex plugin marketplace add hharsha98/agent-os`, then `codex plugin add agent-os@agent-os` |
| Cursor (now Grok Build) | Copy this folder to `~/.cursor/plugins/local/agent-os`, then start Cursor again |

Then ask in a chat: "Ask Hermes to read https://example.com and tell me its headline." The question appears in the Agent OS window, and nothing starts before you press Yes.

## For developers

`server/agent-os-mcp.mjs` is generated. Don't edit it: change `server/runtime/mcp/stdio.mjs` and run `node scripts/build-mcp-stdio.mjs`. A test fails when the two differ.
