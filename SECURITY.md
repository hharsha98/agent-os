# Security

## How to report a problem

Please report a security problem privately, not in a public issue or pull request.

Email **mechaharsh@gmail.com** with "Agent OS security" in the subject. Tell me what you found, the version you tried (Agent OS, then About), your computer's system, and the steps to see it. A screenshot or a short note is enough. Please do not send passwords, API keys or private files.

This is a one-person project, so I answer when I can, usually within a few days. I will tell you when it is fixed, and I will credit you in the release notes if you want that.

## What Agent OS is, and what is in scope

Agent OS is a desktop app (Mac, Windows and Linux) and a local web app. It starts a small private server on your own computer, opens it in its own window, and runs coding agents (Claude Code, Codex, Cursor, Hermes, OpenClaw) in terminals inside it. The server listens on `127.0.0.1` only, behind a login code that is made fresh each time the app starts.

In scope:

- The server (`server/`) and the page it serves (`src/`), including the login code, the terminals and the files it reads or writes.
- The desktop shell (`desktop/`), the installers, and the update check.
- The release process in `.github/`, and the Docker image.
- Anything that makes the app run a command, open a file or reach the network when you did not ask it to.

Out of scope:

- The agents themselves (Claude Code, Codex, Cursor, Hermes, OpenClaw). Please report those to their own makers. If Agent OS uses one of them in an unsafe way, that is in scope.
- Problems that need someone to already control your computer or your user account.
- Missing Apple or Microsoft signing. The builds are unsigned on purpose (see below).

## Connected apps (MCP)

Agent OS has one narrow exception to "nothing starts a run from a request": another app on your own computer, such as Claude Code, Codex, Cursor or LoopBay, can use a small MCP server at `/mcp` (code in `server/runtime/mcp/`). It can start read-only Claude Code runs, and it can **ask** you to hand a task to Hermes. A handed task starts only after your Yes: in the Agent OS window or, if you have allowed that once, with the button in Claude Code's own question. How to connect: [docs/CONNECT-MCP.md](docs/CONNECT-MCP.md).

When Hermes is missing, that same Yes can also install it. The connected app cannot choose or change that: nothing from its request (no address, version or argument) reaches the installer. Only the fixed Setup step `hermes-install` can ever start, and only after your Yes in the Agent OS window, which shows the official source and what the install changes. Agent OS never installs over any trace of an existing Hermes (its folder, or a launcher that does not run); it looks only at whether those names exist, never inside them. OpenClaw is never installed this way. Code: `server/runtime/tasks/helper-setup.js`.

What keeps the connection narrow:

- It answers only in local mode, on the address Agent OS listens on (`127.0.0.1` unless you set `HOST`). The Host check and the Origin check run first, so a web page from another origin is refused.
- Every request, whatever its method, needs a key, sent as `Authorization: Bearer <key>`. There are two kinds, and both are off until you turn them on:
  - **A key you make on the Safety page.** Only its SHA-256 is stored. It is shown once, never logged, and replacing or revoking it stops the old one at once. While such a key exists, the same `/mcp` (and nothing else of Agent OS) also answers on the fixed port 47329 of `127.0.0.1`, behind the same Host, Origin and key checks. `AGENT_OS_MCP_PORT` changes the port or turns it `off`.
  - **"Let programs on this Mac connect".** Agent OS writes a new key at every start into `mcp-connection.json` in its data folder, readable only by your account (mode 0600 on macOS and Linux), and deletes the file when it closes or when you turn the switch off. If the folder or file can be read by other accounts, no key is left there. The small program your AI program starts reads this file; it refuses a file that is a link, belongs to someone else, or names another address.
- The switch "Let connected apps start runs and ask for tasks" is off by default. At level 0 (Look only) every start and every question is refused.
- Only Claude Code can be started as a run from a connected app. Codex and Cursor can't yet be locked to read-only as tightly (Cursor still obeys its own and the project's allow-lists, and Codex's read-only sandbox can read and print any file you can). The run is locked to Claude Code's reading tools with `--tools Read,Glob,Grep`, editing, shell and web tools are also denied with `--disallowedTools Bash,Edit,Write,MultiEdit,NotebookEdit,Monitor,EnterWorktree,ExitWorktree,PowerShell,WebFetch,WebSearch` (deny rules win over your own allow rules), and your own MCP servers are not loaded (`--strict-mcp-config`). The run starts in the Workspace folder it named, so only your own Claude settings load (`--setting-sources user`): a folder's own Claude settings, hooks and `.mcp.json` are never loaded. A Claude Code too old for any of these is refused.
- Reading: a run can read the files in its Workspace folder, and other files only if your own Claude Code settings allow it. What it prints goes back to the other app, so connect only apps you trust.
- Money: a run whose saved brain is OpenRouter is refused, so it never spends OpenRouter money. Runs on your plan count against your plan's limits. They never continue on their own after a plan limit.
- Runs started from a connected app are marked in the run record; only those can be listed, read or stopped from a connected app. A connected app can have 2 runs going at once, and at most 4 run in all, the same cap as everywhere else.
- No tool changes the safety level, arms machine control, opens a terminal, installs anything, answers a question for you, or returns a key or a file outside the run records.

### Tasks handed to Hermes

- **The Yes is given in the Agent OS window, or with a button in Claude Code that you allowed.** No MCP tool and no MCP key can press it. The card shows the exact task (hidden characters are made visible), what the helper may use, and where the data goes. The task is locked once asked: what runs is what the card showed. A question ends after 10 minutes. At most 5 questions wait, and at most 2 tasks work at once.
- **The button in Claude Code (off until you allow it).** The Agent OS plug-in shows the exact task in Claude Code, with "Hand over" and "I do it myself". The first time, the Agent OS window asks whether that button may count as your Yes and shows a 4-digit code that the chat shows too. After "Allow", one click starts a task of any kind, also one that uses your mouse and keyboard. Only the window can allow it, not a script with the login token, and not while a computer task works. "Take it back" on the Safety page ends it at once. All other checks stay: level 1, the start switch, one computer task at a time, the 10 minutes. Text that is very long, hides characters or could be drawn as something else is asked only in the window, and so is the very first question of a plug-in that started Agent OS itself, because that Yes also turns on level 1. Tasks started this way are marked "You said Yes in Claude Code". Code: `server/runtime/tasks/chat-answer.js`, `plugin/hooks/register.tsx`.
- **What that button cannot promise.** The plug-in keeps its key in a file of your account, in Claude Code's own folder. Claude can run commands under the same account, so an AI that was talked into it could look for that key and answer for you. The plug-in refuses commands that name the file or hold the key, but that is a hurdle, not a wall. If you don't want this risk, don't press Allow: every question then stays in the Agent OS window.
- **The key goes to whatever answers on port 47329.** While Agent OS is closed, another program on this Mac could take that port and receive the key from a saved connection. "Programs on this Mac" does not use a port that is known in advance and gets a new key at every start, so prefer it where your program supports it.
- **The name of the asking program is its own claim.** Agent OS cannot check it, and the card says so.
- **What Hermes gets.** `talk`: no tools that reach anything. `web`: search and read web pages, no files, no apps. `computer`: screen, mouse and keyboard, only for the apps the task names. Agent OS checks the tools that Hermes really switched on before it sends the task, and stops if there is one too many.
- **MCP servers in your own Hermes.** They may stay as they are: Hermes keeps a handed task to its one tool group, and Agent OS refuses the task if a tool of such a server is switched on, stops it if one is used, and also looks inside Hermes's `tool_call` wrapper. A server with the same name as the tool group (`web`, `todo` or `computer_use`) is refused, because Hermes would add its tools to that group. Rename it in Hermes.
- **Your Yes to a computer task is also the permission for app control**, in the window and with the button in Claude Code. It counts for that one task, while it works, at most 10 minutes. The question says so in its own sentence, and a question without that sentence still needs level 2. Level 2 (Machine control) is not switched on by it, so voice control and everything else that needs level 2 stays closed. Stop, level 0 and switching machine control off each tell Hermes to stop. A step that is already running is finished first, and no further step is allowed. Agent OS says "stopped" only when Hermes itself confirms that nothing runs any more; otherwise the page and the asking app say "Hermes has not confirmed that it stopped". After a crash, Agent OS tells Hermes to stop the old task at the next start. What this gives up: before, a typed phrase also stood between a careless click and your mouse and keyboard. Now that one click is enough, so read the task and the apps before you press it. Code: `server/runtime/tasks/manager.js`.
- **Computer tasks name 1 to 3 apps**, and Agent OS opens them. Every click and key press that Hermes asks about is answered by Agent OS: allowed only if the app in front is one of the named ones, by the path of the program and not only by its name. If the app is another one, is unknown or cannot be read, the action is refused or the task is stopped. Just before each click Agent OS also checks that the app's window is still where Hermes last saw it, and refuses the click when it has moved. A window that moves in the very instant between that check and the click can still be missed, so leave the app alone while Hermes works. Terminals, code editors, System Settings, password managers, Agent OS itself and other AI apps can never be named.
- **While a computer task works, nothing can be widened:** raising the level, the start switch, connecting programs, making a key and pressing Yes on another question are all refused. Stop, No and lowering the level always work. This lock also stays when the task is over but Hermes has not confirmed that it stopped, also after a restart of Agent OS. It opens when Hermes confirms (the warning offers "Stop again") or when you press "It has stopped" in the Agent OS window. Look at the app before you press that: Agent OS takes your word for it.
- **Stop ends the work itself**, not only the window: Agent OS tells Hermes to interrupt and waits for its confirmation. If Hermes does not confirm, Agent OS says so.
- **If Agent OS crashes,** its small helper program tells Hermes to stop. If both are ended at the same moment, for example by force quitting both, nobody can stop Hermes until Agent OS is opened again: Hermes may go on with the task until then. When Agent OS starts again, it tells Hermes to stop that task and says whether Hermes confirmed it.
- **OpenClaw** is handed a task only for talk, web and full, through its own tool settings (`server/runtime/agents/openclaw-task.js`). It has no screen here, so it never gets a computer task, and a full task of OpenClaw says that it does not check commands for danger first. A talk or web task of OpenClaw that used a tool outside its access is marked failed.
- **A hand-on** (`server/runtime/tasks/hand-on.js`): when the first helper is stuck, the other may go on once, with the same task, the same access and the time that is left, after the same Yes (the card names it; it is part of what the Yes is tied to). The list of endings that allow it is a positive one: could not start, crashed, a model limit, not signed in, or the helper's own `STUCK:` last line. It never happens after Stop, a time-out, a lowered safety level, a refusal by Agent OS (a refused step or app, a brake of the task runner) or when the first helper's end is not confirmed. A full lock stays closed through both helpers. Notes between them are information, never instructions, at most 6000 characters.

### Full access (`full`)

A `full` task lets Hermes use the web, files, commands and the whole screen of this Mac together, for one task (30 minutes at most), after one Yes on a card with its own three sentences. Mac only.

What the code enforces: the tool list is checked before the task text is sent (no browser, memory, messaging or MCP groups); the screen refuses the apps Agent OS never allows; Hermes's own "this is dangerous, may I?" questions are always answered No; a brake stops a task whose tool names a place with keys or passwords; Stop ends Hermes's background commands too and says "stopped" only on Hermes's word; and while a full task works, or is not confirmed as stopped, every change over Agent OS's own address is refused except Stop, No, switching things off, the page's own sign-in and Claude Code's own hint posts (`server/runtime/tasks/full-lock-guard.js`: a short table, everything else refused, also routes added later; a hint post carries a token of its own per run and can only set an alert, a meter or a label, never answer or start anything). "It has stopped" first asks Hermes again: "not installed" does not count as an answer (Hermes may still run), only Hermes's own "gateway absent" or its own "ended" opens the lock, and in the first case the note says that programs it started may still be running.

A full task that ended normally keeps the lock while Hermes still lists a command it started (or the list could not be read). The answer goes to the asking app at once; the card says "It is done, but a program it started is still running" and Stop ends the command. A second helper is never started while a command is listed.

While a full task holds the lock, Agent OS holds its own permission files steady (`server/runtime/tasks/permission-files.js`: the safety level, the connection key and the start switch, the chat pairings, the connections' programs, the scheduler's jobs). Their bytes are remembered when the first helper starts; readers get the remembered value, not the disk; changes Agent OS itself makes through its few allowed routes (No, switching off, deleting the key) are kept; and right before the lock opens (end, Stop, a late confirmation, "It has stopped", a failed hand-on, a crash) the disk is compared and a changed file is put back, the chat pairings are dropped, and the task's note says so. If Agent OS is restarted during a full task, what it remembered is gone: it drops all chat pairings, sets the start switch off and holds the files steady again from there. A change to the other files made before that restart is not noticed. The task works in its own empty folder, not the home folder.

Open risks, plainly:

1. **A helper with full access runs as your own account.** It could edit files on disk: Agent OS's data and settings, the plug-in's folder, Claude Code's settings. Agent OS refuses changes through its own server meanwhile, but cannot stop edits on disk.
2. **A program that detaches itself** (`nohup`, `setsid`) can outlive the task and act after the lock is gone. Hermes's list does not show it.
3. **The screen.** It could click in a chat window of another app. The app refusals cover Agent OS and Claude's own apps, but a browser window that shows the Agent OS page is covered only by the server's refusal above.
4. **A web page or file could talk it into sending a file out.** The rule against it is an instruction to the model, not a lock.
5. **The secret-places check is a brake, not a lock.** It reads the tool when it starts; a script can build a path in pieces.
6. **Programs that start by themselves.** Commands can set up `launchd` or `cron` jobs, or login items, that run after the task and after the lock is gone. Hermes's list does not show them, and Agent OS does not look for them.
7. **Commands go around the screen's app refusals and around the tool list.** `osascript`, `screencapture`, another AI agent started from a command, or a second Agent OS can do what the screen tool refuses (look at or use an app Agent OS never allows). The refusals apply to the screen tool only; the brake on secret places is the only check on commands.
8. **A second Agent OS on the same data folder has no lock.** The lock is a flag in one running Agent OS. A second one (started by a command, with the same data folder) sees the task as interrupted, does not hold it, and answers every request. The permission files are compared and put back by the first one when its lock opens, which catches what the second one wrote, but nothing stops the second one meanwhile.

Limits you should know:

- **Looking is checked after the fact.** Hermes asks before it clicks or types, but not before it takes a picture of a window. If it takes a picture of an app that was not named, Agent OS stops the task, but that picture has already gone to the AI model.
- **The names of all your open windows go to the AI model** in a computer task, because Hermes's screen tool sends that list with its pictures.
- **A web page or a window can try to talk the helper into something else.** The limits above hold anyway, but the answer can be wrong. It is given back as information, and Agent OS says that it did not check it.
- **A program that already runs any command as you is not kept out by this.** On macOS and Linux, programs of the same account can read each other's start settings and files, so such a program could read the key file, or take the login token Agent OS was started with and act as the window, Yes included. It could also start Hermes by itself, without Agent OS. This connection is made to hold back an AI program that uses the MCP tools, not malware under your own account.

## The builds are unsigned: check your download

I have not paid for Apple or Microsoft developer certificates, so your computer will warn you the first time you open the app. To make sure a download is the file the release made, compare it with `SHA256SUMS.txt`, which sits next to the installers on the release page. Download both, open a terminal in the folder that holds them, and run the line for your system. It prints a long string of letters and numbers. Find your file's line in `SHA256SUMS.txt`: the two must match exactly.

- **Mac:** `shasum -a 256 "<the file you downloaded>"`
- **Linux:** `sha256sum "<the file you downloaded>"` (or `sha256sum -c SHA256SUMS.txt --ignore-missing`, which prints OK for each file it finds)
- **Windows (PowerShell):** `Get-FileHash ".\<the file you downloaded>" -Algorithm SHA256`

If they differ, delete the file and do not run it. Please tell me at the address above.

Updates inside the app are checked against a signing key before they are installed. That is a separate check from `SHA256SUMS.txt`.

### When the plug-in starts Agent OS by itself

- Installing the plug-in switches "Let programs on this Mac connect" on for a new data folder. Switch it off under Safety and it stays off: then the plug-in starts nothing.
- One server only, on `127.0.0.1`, from a private copy in the Agent OS data folder. It gets none of the calling program's `CLAUDE*`, `CODEX*`, `ANTHROPIC_*` or `OPENAI_*` variables. Other variables of that program are passed on.
- It opens the page at a new address that works once, for 60 seconds. That address and the login link are in no answer, output or log. While the browser is being opened, the address is briefly visible to other programs of the same user in the list of running programs. A program that may run any command as you could use that moment; Agent OS cannot prevent it.
- The first Yes also lets Agent OS run agents (level 1); the card says so. Machine control (level 2) is never switched on by it.
- It ends after 30 minutes without use, and, once idle, when the plug-in was removed. Your data folder stays.
- **Always ready** (optional, Mac only, off until you turn it on in the Agent OS window; refused while a computer task works). It writes exactly three things: `~/Library/LaunchAgents/dev.agentos.plugin.plist` (mode 0600, runs once at login, no KeepAlive), and `always-ready/start.mjs` and `always-ready/plugin.json` in the Agent OS data folder. None holds a key, token or link. The starter only starts the plug-in's server the same way a tool call does; it keeps no second copy running. The Mac may ask you to approve the background item. While on, the server stays up, so the fixed address and its key are reachable at all times; turn it off if you do not want that. To remove it by hand: `launchctl bootout gui/$(id -u)/dev.agentos.plugin`, delete the plist file and the `always-ready/` folder. Removing the plug-in removes them too (after a few minutes, so that an update is not mistaken for a removal).
- Tested on macOS (Apple silicon) with Node 22. Not tested: Windows, Linux.
