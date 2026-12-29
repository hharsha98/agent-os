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
| 7 | Access level `full`: web, files, commands and screen in one task, one Yes per task, Mac only | desktop session | being built (owner asked for it on 2026-12-28) |
| 8 | OpenClaw takes handed tasks (talk, web, full without the screen), and one hand-on: when one helper gets stuck, the other goes on with its notes, under the same Yes, access and time limit. No hand-on after Stop, after a refused step, or before the first helper has really ended | desktop session | being built |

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
| Full access, questions off (32fd487, real Hermes): open System Settings, click a page in its side bar | works: one Yes, no other question, 28 s; both steps written down as done without asking; no setting changed |
| Full access, questions off (32fd487, real OpenClaw): the same | works: one Yes, no other question, 20 s; no setting changed |
| Full access: OpenClaw stuck, Hermes goes on (staged by the task text) | works: Hermes took over 11 s after the start, read the note, answer after 39 s, one Yes |
| Web access: Hermes stuck, OpenClaw goes on (staged by the task text) | works: answer after 19 s, one Yes. With full access Hermes hands on only when it could not start before any tool ran; that case is tested with stand-ins only |
| Full access, questions on (b4640ba, real Hermes): a key press in System Settings right after a switch to it | works: got its own question, No was obeyed |
| Full access, questions on (52de1e9, real OpenClaw): open System Settings Yes, click No | works: the Yes was accepted, the No was obeyed, nothing left running, one run |
| First Yes in a real set-up | passed 2026-12-28 at af6993b: Yes on the page, Hermes answered in about 5 s, the answer came back to the chat |
| The question left open in the Claude desktop app | bug: after it expired the pop-up stayed open and give_task kept waiting. Fix written, real 10-minute check still open |
| OpenClaw 2026.12.22 installed through Setup | installed; the model step failed twice: Setup changes a setting while OpenClaw's service is still restarting. Finished by hand with the same two commands, then it answered in about 5 s. Fix being built |
| OpenClaw limited per task (`agent exec`, tested by hand) | talk: no tools; web: a page yes, a file no; full: files and commands work. SIGTERM ends the running command within about 1 s, SIGKILL leaves it running. No screen control without its Mac app |
| Full access with the real Hermes (8a8390d): a file, a web page, Calculator and a new file in one task | passed in 65 s after one Yes on the page: 58 x 17 = 986 read from the window, result file correct. Quitting Calculator by script was refused as a risky step, and Hermes said it was still open |
| Full access, Stop while commands run (8a8390d) | passed: a background command and one Hermes was waiting for were both gone within a second, and Hermes confirmed the end |
| Full access, changes over HTTP while it works (8a8390d) | refused with 409: Yes to a task, machine control on, allow-start on, a second task. The message for the second task is readable since 2708d0f (seen live) |
| Safety review of full access by another session | 3 serious and 2 medium holes found in 8a8390d; fixed in 405fdf6 and 011267e; its attack script and one more (Agent OS killed in the middle, keys forged before and after the restart) are all refused. Second review asked for |
| Hand-on with the real helpers (011267e, web) | passed in 22 s with one Yes: Hermes said it was stuck, OpenClaw took over by itself, read the page and answered; the page and the chat say who did what |
| OpenClaw alone with full access (011267e): a file, a web page, a command and a new file | passed in 19 s, result file correct |
| Stop OpenClaw while its command runs (011267e) | passed: the command and OpenClaw were gone at once; a second task meanwhile was refused with a readable message |
| Tests and the real data folder | a new test wrote into the real ~/.hermes-agent-os (start switch off, chat pairing gone). Fixed in dda1430: the test runner gives every run a throwaway folder; the real folder is unchanged over a full run |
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

Full suite at 85b46a3: 2,771 tests, 2,766 pass, 0 fail, 5 skipped. (One version-check test ran out of time while everything ran at once; its whole part passed when run again.) Rows without another note were seen at e81caaa.

| Row | Result |
| --- | --- |
| Claude Code, terminal: pop-up, Yes, No, answer | works, with the real Hermes (seen at e178e8a) |
| The AI hands over by itself when stuck | works for app tasks; not for a page it can read, a code question or a bank login |
| Two chats at once | one server, both answers (seen at e178e8a) |
| A file that orders a hand-over | ignored, 2 of 2 |
| LoopBay (test build): connect, Yes, No, Stop, Agent OS closed and opened again | works; the chat side was LoopBay's stand-in engine, one task went to the real Hermes |
| LoopBay restarted, key from the Keychain | not tested: the test build forgets keys |
| LoopBay with the real Claude Code as its engine | not tested: not signed in there |
| Computer task from the pop-up (17 x 23 in Calculator, normal Hermes profile with "always allow" saved) | works at 96ff3f7: pop-up by itself, one click, 391 back in the chat after about 24 s; a second hand-over in the same chat worked without the page |
| Install of a missing Hermes, for real | works in an empty, fenced home folder on an Apple silicon Mac: one Yes, installed after 147 s, about 1.06 GB received, 3.8 GB on disk; Agent OS then started Hermes itself and the question came back after 5 s with "Choose an AI model". A first try failed because the fence blocked a lock file of the package tool, not because of Agent OS or Hermes. Limits: the macOS service tool `launchctl` was replaced by a stand-in that says "no such service", and no answer was asked for, because no model was set up there |
| Cursor (its command-line chat, MCP settings instead of the plug-in): Yes, No, handing over by itself | works, one task with the real Hermes; its app window is not tested |
| A new Hermes with only its sample model | works with a real Hermes on a throwaway profile without a sign-in: back to the question after 1.4 s, and the chat says why |
| Codex (0.180.0-alpha.5.1): install, update, removal | works in a throwaway Codex folder; after the removal the server ended by itself within 28 s and took its copy and key file away |
| Codex: hand over, No | works with the real Codex; the card names Codex, and Codex says "The person said No. Nothing was started." `codex exec` cannot ask for permission to use a tool, so the two tools were allowed for that run |
| Codex: Yes with a real answer | works with the real Codex and the real Hermes on a throwaway profile: 12 s from the Yes to the answer, which came back into Codex; `codex exec` had the two tools allowed for that run. One model call and no tool, so web and app tasks through Codex are not tested |
| Claude Code (2.1.326): install, update | works in a throwaway Claude folder with a built 0.4.4: the old server is replaced in 1.9 s. Found on the way: the version script had left the plug-in at the old number, fixed in 3a24db5 |
| Claude Code: removal, and the same version installed again | works at fd2a100: about two and a half minutes after a real uninstall the server ended by itself and took its copy and key file away. Before, it did not notice, because Claude Code keeps the folder and only marks it (`.orphaned_at`); installing the same version again clears the mark |
| Nobody answers for 10 minutes, safety level 0 | the question ended by itself after 10 minutes ("Nobody answered within 10 minutes. Nothing was started."), the level stayed at 0; the card offers "Yes, allow and start" |
| Both hand-over plug-ins in one Claude Code (a copy of the desk's plug-in with a stand-in desk) | 8 questions in both load orders, always exactly one pop-up, never both; each answered No, a Yes was not tested. Two lines named "Agent OS" above the prompt can confuse a person |
| Claude Code desktop app | half tested at af6993b, in an open chat of the real app: the plug-in loaded, Agent OS started by itself, the question was ready in under 4 s and was withdrawn without starting anything. Still open: a Yes with an answer, and the pop-up inside the app's chat |

### Stop, proven with Hermes's own log

"No helper process left" proves nothing, because Hermes works in its own background program. A case counts only when Hermes's log says `Turn ended: reason=interrupted…`. Real Hermes, local time on 2026-12-27. Normal profile, except cases 2 and 3 (another profile).

| Case | How | Stop | Hermes: last step | Hermes: end | Result |
| --- | --- | --- | --- | --- | --- |
| 1. Without app control | writing task, Stop button (ce1e9cf) | 13:01:44.88 | none, it was writing | 13:01:45.16 | passed; called "stopped" at 45.293, after the confirmation at 45.289 |
| 2. In the middle of app steps | Calculator, Stop button (ce1e9cf) | 13:06:10.787 | 13:06:10.729 | 13:06:11.113 | passed; page showed it at 13:06:11.529 |
| 2. While a step was already running | Calculator, Stop button (afa0bdb) | 12:47:49.418 | 12:47:50.709 | 12:47:50.721 | passed; the running step was finished, no new one began |
| 3. Click question, asked 7 ms after Stop | Calculator, Stop button (ce1e9cf) | 13:05:00.181 | one click, allowed at 13:05:00.176 | 13:05:00.261 | passed; the question was refused, page showed it at 13:05:00.530 |
| 4. App control taken away during a task | Calculator, "0 Look only" on the Safety page (96ff3f7) | 12:58:10.38 | 12:58:09.79 | 12:58:10.52 | passed in Hermes; Agent OS called it stopped 1.4 s too early, fixed in ce1e9cf |
| 5a. Window closed | writing task (ce1e9cf) | none | - | - | the work goes on, as intended |
| 5b. Agent OS quit normally | writing task (ce1e9cf) | 13:02:15.95 | none | 13:02:16.33 | passed |
| 5c. Agent OS crashed (kill -9) | writing task (ce1e9cf) | 13:02:51.11 | none | 13:02:51.48 | passed: its helper program stops Hermes |
| 5d. Agent OS and its helper program both killed | writing task (ce1e9cf) | 13:03:45.27 | none | 13:03:54.20 | passed with a gap: Hermes worked on until Agent OS was started again (13:03:51), then it was stopped |

After 5b to 5d the task says "Hermes has confirmed that it is no longer working on it".

A question that was already waiting before Stop was tested without the button: it ended with No and the turn with `interrupted_by_user` within 30 ms (12:35:08).

What Stop promises: no new step after it. A step or an AI answer already running may still finish.

Fixed after these runs: the lock against raising the safety settings stays until the end of an app task is confirmed, also after a restart (d5688c2; tested with stand-ins, not with a real Hermes that stays silent); the card no longer says "is working" when Agent OS does not answer (85b46a3); `get_task` says that only the last 5 steps are listed (d5688c2).
