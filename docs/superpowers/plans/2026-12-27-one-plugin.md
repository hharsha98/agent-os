# Plan: Agent OS as one plug-in

**Goal.** Install one plug-in in Claude Code, Codex or Cursor. When the AI is stuck, it offers "Hand over to Agent OS".
One click, a helper (Hermes) does the task, the result comes back into the same chat. No desktop app is needed.

**Rules.** One writer per file. All work is local; anything that goes to GitHub needs the owner's yes in their own chat,
after a diff summary and a scan. The person's real Hermes, its profiles, the installed app and `~/.hermes-agent-os`
stay untouched: tests use a throwaway home folder. Nothing is called done from unit tests alone.

## Steps

| # | Step | Who | Done when |
| --- | --- | --- | --- |
| 1 | MCP server, hand-over to Hermes, plug-in files | MCP session | its list is finished and it names a commit |
| 2 | Install a missing Hermes after one Yes | desktop session | tests green, card seen in a browser, rebased on step 1 |
| 3 | The plug-in starts Agent OS by itself | desktop session | works with no app running, also without Node on the PATH (starts, or one plain sentence) |
| 4 | Pop-up "Hand over to Agent OS" when the AI is stuck | MCP session | one click in the real Claude Code, no second Yes; Codex and Cursor bring the page to the front |
| 5 | Full test (below) | both, crosswise: nobody signs off their own part | every row passed or named as not tested |
| 6 | Final version: diff summary, scan, the owner's yes | desktop session | published only after that yes |
| 7 | Access level `full` (files and commands in a fenced copy) | desktop session | later, own design; not part of the first final version |

## Points step 3 must solve

- No Node on the computer: a starter that needs no Node, and one plain sentence that says what is missing.
- Without the terminal part (node-pty) everything except the terminal page still works.
- The launch link never appears in a tool result, the chat, a log or the program's output.
- One server only: two clients starting at once, an old lock file, the desktop app already running.
- It keeps running after the chat closes while a task works or waits, and ends when nobody needs it.

## Full test (step 5)

Every row is done with the real program and a throwaway Agent OS folder. Record what was seen, not what should happen.

| Program | Connects by | Must be seen |
| --- | --- | --- |
| Claude Code, terminal | plug-in | all of the list below |
| Claude Code, a second session at the same time | plug-in | uses the same server, no second one |
| Claude Code desktop app | plug-in | pop-up, one task, answer |
| LoopBay | fixed address and key | connect, one task with Yes, one with No, answer |
| Codex | plug-in | one task, answer (sparingly: small quota) |
| Cursor | plug-in | one task, answer |

The list: AI gets stuck and the pop-up appears by itself; Hand over; I do it myself; answer comes back and the chat goes on;
Stop; ten minutes without an answer; a web task; an app task (Calculator); Hermes missing -> install card -> task goes on;
Hermes without an AI model; Agent OS closed; chat closed while a task works; level 0 refuses; restart of the Mac's server.

Limits to say openly at the end: which systems were really tested, and that OpenClaw cannot be limited to one task yet.
