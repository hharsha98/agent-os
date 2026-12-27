import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const ROW = { plugin: 'agent-os', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false } } as const

// Plays the prompt box: what is typed in it, what the button sends, and what it clears. The box keeps the draft when
// the engine does not clear it, as the real one may not.
function box(on: On, typed: string) {
  const seen = { filled: [] as string[], sent: [] as string[], asUser: [] as boolean[] }
  let draft = typed
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }))
  on('prompt.fill', (_, e) => {
    seen.filled.push(e.text)
    draft = e.text
    return { isFilled: true, text: e.text, cursor: e.text.length }
  })
  on('prompt.submit', (_, e) => {
    seen.sent.push(e.text)
    seen.asUser.push((e.origin as { asUser?: true }).asUser === true)
    return { text: e.text } as never
  })
  return seen
}

test('with an empty prompt box the button sends the sentence for a stuck chat, as the person', async ($, on) => {
  const seen = box(on, '')
  const ui = await $.ui.mount(ROW as never)
  await ui.press({ key: 'hand-over' })
  expect(seen.sent).toEqual(['You are stuck on this. Hand it over to Hermes with Agent OS.'])
  expect(seen.asUser).toEqual([true])
  expect(seen.filled).toEqual([]) // nothing was typed, so there is nothing to clear
  await ui.unmount()
})

test('what the person typed is sent word for word, and the draft is cleared', async ($, on) => {
  const seen = box(on, '  Open Calculator and work out 4827 × 396 ')
  const ui = await $.ui.mount(ROW as never)
  await ui.press({ key: 'hand-over' })
  expect(seen.sent).toEqual(['Hand this over to Hermes with Agent OS: Open Calculator and work out 4827 × 396'])
  expect(seen.filled).toEqual([''])
  await ui.unmount()
})

test('the button says what it does now', async ($, on) => {
  box(on, '')
  const ui = await $.ui.mount(ROW as never)
  expect(JSON.stringify(await ui.find({ key: 'hand-over' }))).toContain('Hand over to Agent OS')
  await ui.unmount()
})

test('Hide takes the row away', async $ => {
  const ui = await $.ui.mount(ROW as never)
  expect(await ui.find({ key: 'hand-over' })).toBeDefined()
  await ui.press({ key: 'hide' })
  expect(await ui.find({ key: 'hand-over' })).toBeUndefined()
  await ui.unmount()
})
