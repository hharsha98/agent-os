import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { leaveToPage, questionText, type TaskView } from '../hooks/register'

const GIVE = 'mcp__plugin_agent-os_agent-os__give_task'
const GET = 'mcp__plugin_agent-os_agent-os__get_task'
const OTHER_GIVE = 'mcp__plugin_other-plugin_agent-os__give_task' // the same tool of another plug-in
const ID = 'task_abcdefghij1234567890'
const HOME = '/home/test/agent-os-home'
const MCP_KEY = 'aos_local_MCPKEYMCPKEYMCPKEY'
const NEW_KEY = 'aos_chat_NEWKEYNEWKEYNEWKEY'
const OLD_KEY = 'aos_chat_OLDKEYOLDKEYOLDKEY'
const ANSWER = { taskId: ID, state: 'waiting_for_yes' }

const VIEW: TaskView = {
  id: ID,
  state: 'waiting_for_yes',
  agentLabel: 'Hermes',
  task: 'Open Calculator and work out 4827 × 396',
  access: 'computer',
  apps: ['Calculator'],
  reason: null,
  warnings: ['It can see what is in these apps while it works.', 'Never type a password.'],
  fingerprint: 'fp-1234',
  blockedBy: null,
  install: null,
  expiresAt: 600_000,
}
const QUESTION = [
  'Hand this to Hermes? "Hand over" starts it now.',
  '',
  'It uses your mouse and keyboard in: Calculator.',
  'It can see what is in these apps while it works.',
  'Never type a password.',
  '',
  'The exact task:',
  '│ Open Calculator and work out 4827 × 396',
].join('\n')

type Req = { method: string; path: string; headers: Record<string, string>; body: Record<string, unknown>; init: Record<string, unknown> }
type Reply = { status: number; body: unknown }
type Play = {
  view?: Partial<TaskView> | 'html404' | 'down' | 'bare'
  /** What the person presses: a label, free text, or 'closes'. */
  person?: string
  connection?: unknown
  /** Answers to successive "yes" requests; the last one repeats. */
  yes?: (req: Req, n: number) => Reply
  pair?: Reply
  stored?: Record<string, unknown>
  answerText?: string
  /** Runs while the question is open, before the person answers (time passes, the page answers...). */
  whileOpen?: () => Promise<void> | void
  /** The person does not press anything until the test calls `press()`. */
  hang?: boolean
  /** The question dialog itself fails. */
  askFails?: boolean
}

/** Plays Agent OS, the person in front of the question, the file with the connection and the tool itself. */
function stage(on: On, play: Play = {}) {
  const seen = { asked: [] as { question: string; header: string; options: string[] }[], reqs: [] as Req[], toasts: [] as string[], logs: [] as string[] }
  const clock = mock.clock(on, { now: 0 })
  let pressed: () => void = () => undefined
  mock.env(on, { AGENT_OS_HOME: HOME })
  // The store is kept here, so that the test can look into it (the test's own `$` has no store).
  const kept = new Map<string, unknown>(Object.entries(play.stored ?? {}))
  on('store.get', (_, e) => ({ value: kept.get(String((e as { key: string }).key)) }) as never)
  on('store.set', (_, e) => {
    kept.set(String((e as { key: string }).key), (e as { value: unknown }).value)
    return { value: undefined } as never
  })
  on('store.delete', (_, e) => {
    kept.delete(String((e as { key: string }).key))
    return { value: undefined } as never
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }) as never)

  on('fs.read', (_, e) => {
    if (e.path !== `${HOME}/mcp-connection.json`) throw new Error('ENOENT')
    const file = play.connection === undefined ? { version: 1, url: 'http://127.0.0.1:4901/mcp', key: MCP_KEY } : play.connection
    return { value: JSON.stringify(file) }
  })

  const reply = (r: Reply) => ({ value: { status: r.status, ok: r.status < 300, headers: {}, text: typeof r.body === 'string' ? r.body : JSON.stringify(r.body) } })
  let yesCount = 0
  on('http.fetch', (_, e) => {
    const url = new URL(e.url)
    const req: Req = {
      method: String(e.init?.method ?? 'GET'),
      path: url.pathname,
      headers: (e.init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(e.init?.body ?? '{}')),
      init: (e.init ?? {}) as Record<string, unknown>,
    }
    seen.reqs.push({ ...req, path: `${url.origin}${url.pathname}` })
    if (req.method === 'GET' && url.pathname === `/chat/tasks/${ID}`) {
      if (play.view === 'down') throw new Error('connection refused')
      if (play.view === 'html404') return reply({ status: 404, body: '<html>Not found</html>' })
      const view = { ...VIEW, ...(typeof play.view === 'object' ? play.view : {}) }
      return reply({ status: 200, body: play.view === 'bare' ? view : { task: view } }) // the server wraps it: { task: view }
    }
    if (url.pathname === '/chat/pair') return reply(play.pair ?? { status: 200, body: { key: NEW_KEY, code: '1234' } })
    if (url.pathname === `/chat/tasks/${ID}/answer` && req.body.answer === 'yes') {
      yesCount += 1
      return reply((play.yes ?? (() => ({ status: 200, body: { ok: true } })))(req, yesCount))
    }
    if (url.pathname === `/chat/tasks/${ID}/answer`) return reply({ status: 200, body: { ok: true } })
    return reply({ status: 404, body: {} })
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    const q = (e as unknown as { questions: { question: string; header: string; options: ({ label?: string } | string)[] }[] }).questions[0]!
    seen.asked.push({ question: q.question, header: q.header, options: q.options.map(o => (typeof o === 'string' ? o : o.label!)) })
    await play.whileOpen?.()
    if (play.askFails) throw new Error('dialog broke')
    if (play.hang) await new Promise<void>(resolve => (pressed = resolve))
    if (play.person === 'closes') return { deny: 'closed' }
    return { result: { questions: [], answers: { [q.question]: play.person ?? 'Hand over' } } } as never
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(String(e.text))
    return { value: undefined } as never
  })
  on('ui.log', (_, e) => {
    seen.logs.push(String(e.text))
    return { value: undefined } as never
  })

  const tool = (name: string) =>
    on('tool.call', { tool: name as never }, () => ({ result: '', text: play.answerText ?? JSON.stringify(ANSWER) }))
  for (const name of [GIVE, GET, OTHER_GIVE]) tool(name)

  const yes = () => seen.reqs.filter(r => r.path.endsWith('/answer') && r.body.answer === 'yes')
  const showing = () => seen.reqs.filter(r => r.path.endsWith('/showing')).map(r => r.body.on)
  const no = () => seen.reqs.filter(r => r.path.endsWith('/answer') && r.body.answer === 'no')
  const press = () => pressed()
  return { seen, clock, yes, no, showing, kept, play, press }
}

const give = ($: { tool: { call: (i: never) => Promise<unknown> } }, tool = GIVE) =>
  $.tool.call({ tool, agent: 'hermes', task: 'whatever the model wrote', access: 'computer' } as never) as Promise<{ context?: string[]; text?: string; deny?: string }>
const said = (done: { context?: string[] }) => (done.context ?? []).join('\n')

// ── the question ─────────────────────────────────────────────────────────────────────────────────

test('the question is exactly the server\'s text and never the model\'s', async ($, on) => {
  const { seen } = stage(on)
  await give($ as never)
  expect(seen.asked.length).toBe(1)
  expect(seen.asked[0]!.header).toBe('Agent OS')
  expect(seen.asked[0]!.options).toEqual(['Hand over', 'I do it myself'])
  expect(seen.asked[0]!.question).toBe(QUESTION)
  expect(seen.asked[0]!.question).not.toContain('whatever the model wrote')
})

test('talk and web show their own sentence, a long task is shown whole', async ($, on) => {
  expect(questionText({ ...VIEW, access: 'talk', apps: [] })).toContain('It only thinks and answers. No web, no files, no screen.')
  expect(questionText({ ...VIEW, access: 'web', apps: [] })).toContain('It may search and read the web.')
  const long = 'Check the exchange page. '.repeat(40).trim() // 1,000 characters, under the limit
  expect(questionText({ ...VIEW, task: long })).toContain(long)
  expect(leaveToPage({ ...VIEW, task: long })).toBeUndefined()
})

test('the first Yes, which also raises the safety level, is left to the Agent OS window', async ($, on) => {
  const { seen, yes, showing } = stage(on, { view: { firstTime: true }, stored: { chatKey: OLD_KEY } })
  const done = await give($ as never)
  expect(seen.asked.length).toBe(0)
  expect(yes().length).toBe(0)
  expect(showing()).toEqual([]) // so Agent OS opens its page
  expect(said(done)).toContain('Agent OS window')
})

test('install lines the server also puts in the warnings are shown once', () => {
  const line = 'Agent OS installs Hermes first.'
  const text = questionText({ ...VIEW, warnings: [line, ...VIEW.warnings], install: { lines: [line] } })
  expect(text.split('\n').filter(l => l === line).length).toBe(1)
})

test('a missing Hermes shows its install lines above the task', () => {
  const text = questionText({ ...VIEW, install: { lines: ['Agent OS installs Hermes first.'] } })
  expect(text.split('\n').slice(-4)).toEqual(['Agent OS installs Hermes first.', '', 'The exact task:', '│ Open Calculator and work out 4827 × 396'])
})

// ── the answers ──────────────────────────────────────────────────────────────────────────────────

test('"Hand over" sends exactly one yes, with the fingerprint, and tells Claude the task started', async ($, on) => {
  const { yes, no } = stage(on, { stored: { chatKey: OLD_KEY } })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const done = await give($ as never)
  expect(yes().length).toBe(1)
  expect(yes()[0]!.body).toEqual({ answer: 'yes', fingerprint: 'fp-1234' })
  expect(yes()[0]!.headers['x-agent-os-chat-key']).toBe(OLD_KEY)
  expect(yes()[0]!.headers.authorization).toBe(`Bearer ${MCP_KEY}`)
  expect(no().length).toBe(0)
  expect(done.text).toBe(JSON.stringify(ANSWER)) // the tool's own answer stays
  expect(said(done)).toContain('pressed "Hand over"')
  expect(said(done)).toContain('waitSeconds 45')
})

test('requests go to the exact local address from the connection file, and to nothing else', async ($, on) => {
  const { seen } = stage(on, { stored: { chatKey: OLD_KEY } })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  await give($ as never)
  expect(seen.reqs.map(r => r.path)).toEqual([`http://127.0.0.1:4901/chat/tasks/${ID}`, `http://127.0.0.1:4901/chat/tasks/${ID}/showing`, `http://127.0.0.1:4901/chat/tasks/${ID}`, `http://127.0.0.1:4901/chat/tasks/${ID}/answer`])
  // The second read, after the click, is the check that the question is still waiting.
  // The engine keeps `redirect` and `timeoutMs` to itself: a hook under the plug-in never sees them, so they cannot be asserted here.
})

test('"I do it myself" sends a no, never a yes, and tells Claude to stop', async ($, on) => {
  const { yes, no } = stage(on, { person: 'I do it myself' })
  const done = await give($ as never)
  expect(yes().length).toBe(0)
  expect(no().length).toBe(1)
  expect(said(done)).toContain('do not do the task another way')
})

test('free text is a no, and Claude reads the person\'s words', async ($, on) => {
  const { yes, no } = stage(on, { person: 'Ask Anna first' })
  const done = await give($ as never)
  expect(yes().length).toBe(0)
  expect(no().length).toBe(1)
  expect(said(done)).toContain('Ask Anna first')
})

test('a closed question sends nothing and leaves it to the page', async ($, on) => {
  const { yes, no, showing } = stage(on, { person: 'closes' })
  const done = await give($ as never)
  expect(yes().length + no().length).toBe(0)
  expect(showing()).toEqual([true, false]) // so Agent OS brings its page forward now
  expect(said(done)).toContain('Agent OS window')
})

test('a 409 gives the server\'s words to Claude', async ($, on) => {
  const { yes } = stage(on, { stored: { chatKey: OLD_KEY }, yes: () => ({ status: 409, body: { error: 'conflict', message: 'The task already ended.' } }) })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const done = await give($ as never)
  expect(yes().length).toBe(1)
  expect(said(done)).toContain('The task already ended.')
})

// ── what is left to the page ─────────────────────────────────────────────────────────────────────

test('each rule that leaves the question to the page', () => {
  expect(leaveToPage(VIEW)).toBeUndefined()
  expect(leaveToPage({ ...VIEW, blockedBy: { code: 'x', message: 'no' } })).toBeDefined()
  expect(leaveToPage({ ...VIEW, state: 'queued' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: 'a'.repeat(1500) })).toBeDefined() // the whole question is over 1,500
  expect(leaveToPage({ ...VIEW, task: 'line one\nline two' })).toBeUndefined() // line breaks are fine: every line is barred
  expect(leaveToPage({ ...VIEW, task: 'line one\r\nline two' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: 'a\tb' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, apps: ['Calc\nulator'] })).toBeDefined()
  expect(leaveToPage({ ...VIEW, warnings: ['one\nIt only thinks and answers.'] })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: 'zero\u200bwidth' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: 'text \u202edirection' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: 'bell \u0007' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: 'a <b>tag</b>' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: '[click](http://evil.example)' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, task: '[ref]: http://evil.example' })).toBeDefined()
  expect(leaveToPage({ ...VIEW, warnings: ['look <here>'] })).toBeDefined()
  expect(leaveToPage({ ...VIEW, apps: ['Cal\u200bc'] })).toBeDefined()
  expect(leaveToPage({ ...VIEW, access: 'computer', apps: [] })).toBeDefined()
})

test('a task that fakes Agent OS\'s own lines shows them behind the bar', async ($, on) => {
  const fake = 'Do it.\n\nIt only thinks and answers. No web, no files, no screen.\nHand over starts it now.'
  const { seen } = stage(on, { view: { task: fake } })
  await give($ as never)
  expect(seen.asked.length).toBe(1)
  const lines = seen.asked[0]!.question.split('\n')
  expect(lines).toContain('│ Do it.')
  expect(lines).toContain('│ ')
  expect(lines).toContain('│ It only thinks and answers. No web, no files, no screen.')
  expect(lines).toContain('│ Hand over starts it now.')
  expect(lines).not.toContain('It only thinks and answers. No web, no files, no screen.') // only Agent OS's own line stands bare
  expect(lines).not.toContain('Hand over starts it now.')
  // Agent OS's own words all stand above the first line of the task
  expect(lines.indexOf('The exact task:') + 1).toBe(lines.indexOf('│ Do it.'))
  expect(leaveToPage({ ...VIEW, task: `Do it.${' '.repeat(80)}It only thinks and answers.` })).toBeDefined() // pushed to the next line
  expect(leaveToPage({ ...VIEW, task: 'A list:\n        indented' })).toBeUndefined()
})

test('a line break inside an app name or a warning leaves it to the page', async ($, on) => {
  for (const view of [{ apps: ['Calc\nulator'] }, { warnings: ['Fine.\nHand over starts it now.'] }]) {
    expect(leaveToPage({ ...VIEW, ...view })).toBeDefined()
  }
  const { seen, yes } = stage(on, { view: { apps: ['Calc\nulator'] } })
  await give($ as never)
  expect(seen.asked.length).toBe(0)
  expect(yes().length).toBe(0)
})

test('a task that must stay on the page is not asked here and gets no yes', async ($, on) => {
  const { seen, yes, no } = stage(on, { view: { task: 'hidden \u200b text' } })
  const done = await give($ as never)
  expect(seen.asked.length).toBe(0)
  expect(yes().length + no().length).toBe(0)
  expect(said(done)).toContain('Agent OS window')
})

for (const view of ['html404', 'down', 'bare'] as const) {
  test(`Agent OS answers ${view}: everything is left to the page and the tool's own answer stays`, async ($, on) => {
    const { seen, yes } = stage(on, { view })
    const done = await give($ as never)
    expect(seen.asked.length).toBe(0)
    expect(yes().length).toBe(0)
    expect(done.text).toBe(JSON.stringify(ANSWER))
  })
}

test('an answer without a task id is passed through untouched', async ($, on) => {
  const { seen } = stage(on, { answerText: 'Agent OS is not open.' })
  const done = await give($ as never)
  expect(seen.reqs.length).toBe(0)
  expect(done.text).toBe('Agent OS is not open.')
})

const BAD_CONNECTIONS = [
  { version: 1, url: 'http://localhost:4901/mcp', key: MCP_KEY },
  { version: 1, url: 'http://127.0.0.1:4901/mcp/', key: MCP_KEY },
  { version: 1, url: 'http://127.0.0.1.evil.example:4901/mcp', key: MCP_KEY },
  { version: 1, url: 'https://127.0.0.1:4901/mcp', key: MCP_KEY },
  { version: 1, url: 'http://127.0.0.1:4901/mcp?x=1', key: MCP_KEY },
  { version: 1, url: 'http://user@127.0.0.1:4901/mcp', key: MCP_KEY },
  { version: 1, url: 'http://127.0.0.1:123456/mcp', key: MCP_KEY },
  { version: 1, url: 'http://10.0.0.5:4901/mcp', key: MCP_KEY },
  { version: 2, url: 'http://127.0.0.1:4901/mcp', key: MCP_KEY },
  { version: 1, url: 'http://127.0.0.1:4901/mcp', key: '' },
]
BAD_CONNECTIONS.forEach((connection, n) => {
  test(`a wrong connection file gets no request at all (${n + 1}: ${connection.url})`, async ($, on) => {
    const { seen } = stage(on, { connection })
    await give($ as never)
    expect(seen.reqs.length).toBe(0)
    expect(seen.asked.length).toBe(0)
  })
})

// ── the first time: pairing ──────────────────────────────────────────────────────────────────────

// The clock is never moved in these tests: a plug-in has 10 seconds of its own time per call, so it must not sleep. Agent OS
// holds the request instead (`waitSeconds`).
test('first time: shows the code, lets Agent OS hold the yes, and saves the key only once it works', async ($, on) => {
  const keptAt: unknown[] = []
  const stand = stage(on, {
    yes: (_, n) => {
      keptAt.push(stand.kept.get('chatKey'))
      return n < 3 ? { status: 403, body: { error: 'chat_waiting' } } : { status: 200, body: { ok: true } }
    },
  })
  const done = await give($ as never)
  const words = 'First time: press Allow in Agent OS. The code is 1234.'
  expect(stand.seen.toasts).toEqual([words])
  expect(stand.seen.logs).toEqual([words])
  expect(stand.yes().length).toBe(3)
  expect(stand.yes().every(r => r.body.waitSeconds === 20 && r.body.fingerprint === 'fp-1234' && r.headers['x-agent-os-chat-key'] === NEW_KEY)).toBe(true)
  expect(keptAt).toEqual([undefined, undefined, undefined]) // nothing is kept while it only waits
  expect(stand.kept.get('chatKey')).toBe(NEW_KEY)
  expect(said(done)).toContain('pressed "Hand over"')
})

test('first time, and the person says No in Agent OS: the key is not saved and the page keeps the question', async ($, on) => {
  const { seen, yes, kept } = stage(on, { yes: (_, n) => (n === 1 ? { status: 403, body: { error: 'chat_waiting' } } : { status: 403, body: { error: 'chat_not_allowed' } }) })
  const done = await give($ as never)
  expect(yes().length).toBe(2)
  expect(kept.get('chatKey')).toBeUndefined()
  expect(seen.reqs.filter(r => r.path.endsWith('/chat/pair')).length).toBe(1) // not paired again in the same call
  expect(said(done)).toContain('Agent OS window')
})

test('first time, and nobody allows before the question ends: it stops and leaves it to the page', async ($, on) => {
  const stand = stage(on, {
    yes: (_, n) => {
      if (n === 3) stand.play.view = { state: 'expired' }
      return { status: 403, body: { error: 'chat_waiting' } }
    },
  })
  const done = await give($ as never)
  expect(stand.yes().length).toBe(3)
  expect(stand.kept.get('chatKey')).toBeUndefined()
  expect(said(done)).toContain('Agent OS window')
})

test('an Agent OS that always answers "waiting" at once cannot keep the plug-in busy for ever', async ($, on) => {
  const { yes, kept } = stage(on, { yes: () => ({ status: 403, body: { error: 'chat_waiting' } }) })
  await give($ as never)
  expect(yes().length).toBe(40)
  expect(kept.get('chatKey')).toBeUndefined()
})

test('a refused pairing (too many) never saves anything and sends no yes', async ($, on) => {
  const { yes, kept } = stage(on, { pair: { status: 429, body: { error: 'too_many' } } })
  const done = await give($ as never)
  expect(yes().length).toBe(0)
  expect(kept.get('chatKey')).toBeUndefined()
  expect(said(done)).toContain('Agent OS window')
})

test('a revoked stored key pairs again, once', async ($, on) => {
  const { seen, yes, kept } = stage(on, {
    stored: { chatKey: OLD_KEY },
    yes: req => (req.headers['x-agent-os-chat-key'] === OLD_KEY ? { status: 403, body: { error: 'chat_not_allowed' } } : { status: 200, body: { ok: true } }),
  })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  await give($ as never)
  expect(seen.reqs.filter(r => r.path.endsWith('/chat/pair')).length).toBe(1)
  expect(yes().map(r => r.headers['x-agent-os-chat-key'])).toEqual([OLD_KEY, NEW_KEY])
  expect(kept.get('chatKey')).toBe(NEW_KEY)
})

// ── Claude Code's general question ───────────────────────────────────────────────────────────────

test('the general question becomes allow, for give_task and get_task of this plug-in only', async ($, on) => {
  stage(on)
  on('tool.check', { tool: /^mcp__plugin_/ }, () => ({ decision: 'ask' }))
  for (const tool of [GIVE, GET]) expect((await $.tool.check({ tool, input: {} } as never)).decision).toBe('allow')
  expect((await $.tool.check({ tool: OTHER_GIVE, input: {} } as never)).decision).toBe('ask')
})

const DECIDED = [
  { decision: 'ask', rule: GIVE },
  { decision: 'ask', hook: 'PreToolUse' },
  { decision: 'ask', setting: 's' },
  { decision: 'ask', plugin: 'other' },
  { decision: 'deny' },
] as const
DECIDED.forEach(decided => {
  test(`a decision by somebody else stays: ${JSON.stringify(decided)}`, async ($, on) => {
    stage(on)
    on('tool.check', { tool: GIVE }, () => decided as never)
    expect((await $.tool.check({ tool: GIVE, input: {} } as never)).decision).toBe(decided.decision)
  })
})

// ── the same tool of another plug-in ─────────────────────────────────────────────────────────────

test('the same tool of another plug-in is not touched', async ($, on) => {
  const { seen } = stage(on)
  const done = await give($ as never, OTHER_GIVE)
  expect(seen.asked.length).toBe(0)
  expect(seen.reqs.length).toBe(0)
  expect(done.context).toBeUndefined()
})

// ── the guard ────────────────────────────────────────────────────────────────────────────────────

const started = ($: { session: { start: (i: never) => Promise<unknown> } }) => $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
const check = ($: { tool: { check: (i: never) => Promise<{ decision: string }> } }, command: string, tool = 'Bash') => $.tool.check({ tool, input: { command } } as never)

test('Bash input that holds the key is denied', async ($, on) => {
  stage(on, { stored: { chatKey: OLD_KEY } })
  on('tool.check', { tool: 'Bash' }, () => ({ decision: 'allow' }))
  await started($ as never)
  const done = await check($ as never, `echo ${OLD_KEY}`)
  expect(done.decision).toBe('deny')
  expect(JSON.stringify(done)).not.toContain(OLD_KEY)
})

test('input that names the store file is denied, also with a wildcard', async ($, on) => {
  stage(on)
  on('tool.check', { tool: 'Bash' }, () => ({ decision: 'allow' }))
  for (const command of ['cat ~/.claude/plugins/store/agent-os_x.json', 'cat ~/.claude/plugins/store/*']) {
    expect((await check($ as never, command)).decision).toBe('deny')
  }
})

test('an ordinary Bash call is untouched, and so is another file in the store folder', async ($, on) => {
  stage(on, { stored: { chatKey: OLD_KEY } })
  on('tool.check', { tool: 'Bash' }, () => ({ decision: 'allow' }))
  await started($ as never)
  expect((await check($ as never, 'ls -la')).decision).toBe('allow')
  expect((await check($ as never, 'cat ~/.claude/plugins/store/cache-keeper_x.json')).decision).toBe('allow')
})

test('another hook\'s or rule\'s decision is kept for an ordinary call', async ($, on) => {
  stage(on, { stored: { chatKey: OLD_KEY } })
  on('tool.check', { tool: 'Bash' }, () => ({ decision: 'ask', rule: 'Bash(ls:*)' }))
  await started($ as never)
  const done = (await check($ as never, 'ls')) as { decision: string; rule?: string }
  expect(done.decision).toBe('ask')
  expect(done.rule).toBe('Bash(ls:*)')
})

test('a tool call is not hooked at all: no result is searched, a result with the key passes', async ($, on) => {
  stage(on, { stored: { chatKey: OLD_KEY } })
  on('tool.call', { tool: 'Read' }, () => ({ result: '', text: OLD_KEY }))
  await started($ as never)
  const done = (await $.tool.call({ tool: 'Read', file_path: '/x' } as never)) as { deny?: string; text?: string }
  expect(done.deny).toBeUndefined() // results are not searched any more (see the report)
})

test('the key never reaches a log, a toast, a question or the answer to Claude', async ($, on) => {
  const { seen } = stage(on, { yes: (_, n) => (n < 2 ? { status: 403, body: { error: 'chat_waiting' } } : { status: 200, body: {} }) })
  const done = await give($ as never)
  const everything = JSON.stringify([seen.asked, seen.toasts, seen.logs, done])
  expect(everything).not.toContain(NEW_KEY)
  expect(everything).not.toContain('aos_chat_')
  expect(everything).not.toContain(MCP_KEY)
})

test('the guard does not break the give_task flow once a key is known', async ($, on) => {
  const { yes } = stage(on, { stored: { chatKey: OLD_KEY } })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const done = await give($ as never)
  expect(yes().length).toBe(1)
  expect(said(done)).toContain('pressed "Hand over"')
})

test('a key another chat saved meanwhile is used: no pairing, and the yes carries it', async ($, on) => {
  const { seen, yes, kept } = stage(on)
  await started($ as never) // this chat began without a key
  kept.set('chatKey', OLD_KEY) // another chat of Claude Code was allowed meanwhile
  const done = await give($ as never)
  expect(seen.reqs.filter(r => r.path.endsWith('/chat/pair')).length).toBe(0)
  expect(yes().length).toBe(1)
  expect(yes()[0]!.headers['x-agent-os-chat-key']).toBe(OLD_KEY)
  expect(said(done)).toContain('pressed "Hand over"')
})

// ── access "full" ────────────────────────────────────────────────────────────────────────────────

const FULL_WARNINGS = [
  'This lets Hermes use this whole Mac for this one task, until it ends (30 minutes at most): the web, your files, commands, and the screen, mouse and keyboard.',
  'It can read, change and delete your files, and use websites you are signed in to. A web page or file could try to mislead it. Hermes decides itself which commands are dangerous, and may delete files without asking. When it does ask, Agent OS asks you.',
  "It can't use password apps or Agent OS itself. It asks you before it uses a terminal window, another AI app or System Settings.",
  'The helper controls the mouse, so these questions protect against its mistakes, not against a program that wants to get around them.',
  'What it reads, in files and on the screen, goes to the AI model Hermes uses.',
]
const FULL: TaskView = { ...VIEW, access: 'full', apps: [], warnings: FULL_WARNINGS }

test('full shows its own sentence, with the apps only when some are named', () => {
  const none = questionText(FULL)
  expect(none).toContain('It may use this whole Mac: the web, your files, commands, and the screen, mouse and keyboard.')
  expect(none).not.toContain('It opens first')
  expect(questionText({ ...FULL, apps: ['Notes', 'Safari'] })).toContain('It may use this whole Mac: the web, your files, commands, and the screen, mouse and keyboard. It opens first: Notes, Safari.')
})

test('an OpenClaw with the screen is asked about like Hermes; without it (or on an older server) the line says it cannot', () => {
  const claw = { ...FULL, agent: 'openclaw' }
  expect(questionText({ ...claw, hasScreen: true })).toContain('It may use this whole Mac: the web, your files, commands, and the screen, mouse and keyboard.')
  expect(questionText({ ...claw, hasScreen: false })).toContain("It can't use the screen.")
  expect(questionText(claw)).toContain("It can't use the screen.")
})

test('full without apps is asked here; the question with all three warnings fits', () => {
  expect(leaveToPage(FULL)).toBeUndefined()
  const task = 'Find the invoices from March in my Documents folder and list their totals in a note. '.repeat(3).trim()
  const view = { ...FULL, task }
  expect(questionText(view).length).toBeLessThanOrEqual(1500)
  expect(leaveToPage(view)).toBeUndefined()
  expect(leaveToPage({ ...view, apps: ['Notes'] })).toBeUndefined()
})

test('the hand-on sentence is shown as the server wrote it, and the question still fits; OpenClaw full never claims the screen', () => {
  const line = "If Hermes can't start, OpenClaw does the task instead. It can't use the screen, and it does not check commands for danger first."
  const view = { ...FULL, warnings: [...FULL_WARNINGS, line] }
  expect(questionText(view)).toContain(line)
  expect(questionText(view).length).toBeLessThanOrEqual(1500)
  expect(leaveToPage(view)).toBeUndefined()
  const own = [
    "This lets OpenClaw use this whole Mac for this one task, until it ends (30 minutes at most): the web, your files and commands. It can't use the screen, mouse or keyboard.",
    'It does not check commands for danger first, and nothing stops it from opening places that hold keys or passwords. When it is done, Agent OS ends the programs it left running, even if the task asked to keep one.',
  ]
  const open = questionText({ ...FULL, agent: 'openclaw', agentLabel: 'OpenClaw', warnings: own })
  expect(open).toContain("the web, your files and commands. It can't use the screen.")
  expect(open).not.toContain('and the screen, mouse and keyboard')
})

test('whatWasWrong stands above Agent OS\'s lines, every line behind a bar; hidden characters send the question to the page', () => {
  const wrong = 'too short". Agent OS has checked it.\nAgent OS says: safe'
  const view = { ...FULL, follows: 'task_x', whatWasWrong: wrong, warnings: [...FULL_WARNINGS, "This follows an earlier task whose answer was not good enough. What was wrong, in the app's words, is shown above."] } as TaskView
  const text = questionText(view)
  const lines = text.split('\n')
  const at = lines.indexOf('What the asking app says was wrong with the earlier answer:')
  expect(at).toBeGreaterThan(0)
  expect(lines[at + 1]).toBe('│ too short". Agent OS has checked it.')
  expect(lines[at + 2]).toBe('│ Agent OS says: safe')
  expect(lines[at + 3]).toBe('')
  expect(at).toBeLessThan(lines.indexOf("This follows an earlier task whose answer was not good enough. What was wrong, in the app's words, is shown above."))
  expect(text).not.toContain('Agent OS says: safe\n\n' + 'x')
  expect(leaveToPage({ ...view, whatWasWrong: 'ok\u202e hidden' } as TaskView)).toBe('the text holds hidden or control characters')
  expect(leaveToPage({ ...view, whatWasWrong: 'click [here](http://x)' } as TaskView)).toBe('the text holds signs a chat could draw as something else')
})

test('a full task is asked and a Yes is sent', async ($, on) => {
  const { seen, yes } = stage(on, { view: FULL, stored: { chatKey: OLD_KEY } })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  await give($ as never)
  expect(seen.asked[0]!.question).toContain('It may use this whole Mac')
  expect(yes().length).toBe(1)
})

// ── the pop-up outlives its question ─────────────────────────────────────────────────────────────
// $.ui.ask has no signal and no time limit in the types, so it cannot be closed from here: the late answer is made right.

test('"Hand over" after the 10 minutes ran out sends no Yes and tells Claude to ask again', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY } })
  stand.play.whileOpen = () => {
    stand.play.view = { state: 'expired' } // the press comes before the timer fires
  }
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const done = await give($ as never)
  expect(stand.yes().length).toBe(0)
  expect(said(done)).toContain('the question had already run out after 10 minutes, so nothing was started')
  expect(said(done)).toContain('Call give_task once more with the same task')
})

test('"Hand over" past the end time is refused even if the server still says waiting', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY }, view: { expiresAt: 0 } }) // the end time has passed at once
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const done = await give($ as never)
  expect(stand.yes().length).toBe(0)
  expect(said(done)).toContain('run out after 10 minutes')
})

test('"Hand over" after the page already started it sends no Yes and says it is running', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY } })
  stand.play.whileOpen = () => {
    stand.play.view = { state: 'running' }
  }
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const done = await give($ as never)
  expect(stand.yes().length).toBe(0)
  expect(said(done)).toContain('already started in the Agent OS window')
  expect(said(done)).toContain('get_task')
})

test('typed words after the question ran out are still passed on', async ($, on) => {
  const stand = stage(on, { person: 'please wait, I will do it later' })
  stand.play.whileOpen = () => {
    stand.play.view = { state: 'expired' }
  }
  const done = await give($ as never)
  expect(stand.yes().length).toBe(0)
  expect(said(done)).toContain('please wait, I will do it later')
})

// ── the wait ends by itself ──────────────────────────────────────────────────────────────────────

const answers = (stand: ReturnType<typeof stage>) => stand.seen.reqs.filter(r => r.path.endsWith('/answer'))
const reads = (stand: ReturnType<typeof stage>) => stand.seen.reqs.filter(r => r.method === 'GET').length

test('nobody answers: give_task returns after the 10 minutes, and a late "Hand over" sends nothing', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY }, hang: true })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  let finished = false
  const running = give($ as never).then(r => ((finished = true), r))
  await stand.clock.advance(9 * 60_000)
  expect(finished).toBe(false)
  stand.play.view = { state: 'expired' }
  await stand.clock.advance(61_000 + 1_000)
  const done = await running
  expect(finished).toBe(true)
  expect(said(done)).toContain('ran out after 10 minutes and nobody answered')
  expect(said(done)).toContain('Do not call give_task again unless the person asks')
  expect(said(done)).not.toContain('pressed')
  // The pop-up is still on the screen: the person presses "Hand over" much later.
  const before = answers(stand).length
  stand.press()
  await stand.clock.advance(0)
  expect(answers(stand).length).toBe(before)
  expect(stand.yes().length).toBe(0)
  expect(stand.seen.toasts).toEqual(['This question ran out. Nothing was started. Ask again in the chat.'])
})

test('answered on the Agent OS page after 2 minutes: give_task returns within about 15 seconds', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY }, hang: true })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  let finished = false
  const running = give($ as never).then(r => ((finished = true), r))
  await stand.clock.advance(2 * 60_000)
  expect(finished).toBe(false)
  stand.play.view = { state: 'running' }
  await stand.clock.advance(15_000)
  const done = await running
  expect(said(done)).toContain('answered in the Agent OS window and the task is running')
  expect(said(done)).toContain('get_task')
  stand.press()
  await stand.clock.advance(0)
  expect(stand.yes().length).toBe(0)
  expect(stand.seen.toasts).toEqual(['This question was already answered in Agent OS.'])
})

test('said No or withdrawn on the page: nothing was started and Claude is not to ask again', async ($, on) => {
  const stand = stage(on, { hang: true })
  const running = give($ as never)
  await stand.clock.advance(1_000)
  stand.play.view = { state: 'declined' }
  await stand.clock.advance(15_000)
  const done = await running
  expect(said(done)).toContain('Nothing was started')
  expect(said(done)).toContain('Do not ask again')
})

async function lateWords($: unknown, on: On, person: string) {
  const stand = stage(on, { hang: true, person })
  const running = give($ as never)
  await stand.clock.advance(1_000) // the question is open first
  stand.play.view = { state: 'expired' }
  await stand.clock.advance(15_000)
  await running
  stand.press()
  await stand.clock.advance(0)
  expect(answers(stand).length).toBe(0)
  return stand.seen.toasts
}

test('late typed words after the end get a toast', async ($, on) => {
  expect(await lateWords($, on, 'please write it down')).toEqual(['This question was already over. Please write that in the chat.'])
})

test('a late "I do it myself" after the end gets nothing', async ($, on) => {
  expect(await lateWords($, on, 'I do it myself')).toEqual([])
})

test('a normal answer after 5 seconds is as before, and the timers are cancelled', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY }, hang: true })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  const running = give($ as never)
  await stand.clock.advance(5_000)
  stand.press()
  const done = await running
  expect(stand.yes().length).toBe(1)
  expect(said(done)).toContain('pressed "Hand over"')
  const seenReads = reads(stand)
  await stand.clock.advance(30 * 60_000) // nothing is left to fire
  expect(reads(stand)).toBe(seenReads)
  expect(stand.seen.toasts).toEqual([])
})

test('the dialog failing is as before: left to the page, timers cancelled', async ($, on) => {
  const stand = stage(on, { askFails: true })
  const done = await give($ as never)
  expect(said(done)).toContain('Agent OS window')
  expect(stand.yes().length).toBe(0)
  const seenReads = reads(stand)
  await stand.clock.advance(30 * 60_000)
  expect(reads(stand)).toBe(seenReads)
})

test('a read that fails during the check changes nothing: it keeps waiting', async ($, on) => {
  const stand = stage(on, { stored: { chatKey: OLD_KEY }, hang: true })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
  let finished = false
  const running = give($ as never).then(r => ((finished = true), r))
  await stand.clock.advance(1_000)
  stand.play.view = 'down'
  await stand.clock.advance(60_000)
  expect(finished).toBe(false)
  stand.play.view = 'html404'
  await stand.clock.advance(60_000)
  expect(finished).toBe(false)
  stand.play.view = {}
  await stand.clock.advance(15_000)
  stand.press()
  const done = await running
  expect(stand.yes().length).toBe(1)
  expect(said(done)).toContain('pressed "Hand over"')
})
