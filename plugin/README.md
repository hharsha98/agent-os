# Agent OS plug-in

A small extra for Claude Code, Codex and Cursor (now Grok Build). It has no logic of its own. It brings three things:

- the connection to Agent OS, so you don't have to add it by hand,
- a skill (written instructions for the AI) that says when and how to hand over a task, also when the AI is stuck by itself,
- in Claude Code, a row above the prompt with a **Hand over to Agent OS** button, and a question in the chat with the exact task: **Hand over** or **I do it myself**. The first time, Agent OS asks once whether that button may count as your Yes (the same 4-digit code shows on both sides). After that one click starts the task, also one that uses your mouse and keyboard. You can take it back under Safety. The very first question of a new installation, very long texts and texts with hidden characters are answered on the Agent OS page.

You don't need the plug-in. The connection alone does the same work: see [Connect the Agent OS MCP server](../docs/CONNECT-MCP.md). Use one of the two, not both, or every tool shows up twice.

## Before you install

- You need a computer with Node 22 or newer (`node --version` shows it). The small start script looks for it in the usual places, also when the program that starts the plug-in has none on its PATH. If none is found, the plug-in says so in one sentence in the chat.
- You do **not** need the Agent OS app. If it is running, the plug-in uses it. If not, the plug-in starts Agent OS by itself in the background the first time a task is handed over, and opens its page in your normal browser. There, the first question has a button that reads "Yes, allow and start": that one click also lets Agent OS run agents (level 1). You can turn it off any time under Safety.

## How it starts and ends

- **Start.** The first time the AI hands over a task and no Agent OS answers, the plug-in copies its server to a private folder inside the Agent OS data folder (`plugin-app/`) and starts it there, in the background. Several programs asking at the same moment start exactly one server. What the server prints goes to a private log file in the data folder.
- **Your click.** When a question is waiting and no Agent OS page is open, the page opens in your browser at an address that works once. If a page is already open, you get a notification that says "A question is waiting in Agent OS" (on a Mac) instead. Nothing starts before your click, on the page or in the chat question. What that click can and cannot promise is written openly in [SECURITY.md](../SECURITY.md).
- **End.** The server ends by itself after 30 minutes with nothing waiting or working, no page open and no call from a program. It also ends, once nothing works, when the plug-in has been removed or when the Agent OS app has taken over.
- **After you remove the plug-in.** Claude Code may leave the old folder in place and mark it with a small `.orphaned_at` file; that counts as removed too. The server ends by itself when idle (it waits while a page or a chat call was seen in the last two minutes) and takes away its key file, its lock and its copy. What stays is the Agent OS data folder (`~/.hermes-agent-os`, or the folder you chose): your settings, the list of tasks and the log. Delete that folder yourself if you want everything gone.

## Full autonomy (on for a new install)

A new install starts with **Full autonomy** on. A full task of Hermes or OpenClaw then works as if it were you: every app, file, website you are signed in to, command and connection. It can send, buy, change and delete, and a bad web page or file could trick it. Agent OS does not check or ask in between. You still give one Yes per task, and you can press Stop at any time. Full tasks (the whole computer) are for the Mac only.

If you update from an earlier version, nothing is switched on for you: it stays as it was. To restrict it, turn Full autonomy off under Safety. Agent OS then watches a full task step by step, keeps the helper out of password apps and Agent OS itself, asks before it uses a terminal, another AI app or System Settings, and ends the task after 30 minutes. More in [SECURITY.md](../SECURITY.md).

## Always ready (optional, Mac only)

Apps that cannot start Agent OS themselves, such as LoopBay, reach it only at the fixed address `127.0.0.1:47329` with a key. For them there is a switch under Safety, Connected apps: **Always ready**. It is off until you turn it on, and only in the Agent OS window.

- **What it writes.** `~/Library/LaunchAgents/dev.agentos.plugin.plist` (only you can read it; it runs a starter once at login, with no KeepAlive) and, in the Agent OS data folder, `always-ready/start.mjs` plus `always-ready/plugin.json` (which plug-in folder it came from). No key, token or link is in any of them.
- **What happens.** At login the starter starts Agent OS through the same code as the plug-in (one server only, from the private copy) and ends. While it is on, the server does not end for being idle. It still ends when another Agent OS (the app) takes over, and when the plug-in was removed: then the entry, the starter and the copy are taken away first.
- **Updates.** Claude Code may keep each plug-in version in its own folder. A vanished (or marked as left behind) folder with a newer version beside it counts as an update: nothing is removed, the starter looks at the new folder. A folder that stays gone or marked for a few minutes with no newer one counts as removed.
- **Off.** The switch removes the entry and the starter; Agent OS then ends when idle again. Off works at any time, also when the files are already gone.
- **By hand.** `launchctl bootout gui/$(id -u)/dev.agentos.plugin`, then delete `~/Library/LaunchAgents/dev.agentos.plugin.plist` and the folder `always-ready/` in the data folder.

Do not install it next to another plug-in called agent-os in the same program: the second one would replace the first.

## Install

| Program | Commands |
| --- | --- |
| Claude Code | `claude plugin marketplace add hharsha98/agent-os#plugin`, then `claude plugin install agent-os@agent-os` |
| Codex | `codex plugin marketplace add hharsha98/agent-os --ref plugin`, then `codex plugin add agent-os@agent-os` |
| Cursor (now Grok Build) | `git clone --depth 1 --branch plugin https://github.com/hharsha98/agent-os.git ~/.cursor/plugins/local/agent-os`, then start Cursor again |

The branch `plugin` holds the ready-built plug-in with the Agent OS server inside. The folder `plugin/` on `main` is only its source: without the server part it cannot start Agent OS by itself.

Then ask in a chat: "Ask Hermes to read https://example.com and tell me its headline." The question appears in the Agent OS window, and nothing starts before you press Yes.

## For developers

`npm run build` and then `npm run build:plugin` write the complete plug-in (this folder plus the server bundle in `server/app/`) to `build/plugin/`, which is not in git. Add that folder as a local marketplace to try it. `npm run plugin:branch` puts it as one commit on the local branch `plugin` (it never pushes); pushing that branch is what gives other people the new version.

`server/agent-os-mcp.mjs` is generated. Don't edit it: change `server/runtime/mcp/stdio.mjs` and run `node scripts/build-mcp-stdio.mjs`. A test fails when the two differ.
