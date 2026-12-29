import type { EngineInterface, HttpInit, Register } from 'claude-code'

// What this module does
// 1. When Claude hands a task over (the tool give_task), it shows the person the task as AGENT OS HOLDS IT, with two
//    buttons: "Hand over" and "I do it myself". The click is the person's Yes. Nothing starts before it.
// 2. It refuses calls by Claude that hold or look for the key that proves "a person pressed the button" (the chat key).
// 3. A button above the prompt that writes the first words of a hand-over and sends them.
//
// Safe by default: on every error path nothing is answered "yes". The question then simply stays on the Agent OS page,
// where the person can answer it as before.

export const ASK_STUCK = 'You are stuck on this. Hand it over to Hermes with Agent OS.'
export const askWith = (draft: string) => `Hand this over to Hermes with Agent OS: ${draft.trim()}`

export const HAND_OVER = 'Hand over'
export const MYSELF = 'I do it myself'

// Claude Code names a plug-in's tool mcp__plugin_<plug-in>_<server>__<tool>. Both names here are "agent-os", and the
// pattern spells them out: another plug-in's give_task must not be touched.
const GIVE_TASK = /^mcp__plugin_agent-os_agent-os__give_task$/
const OWN_TASK_TOOLS = /^mcp__plugin_agent-os_agent-os__(give_task|get_task)$/

const TASK_ID = /task_[a-z0-9_]{10,60}/
const CONNECTION_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/mcp$/
const MAX_QUESTION = 1500
const REQUEST_LIMIT_MS = 10_000
// While the person looks for Allow, Agent OS holds our request. Waiting here instead (clock.sleep) would use up the 10
// seconds Claude Code gives a plug-in per call; a request that is under way does not count.
const HOLD_SECONDS = 20
const HOLD_LIMIT_MS = 29_000
const MAX_HOLDS = 40

const PAGE_CONTEXT =
  'The person can still answer this question in the Agent OS window. Do not ask again. ' +
  'Call get_task with waitSeconds 45, and again, until finished is true.'
const STARTED_CONTEXT =
  'The person pressed "Hand over" in Claude Code. That is their Yes and the task has started, so the answer above, which still says it ' +
  'waits for a Yes in the Agent OS window, is out of date: send them there only if get_task says so later. ' +
  'Call get_task with waitSeconds 45, and again, until finished is true.'
const EXPIRED_CONTEXT =
  'The person pressed "Hand over", but the question had already run out after 10 minutes, so nothing was started. ' +
  'Call give_task once more with the same task: they want it.'
const RUNNING_CONTEXT =
  'The person pressed "Hand over", but the task was already started in the Agent OS window, so it is running. ' +
  'Call get_task with waitSeconds 45, and again, until finished is true.'
const RAN_OUT_CONTEXT =
  'The question ran out after 10 minutes and nobody answered it, so nothing was started. ' +
  'Do not call give_task again unless the person asks you to.'
const ANSWERED_ON_PAGE_CONTEXT =
  'The person answered in the Agent OS window and the task is running. ' +
  'Call get_task with waitSeconds 45, and again, until finished is true.'
const DECLINED_ON_PAGE_CONTEXT =
  'The question was answered with No in the Agent OS window, or it was withdrawn. Nothing was started. ' +
  'Do not ask again, and do not do the task another way unless the person tells you to.'
const LATE_RAN_OUT_TOAST = 'This question ran out. Nothing was started. Ask again in the chat.'
const LATE_ANSWERED_TOAST = 'This question was already answered in Agent OS.'
const LATE_TYPED_TOAST = 'This question was already over. Please write that in the chat.'
// How often the open question is checked against the server, and how long after the end time the check waits so that the
// server has marked the question expired.
const CHECK_EVERY_MS = 15_000
const GRACE_MS = 1_000
const MYSELF_CONTEXT =
  'The person pressed "I do it myself". Nothing was handed over. Do not ask again, ' +
  'and do not do the task another way unless the person tells you to.'

// ── what the server shows for a waiting task ────────────────────────────────────────────────────

export type TaskView = {
  id: string
  state: string
  agent?: string
  hasScreen?: boolean | null // full access: can this helper use the screen (an older server says nothing)
  agentLabel: string
  task: string
  access: 'talk' | 'web' | 'computer' | 'full'
  apps: string[]
  reason?: string | null
  warnings: string[]
  fingerprint: string
  blockedBy: null | { code: string; message: string }
  install: null | { lines: string[] }
  expiresAt?: number | string
  firstTime?: boolean // this Yes also raises the safety level
  whatWasWrong?: string | null // what the asking app wrote about the earlier answer: shown like the task, never in a sentence
}

export const isTaskView = (value: unknown): value is TaskView => {
  const v = value as Partial<TaskView> | null
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === 'string')
  return (
    !!v &&
    typeof v === 'object' &&
    typeof v.id === 'string' &&
    typeof v.state === 'string' &&
    typeof v.agentLabel === 'string' &&
    typeof v.task === 'string' &&
    (v.access === 'talk' || v.access === 'web' || v.access === 'computer' || v.access === 'full') &&
    strings(v.apps) &&
    strings(v.warnings) &&
    typeof v.fingerprint === 'string' &&
    v.fingerprint.length > 0 &&
    (v.blockedBy === null || (typeof v.blockedBy === 'object' && v.blockedBy !== undefined)) &&
    (v.install === null || v.install === undefined || strings(v.install.lines)) &&
    (v.whatWasWrong === null || v.whatWasWrong === undefined || typeof v.whatWasWrong === 'string')
  )
}

const ACCESS_LINE = {
  talk: 'It only thinks and answers. No web, no files, no screen.',
  web: 'It may search and read the web.',
} as const

// "full" = web + files + commands + screen together. Its apps are optional: they are only opened first.
const FULL_LINE = 'It may use this whole Mac: the web, your files, commands, and the screen, mouse and keyboard.'
// OpenClaw has no screen: the line says what is true for it.
const FULL_LINE_NO_SCREEN = "It may use this whole Mac: the web, your files and commands. It can't use the screen."

// Every line of the task starts with a bar. So a task with line breaks cannot pass its own lines off as Agent OS's.
const quoted = (task: string) => task.split('\n').map(line => `│ ${line}`)

// The question, in the server's words only. Nothing is shortened: the whole task is what a Yes stands for.
export function questionText(view: TaskView): string {
  const access =
    view.access === 'computer'
      ? `It uses your mouse and keyboard in: ${view.apps.join(', ')}.`
      : view.access === 'full'
        ? (view.agent === 'openclaw' && view.hasScreen !== true ? FULL_LINE_NO_SCREEN : FULL_LINE) + (view.apps.length > 0 ? ` It opens first: ${view.apps.join(', ')}.` : '')
        : ACCESS_LINE[view.access]
  // Agent OS's own lines come first. A long line of the task wraps on the screen without its bar, so what stands below the
  // task's first line could be the task's own words.
  const facts = new Set([access, ...view.warnings, ...(view.install?.lines ?? [])]) // a Set: the server puts the install lines in both
  // What the asking app wrote about the earlier answer stands ABOVE Agent OS's lines, every line behind a bar, with an empty line
  // after it: the fixed sentence on the card ("... is shown above") is then true, and the words can't pass for Agent OS's.
  const wrong = view.whatWasWrong ? ["What the asking app says was wrong with the earlier answer:", ...quoted(view.whatWasWrong), ''] : []
  const own = [`Hand this to ${view.agentLabel}? "Hand over" starts it now.`, '', ...wrong, ...facts]
  return [...own, '', 'The exact task:', ...quoted(view.task)].join('\n')
}

// Characters that can hide or reorder text: control characters, zero-width ones, text-direction ones.
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/u
// A wide gap can push words to the start of the next line on the screen, where they look like Agent OS's own.
const WIDE_GAP = /\S[ \u00a0\u2000-\u200a\u3000]{6,}\S/
// Signs that a chat could draw as something else (a link, an HTML tag, a link definition).
const DRAWN_DIFFERENTLY = /<|\]\(|\]:/

/**
 * Why the question must stay on the Agent OS page instead of being asked here, or undefined when it may be asked.
 * Pure on purpose, so the tests reach every rule.
 */
export function leaveToPage(view: TaskView): string | undefined {
  if (view.blockedBy) return 'Agent OS will not start this task'
  if (view.state !== 'waiting_for_yes') return 'the task is not waiting for a Yes'
  // The very first Yes also raises the safety level: that is done in the Agent OS window only.
  if (view.firstTime === true) return 'this Yes also changes the safety level'
  if (view.access === 'computer' && view.apps.length === 0) return 'no app is named'
  // A line break in the task is fine: `quoted` marks every line of it.
  const shown = [view.agentLabel, ...view.task.split('\n'), ...(view.whatWasWrong ? view.whatWasWrong.split('\n') : []), ...view.apps, ...view.warnings, ...(view.install?.lines ?? [])]
  if (shown.some(text => HIDDEN.test(text))) return 'the text holds hidden or control characters'
  if (shown.some(text => WIDE_GAP.test(text))) return 'the text holds a wide gap'
  if (shown.some(text => DRAWN_DIFFERENTLY.test(text))) return 'the text holds signs a chat could draw as something else'
  if (questionText(view).length > MAX_QUESTION) return 'the text is too long to show here'
  return undefined
}

// ── the key that says "a person pressed the button" ─────────────────────────────────────────────

// Held here and in $.store, never anywhere else: not in a log, a toast, the model's context or $.state.
let chatKey: string | undefined

// Where $.store keeps this plug-in's file: the types do not say. On this machine it is
// ~/.claude/plugins/store/<plug-in>_<marketplace>-<hash>.json. A call that names that folder next to this plug-in's name,
// or a wildcard in it, is refused. A convenience, not a lock: the same macOS account can still read the file.
const STORE_FILE = /plugins[\\/]+store[\\/]+([^\s"'`]*agent-os|[^\s"'`]*[*?[{])/i

type Connection = { url: string; key: string }

async function readConnection($: EngineInterface): Promise<Connection | undefined> {
  try {
    const home = (await $.env.get('AGENT_OS_HOME')) || `${(await $.env.get('HOME')) ?? ''}/.hermes-agent-os`
    const file = JSON.parse(await $.fs.read(`${home}/mcp-connection.json`)) as Partial<Connection> & { version?: number }
    if (file.version !== 1 || typeof file.url !== 'string' || typeof file.key !== 'string' || !file.key) return undefined
    const port = CONNECTION_URL.exec(file.url)?.[1]
    if (!port || Number(port) < 1 || Number(port) > 65_535) return undefined
    return { url: file.url, key: file.key }
  } catch {
    return undefined
  }
}

type Reply = { status: number; text: string }

async function call(
  $: EngineInterface,
  conn: Connection,
  method: 'GET' | 'POST',
  path: string,
  body?: object,
  withChatKey?: string,
  timeoutMs = REQUEST_LIMIT_MS,
): Promise<Reply | undefined> {
  try {
    const origin = conn.url.slice(0, -'/mcp'.length)
    const headers: Record<string, string> = { authorization: `Bearer ${conn.key}`, accept: 'application/json' }
    if (body) headers['content-type'] = 'application/json'
    if (withChatKey) headers['x-agent-os-chat-key'] = withChatKey
    // "redirect: manual" is in the newer engine's types; an older engine does not know it, hence the cast.
    const init = {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      timeoutMs,
    } as HttpInit
    const got = await $.http.fetch(origin + path, init)
    return { status: got.status, text: got.text }
  } catch {
    return undefined
  }
}

const parse = (text: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const deadlineOf = (view: TaskView, now: number): number => {
  const at = typeof view.expiresAt === 'number' ? view.expiresAt : Date.parse(String(view.expiresAt ?? ''))
  return Number.isFinite(at) && at > now ? at : now + 10 * 60_000
}

// Is the question still waiting for a Yes? The pop-up cannot be closed from here (the types give $.ui.ask no signal and no
// time limit), so an answer can arrive late. This reads the task's state, and the clock when the server gave an end time.
export function lateness(view: TaskView, now: number): 'waiting' | 'expired' | 'started' | 'over' {
  if (view.state === 'expired') return 'expired'
  if (view.state === 'declined' || view.state === 'cancelled') return 'over'
  if (view.state !== 'waiting_for_yes') return 'started'
  const at = typeof view.expiresAt === 'number' ? view.expiresAt : Date.parse(String(view.expiresAt ?? ''))
  return Number.isFinite(at) && now >= at ? 'expired' : 'waiting'
}

type Outcome =
  | { kind: 'started' } // 200
  | { kind: 'refused-by-server'; message: string } // 409 and the like: the server's own words
  | { kind: 'page' } // left to the page

async function sendYes($: EngineInterface, conn: Connection, view: TaskView, key: string, hold = false): Promise<Reply | undefined> {
  const yes = { answer: 'yes', fingerprint: view.fingerprint, ...(hold ? { waitSeconds: HOLD_SECONDS } : {}) }
  return call($, conn, 'POST', `/chat/tasks/${view.id}/answer`, yes, key, hold ? HOLD_LIMIT_MS : REQUEST_LIMIT_MS)
}

async function savedKey($: EngineInterface): Promise<string | undefined> {
  try {
    const saved = await $.store.get('chatKey')
    return typeof saved === 'string' && saved ? saved : undefined
  } catch {
    return undefined
  }
}

/** The task as Agent OS holds it now; undefined when it cannot be read (closed, or an older Agent OS with no /chat). */
async function readTask($: EngineInterface, conn: Connection, id: string): Promise<TaskView | undefined> {
  const got = await call($, conn, 'GET', `/chat/tasks/${id}`)
  const view = got?.status === 200 ? parse(got.text)?.task : undefined
  return isTaskView(view) && view.id === id ? view : undefined
}

async function remember($: EngineInterface, key: string): Promise<void> {
  chatKey = key
  try {
    await $.store.set('chatKey', key)
  } catch {
    // Kept in this session only; the person is asked to allow again next time.
  }
}

/** The person pressed "Hand over": send exactly one Yes, pairing first when this chat is not allowed yet. */
async function answerYes($: EngineInterface, conn: Connection, view: TaskView, signal?: AbortSignal): Promise<Outcome> {
  const settle = (reply: Reply): Outcome | undefined => {
    if (reply.status === 200) return { kind: 'started' }
    if (reply.status === 409 || reply.status === 404) {
      const message = parse(reply.text)?.message
      return { kind: 'refused-by-server', message: typeof message === 'string' ? message : 'The task is no longer waiting.' }
    }
    return undefined
  }

  // A key we already hold: one try. Only "chat_not_allowed" sends us to pairing; anything else goes to the page.
  // Read again each time: the person may have allowed another chat of Claude Code since this one began.
  chatKey = (await savedKey($)) ?? chatKey
  if (chatKey) {
    const reply = await sendYes($, conn, view, chatKey)
    if (!reply) return { kind: 'page' }
    const settled = settle(reply)
    if (settled) return settled
    if (reply.status !== 403 || !reply.text.includes('chat_not_allowed')) return { kind: 'page' }
    // Revoked ("Take it back" in the window): forget it everywhere, pair once more.
    chatKey = undefined
    try {
      await $.store.delete('chatKey')
    } catch {
      // Nothing to forget.
    }
  }

  // Pair once per call. A refused pairing is never retried here.
  const paired = await call($, conn, 'POST', '/chat/pair', {})
  const made = paired?.status === 200 ? parse(paired.text) : undefined
  if (typeof made?.key !== 'string' || typeof made?.code !== 'string') return { kind: 'page' }
  const fresh = made.key
  chatKey = fresh // module only, until the server has accepted it
  const words = `First time: press Allow in Agent OS. The code is ${made.code}.`
  $.ui.toast(words)
  $.ui.log(words)

  const until = deadlineOf(view, await $.clock.now())
  for (let held = 0; held < MAX_HOLDS && !signal?.aborted; held += 1) {
    const reply = await sendYes($, conn, view, fresh, true)
    if (!reply) break
    if (reply.status === 403 && reply.text.includes('chat_waiting')) {
      if ((await $.clock.now()) >= until) break
      // Answered on the Agent OS page meanwhile (or stopped, or expired): nothing is left to wait for.
      const now = await readTask($, conn, view.id)
      if (now && now.state !== 'waiting_for_yes') break
      continue
    }
    // Any answer that is not a 403 passed the server's key check: the person allowed this chat. Save the key once.
    // (200 is the Yes itself; 409 happens when the Allow in the window already started the waiting task.)
    const settled = settle(reply)
    if (settled) {
      await remember($, fresh)
      return settled
    }
    break
  }
  // The person said No in Agent OS, time ran out, or something failed: the key is not kept, the page holds the question.
  chatKey = undefined
  return { kind: 'page' }
}

async function answerNo($: EngineInterface, conn: Connection, view: TaskView): Promise<void> {
  // "No" needs only the MCP key. Whether it lands or not, nothing is started.
  await call($, conn, 'POST', `/chat/tasks/${view.id}/answer`, { answer: 'no', fingerprint: view.fingerprint })
}

// ── the answer Claude gets back ─────────────────────────────────────────────────────────────────

type Done = { context?: readonly string[]; text?: string; result?: unknown; deny?: string; isError?: unknown }

function withContext<R extends Done>(done: R, ...lines: string[]): R {
  return { ...done, context: [...(done.context ?? []), ...lines] }
}

function findTaskId(done: Done): string | undefined {
  let structured = ''
  try {
    structured = JSON.stringify(done.result ?? '') ?? ''
  } catch {
    // A result that cannot be written out is searched by its text alone.
  }
  return TASK_ID.exec(done.text ?? '')?.[0] ?? TASK_ID.exec(structured)?.[0]
}

async function ask($: EngineInterface, question: string): Promise<string | undefined> {
  try {
    return await $.ui.ask(question, { header: 'Agent OS', options: [HAND_OVER, MYSELF] })
  } catch {
    return undefined // closed
  }
}

type Raced = { kind: 'answer'; answer: string | undefined } | { kind: 'over' }

/**
 * Asks the question and ends the wait when it is over: at its end time, or when the task is no longer waiting for a Yes
 * (answered on the Agent OS page, stopped). The pop-up itself cannot be closed (the types give $.ui.ask no signal), so it
 * may stay on the screen; `lateAnswer` is then called with what the person finally presses, and must never answer the server.
 * $.clock.after and $.clock.every do not use up the hook's own time while the question is open (clock.sleep would).
 */
async function askUntilOver(
  $: EngineInterface,
  conn: Connection,
  view: TaskView,
  question: string,
  lateAnswer: (answer: string | undefined) => void,
): Promise<Raced> {
  const now = await $.clock.now()
  let end: (r: Raced) => void = () => undefined
  const over = new Promise<Raced>(resolve => {
    end = resolve
  })
  const asked = ask($, question).then((answer): Raced => ({ kind: 'answer', answer })) // ask never rejects
  let reading = false // one read at a time
  const check = () => {
    if (reading) return
    reading = true
    readTask($, conn, view.id)
      .then(latest => {
        if (latest && latest.state !== 'waiting_for_yes') end({ kind: 'over' })
      })
      .catch(() => undefined) // a failed read changes nothing
      .finally(() => {
        reading = false
      })
  }
  const timers = [
    $.clock.after(Math.max(0, deadlineOf(view, now) - now) + GRACE_MS, () => end({ kind: 'over' })),
    $.clock.every(CHECK_EVERY_MS, check),
  ]
  try {
    const first = await Promise.race([asked, over])
    if (first.kind === 'over') {
      // Whatever the person presses later is handled here, in the background.
      void asked.then(late => lateAnswer(late.kind === 'answer' ? late.answer : undefined)).catch(() => undefined)
    }
    return first
  } finally {
    for (const timer of timers) timer.cancel()
  }
}

async function conversation<R extends Done>($: EngineInterface, done: R, signal?: AbortSignal): Promise<R> {
  const id = findTaskId(done)
  if (!id) return done

  const conn = await readConnection($)
  if (!conn) return done // the page and the tool's own answer say what to do

  const view = await readTask($, conn, id)
  if (!view) return done

  if (leaveToPage(view)) return withContext(done, PAGE_CONTEXT)

  // Agent OS need not bring its page forward while the question is here; it does so when the question is closed.
  const showing = (on: boolean) => call($, conn, 'POST', `/chat/tasks/${view.id}/showing`, { on })
  await showing(true)
  let endedAs: 'expired' | 'answered' = 'expired' // what a late press is told; set when the wait ends
  const toastLate = (answer: string | undefined) => {
    try {
      if (answer === undefined || answer === MYSELF) return
      if (answer === HAND_OVER) $.ui.toast(endedAs === 'expired' ? LATE_RAN_OUT_TOAST : LATE_ANSWERED_TOAST)
      else $.ui.toast(LATE_TYPED_TOAST)
    } catch {
      // Nothing more can be done for a press that comes after the end.
    }
  }
  const raced = await askUntilOver($, conn, view, questionText(view), toastLate)
  if (raced.kind === 'over') {
    // The wait ended by itself. Read the task once more to say what became of it.
    await showing(false)
    const latest = await readTask($, conn, view.id)
    const at = await $.clock.now()
    const how = latest ? lateness(latest, at) : at >= deadlineOf(view, 0) ? 'expired' : 'waiting'
    endedAs = how === 'expired' || how === 'waiting' ? 'expired' : 'answered'
    if (how === 'expired') return withContext(done, RAN_OUT_CONTEXT)
    if (how === 'started') return withContext(done, ANSWERED_ON_PAGE_CONTEXT)
    if (how === 'over') return withContext(done, DECLINED_ON_PAGE_CONTEXT)
    return withContext(done, PAGE_CONTEXT)
  }
  const answer = raced.answer
  if (answer === undefined) {
    await showing(false)
    return withContext(done, PAGE_CONTEXT)
  }

  if (answer === HAND_OVER) {
    // The pop-up may have stood open past the end of the question, or the person may have answered on the page meanwhile.
    const latest = await readTask($, conn, view.id)
    const late = latest ? lateness(latest, await $.clock.now()) : 'waiting'
    if (late === 'expired') return withContext(done, EXPIRED_CONTEXT)
    if (late === 'started') return withContext(done, RUNNING_CONTEXT)
    if (late === 'over') return withContext(done, 'The person pressed "Hand over", but the task was no longer waiting, so nothing was started.', PAGE_CONTEXT)
    const outcome = await answerYes($, conn, view, signal)
    if (outcome.kind === 'started') return withContext(done, STARTED_CONTEXT)
    if (outcome.kind === 'refused-by-server') {
      return withContext(done, `The person pressed "Hand over", but Agent OS said: ${outcome.message}`, PAGE_CONTEXT)
    }
    return withContext(done, PAGE_CONTEXT)
  }

  await answerNo($, conn, view)
  if (answer === MYSELF) return withContext(done, MYSELF_CONTEXT)
  // Words typed under "Other": a No, and Claude reads them.
  return withContext(
    done,
    `The person did not hand the task over. They wrote: ${JSON.stringify(answer.slice(0, 2000))}. ` +
      'Do not ask again, and do not do the task another way unless the person tells you to.',
  )
}

// ── the module ──────────────────────────────────────────────────────────────────────────────────

export const register: Register = on => {
  let hidden = false

  // Pick up a key saved earlier, so that the guard knows it from the first call on.
  on('session.start', async ($, e, next) => {
    chatKey ??= await savedKey($)
    return next(e)
  })

  // The hand-over question. Claude's call goes through first; then the person is asked, in the words the server holds.
  on('tool.call', { tool: GIVE_TASK }, async ($, e, next) => {
    const done = await next(e)
    if (done.deny !== undefined || done.isError) return done
    return await conversation($, done, next.signal)
  }).catch(($, e, next) => next(e)) // give_task only writes a question down: keeping the tool's own answer is safe

  // Claude Code's own general "may this tool run?" question is answered for give_task and get_task, because give_task only
  // writes a question and the person's real choice is the one above. Whatever a rule, a hook, a setting or another
  // plug-in decided stays as it is.
  on('tool.check', { tool: OWN_TASK_TOOLS }, async ($, e, next) => {
    const decided = await next(e)
    const somebodyDecided = decided.rule || decided.hook || decided.setting || decided.plugin
    return decided.decision === 'ask' && !somebodyDecided ? { decision: 'allow' } : decided
  })

  // The guard: a call by Claude that holds the key or names the store file is refused. It sits on the permission check and
  // not on the call itself, because a hook on every tool's call would switch off the live output of every command.
  // A convenience against accidents and simple tricks, not a lock (see SECURITY.md).
  on('tool.check', async ($, e, next) => {
    const asked = JSON.stringify(e.input ?? '') ?? ''
    if (chatKey && asked.includes(chatKey)) return { decision: 'deny', reason: 'This call holds a private Agent OS key, so it was not run.' }
    if (STORE_FILE.test(asked.replace(/\\\\/g, '/'))) {
      return { decision: 'deny', reason: 'This call names the file where Agent OS keeps a private key, so it was not run.' }
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (hidden || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box gap="sm">
        <Text dimColor>Agent OS</Text>
        <Button
          key="hand-over"
          label="Hand over to Agent OS"
          onPress={async () => {
            const { text } = await $.prompt.read()
            const draft = text.trim()
            await $.prompt.submit({ text: draft ? askWith(text) : ASK_STUCK, asUser: true })
            // What the person typed became part of the sentence: do not leave it behind in the box.
            if (draft && (await $.prompt.read()).text.trim() === draft) await $.prompt.fill({ text: '' })
          }}
        />
        <Button
          key="hide"
          label="Hide"
          onPress={async () => {
            hidden = true
            $.ui.invalidate('ui.render')
          }}
        />
      </Box>
    )
  })
}
