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

Agent OS has one narrow exception to "nothing starts a run from a request": another app on your own computer, such as LoopBay, can start read-only Claude Code runs through a small MCP server at `/mcp` (code in `server/runtime/mcp/`). What keeps it narrow:

- It answers only in local mode, on the address Agent OS listens on (`127.0.0.1` unless you set `HOST`). The Host check and the Origin check run first, so a web page from another origin is refused.
- Every request, whatever its method, needs a key you made on the Safety page, sent as `Authorization: Bearer <key>`. Only the key's SHA-256 is stored. The key is shown once, never logged, and replacing or revoking it stops the old one at once.
- The switch "Let connected apps start runs" is off by default. At level 0 (Look only) every start is refused.
- Only Claude Code can be started from a connected app. Codex and Cursor can't yet be locked to read-only as tightly (Cursor still obeys its own and the project's allow-lists, and Codex's read-only sandbox can read and print any file you can). The run is locked to Claude Code's reading tools with `--tools Read,Glob,Grep`, editing, shell and web tools are also denied with `--disallowedTools Bash,Edit,Write,MultiEdit,NotebookEdit,Monitor,EnterWorktree,ExitWorktree,PowerShell,WebFetch,WebSearch` (deny rules win over your own allow rules), and your own MCP servers are not loaded (`--strict-mcp-config`). The run starts in the Workspace folder it named, so only your own Claude settings load (`--setting-sources user`): a folder's own Claude settings, hooks and `.mcp.json` are never loaded. A Claude Code too old for any of these is refused.
- Reading: a run can read the files in its Workspace folder, and other files only if your own Claude Code settings allow it. What it prints goes back to the other app, so connect only apps you trust.
- Money: a run whose saved brain is OpenRouter is refused, so it never spends OpenRouter money. Runs on your plan count against your plan's limits. They never continue on their own after a plan limit.
- Runs started from a connected app are marked in the run record; only those can be listed, read or stopped from a connected app. A connected app can have 2 runs going at once, and at most 4 run in all, the same cap as everywhere else.
- No tool changes the safety level, arms machine control, opens a terminal, touches Hermes or OpenClaw, installs anything, or returns a key or a file outside the run records.

## The builds are unsigned: check your download

I have not paid for Apple or Microsoft developer certificates, so your computer will warn you the first time you open the app. To make sure a download is the file the release made, compare it with `SHA256SUMS.txt`, which sits next to the installers on the release page. Download both, open a terminal in the folder that holds them, and run the line for your system. It prints a long string of letters and numbers. Find your file's line in `SHA256SUMS.txt`: the two must match exactly.

- **Mac:** `shasum -a 256 "<the file you downloaded>"`
- **Linux:** `sha256sum "<the file you downloaded>"` (or `sha256sum -c SHA256SUMS.txt --ignore-missing`, which prints OK for each file it finds)
- **Windows (PowerShell):** `Get-FileHash ".\<the file you downloaded>" -Algorithm SHA256`

If they differ, delete the file and do not run it. Please tell me at the address above.

Updates inside the app are checked against a signing key before they are installed. That is a separate check from `SHA256SUMS.txt`.
