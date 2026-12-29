# The Yes in the chat (Claude Code pop-up)

Owner's decision, 2026-12-27: one click on "Hand over" in Claude Code is the person's Yes, for every access level, app
control included. This replaces the rule "only the Agent OS window can say Yes" for people who allowed it once.

## What the person sees

1. Claude is stuck, or is asked to hand something over. It calls `give_task`. Nothing starts.
2. Claude Code shows a question with the exact task, what the helper may use, the apps and the warnings.
   Buttons: **Hand over** and **I do it myself**.
3. Hand over: the task starts. The answer comes back to the chat. The Agent OS page shows it with Stop, marked
   "You said Yes in Claude Code".
4. The first time only: the Agent OS page shows one card, "Let the button in Claude Code count as your Yes?", with a
   4-digit code that the chat shows too. **Allow** starts the waiting task as well. Safety has "Take it back".

## How

The question that already exists is the ticket: it is bound to the exact text by its fingerprint, can be answered once and
expires after 10 minutes. The pop-up shows what the SERVER holds, never what the model wrote, and answers that question.

A second key, the chat key (`aos_chat_` + 32 random bytes, base64url), says "a person pressed the button". The MCP key can
still never say Yes. Made by the server, kept there only as SHA-256, good only after Allow in the Agent OS window.

### Server: `/chat` (new `server/runtime/tasks/chat-answer.js`), local mode only

Every request: a request with an `Origin` header is refused (403 `origin_not_allowed`); `Authorization: Bearer <MCP key>` is
needed (`verifyMcpKey`, else 401 `bad_key`); `Cache-Control: no-store`. JSON bodies, 16 kB at most.

| Request | Answer |
| --- | --- |
| `GET /chat/tasks/:id` | 200 `{ task }` (the manager's view); 404 `not_found` |
| `POST /chat/tasks/:id/showing` `{ on }` | true right before the chat shows the question, false when it was closed there without an answer (the page is then brought forward) |
| `POST /chat/pair` `{}` | 200 `{ key, code }`: a new pending pairing, 10 minutes, replaces an older pending one; 429 `too_many` above 6 in 10 minutes |
| `POST /chat/tasks/:id/answer` `{ answer, fingerprint }` | "no": MCP key is enough. "yes": also the header `x-agent-os-chat-key`. 403 `chat_not_allowed` when the key is unknown, `chat_waiting` while its pairing is pending; with `waitSeconds` (20 at most) the request is held until Allow, No, or the end of the question, because Claude Code gives a plug-in only 10 seconds of its own time per call. Else as `POST /api/tasks/:id/answer` (200, 404, 409) |

`<config>/chat-answer.json`: `{ keys: [{ hash, createdAt }] }`, private like the other files, at most 5, the oldest goes.
Compare hashes in constant time. No key, code or task text in any log.

`isShownInChat(taskId)`: true for 10 minutes after `showing` was set. For the plug-in's own server: it need not open the
page for a question the chat is showing.

### The window: `/api/chat-answer` (behind the session)

`GET /` `{ allowed: <count>, pending: { code } | null }`. `POST /allow` `{ code }` and `DELETE /` only from the window itself
(`requestIsFromWindow`, as a Yes; else 403 `window_only`), `POST /refuse`. A wrong or old code: 409 `not_waiting`. `/allow` is
refused while a computer task works (Hermes has the mouse then). A script with the launch token can therefore not allow its own key. `GET /api/tasks` also carries `chatAnswer` (the same status), so the page
needs no second poll.

The task keeps `answeredIn: "chat"` or `"window"` once it got its Yes, and shows it.

A Yes from the chat is refused when "Let connected apps start runs and ask for tasks" was switched off meanwhile.

### The plug-in (`plugin/hooks/register.tsx`)

A `tool.call` hook on `give_task` of this plug-in's server: calls `next(e)`; reads the task id from the answer; reads the task from
`/chat`; asks; answers. The address and MCP key come from `<AGENT_OS_HOME or ~/.hermes-agent-os>/mcp-connection.json`, only
`http://127.0.0.1:<port>/mcp` is accepted, redirects are not followed.

The question is left to the Agent OS page (and Claude is told so) when: `blockedBy` is set; the task is not `waiting_for_yes`;
the whole text is over 1,500 characters; it holds control (line breaks in the task are fine, each of its lines is
shown behind a bar), zero-width or text-direction characters, or signs that a chat could draw
as something else (`<`, `](`, `]:`), or a wide gap inside a line; nobody can be asked (`claude -p`, a closed question); any error. Never a Yes by default.
"Other" text typed by the person is a No, passed on to Claude in their words.

The chat key is held in the module and in `$.store`. A call by Claude whose input holds the key or names the store file is refused
at the permission check. Results are not searched: a hook on every tool's call would switch off the live output of every command.

`tool.check`: Claude Code's own general question for `give_task` and `get_task` is answered yes, because `give_task` only asks.
Every rule, hook, setting or other plug-in's decision stays.

The skill: when stuck, call `give_task` at once; the question itself is the person's choice.

## What this cannot promise

Any program of the same macOS account can read the store file and send a Yes, and Claude runs commands under that account.
So "the AI cannot press it" is made hard, not impossible. What is left: every Yes from a chat is shown on the page, one computer
task at a time, Stop, the apps named in the task, no payments or passwords, and "Take it back". SECURITY.md says so.
