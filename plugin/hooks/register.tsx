import type { Register } from 'claude-code'

// The only thing this module does: a button above the prompt that writes a sentence into the prompt box. The person
// reads it, changes it if they like, and sends it. The tools do the rest, and Agent OS asks for the Yes in its own
// window. So this button can start nothing by itself, and it needs no key.

export const ASK_STUCK = 'You are stuck on this. Hand it over to Hermes with Agent OS.'
export const askWith = (draft: string) => `Hand this over to Hermes with Agent OS: ${draft.trim()}`

export const register: Register = on => {
  let hidden = false

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (hidden || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box gap="sm">
        <Text dimColor>Agent OS</Text>
        <Button
          key="hand-over"
          label="Hand over"
          onPress={async () => {
            const { text } = await $.prompt.read()
            await $.prompt.fill({ text: text.trim() ? askWith(text) : ASK_STUCK })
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
