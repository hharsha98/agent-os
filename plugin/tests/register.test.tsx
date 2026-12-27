import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const ROW = { plugin: 'agent-os', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false } } as const

// Plays the prompt box: what is typed in it, and what the button writes there. A sent prompt would show up in `sent`.
function box(on: On, typed: string) {
  const seen = { filled: [] as string[], sent: 0 }
  on('prompt.read', () => ({ value: { text: typed, cursor: typed.length } }))
  on('prompt.fill', (_, e) => {
    seen.filled.push(e.text)
    return { isFilled: true, text: e.text, cursor: e.text.length }
  })
  on('prompt.submit', ($, e, next) => {
    seen.sent += 1
    return next(e)
  })
  return seen
}

test('with an empty prompt box the button writes the sentence for a stuck chat and sends nothing', async ($, on) => {
  const seen = box(on, '')
  const ui = await $.ui.mount(ROW as never)
  await ui.press({ key: 'hand-over' })
  expect(seen.filled).toEqual(['You are stuck on this. Hand it over to Hermes with Agent OS.'])
  expect(seen.sent).toBe(0)
  await ui.unmount()
})

test('what the person typed is kept, word for word', async ($, on) => {
  const seen = box(on, '  Open Calculator and work out 4827 × 396 ')
  const ui = await $.ui.mount(ROW as never)
  await ui.press({ key: 'hand-over' })
  expect(seen.filled).toEqual(['Hand this over to Hermes with Agent OS: Open Calculator and work out 4827 × 396'])
  expect(seen.sent).toBe(0)
  await ui.unmount()
})

test('Hide takes the row away', async $ => {
  const ui = await $.ui.mount(ROW as never)
  expect(await ui.find({ key: 'hand-over' })).toBeDefined()
  await ui.press({ key: 'hide' })
  expect(await ui.find({ key: 'hand-over' })).toBeUndefined()
  await ui.unmount()
})
