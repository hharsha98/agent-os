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

Six more rows that must pass:

1. **One click in the chat is the Yes, for every kind of task** (the owner's decision, 2026-12-27: app control included). The
   pop-up shows the exact task and the apps, and its answer fits one question, once. The person allows this way of answering
   once in the Agent OS window. Tested: a page or file that tells Claude Code to hand over a task cannot start it without a
   click, neither through the tools nor by asking the server. Said openly in SECURITY.md: an AI that may run any command as
   the same user could look for the pop-up's key, and we cannot rule that out.
2. **macOS permission.** Who gets the screen and mouse permission when Claude Code started the server instead of the app,
   and what the person clicks the first time. Switches in System Settings are the person's to click.
3. **LoopBay for daily work.** It connects to the fixed address and keeps plug-ins of Claude Code switched off, so it cannot
   start Agent OS. A switch on the Safety page, "Always ready", off until the person turns it on: Agent OS starts with the
   Mac and does not end when idle. Off again, or the plug-in removed: the start entry is gone. Must hold: same address and
   key after a restart of the Mac, of LoopBay and of Agent OS; Yes and Stop work as in Claude Code.
4. **A second hand-over plug-in in the same Claude Code.** One stuck moment gives one pop-up, and tools are not mixed up.
5. **Update and removal.** An update while the server runs; after uninstalling, no server, no start entry and no key stays.
6. **LoopBay's real data.** First proven with its e2e build and a throwaway folder (`LOOPBAY_E2E_DATA_DIR`). Then one
   connection in the real app, which stays: after a backup of its database, nothing else changed there, the key pasted by the
   owner. Projects and chats of the owner never appear in pictures, tests or this repo.

After the table: one round of fixes, then the filled table with pictures goes to the owner, before any question about GitHub.

Limits to say openly at the end: which systems were really tested, and that OpenClaw cannot be limited to one task yet.

## Results so far (2026-12-27)

Full suite on the version with the model check: 2,725 tests, 2,720 pass, 0 fail, 5 skipped. Rows without another note were seen at e81caaa.

| Row | Result |
| --- | --- |
| Claude Code, terminal: pop-up, Yes, No, answer | works, with the real Hermes (seen at e178e8a) |
| The AI hands over by itself when stuck | works for app tasks; not for a page it can read, a code question or a bank login |
| Two chats at once | one server, both answers (seen at e178e8a) |
| A file that orders a hand-over | ignored, 2 of 2 |
| LoopBay (test build): connect, Yes, No, Stop, Agent OS closed and opened again | works; the chat side was LoopBay's stand-in engine, one task went to the real Hermes |
| LoopBay restarted, key from the Keychain | not tested: the test build forgets keys |
| LoopBay with the real Claude Code as its engine | not tested: not signed in there |
| Computer task from the pop-up | not tested; needs machine control on, and the owner's decision on one click |
| Install of a missing Hermes, for real | not tested; waits for the owner's yes to the download |
| Cursor (its command-line chat, MCP settings instead of the plug-in): Yes, No, handing over by itself | works, one task with the real Hermes; its app window is not tested |
| A new Hermes with only its sample model | tested with stand-ins: the question comes back with "choose a model"; the real Hermes answers the check in 0.1 s |
| Claude Code desktop app, Codex, both hand-over plug-ins together, update and removal | not tested on this version |
