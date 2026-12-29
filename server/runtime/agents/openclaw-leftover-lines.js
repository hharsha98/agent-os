// The beginnings of the lines the OpenClaw runner prints on stderr when it
// cleans up programs that OpenClaw left running. Kept in a tiny file with no
// imports so the runner and the manager can both read the same words.
// After the beginning comes the program's command (one line, at most 60 characters),
// except for the third line, which is complete as it is.

export const LEFTOVER_ENDED_LINE = 'Agent OS ended a program that OpenClaw left running: '
export const LEFTOVER_STUCK_LINE = 'Agent OS could not end a program that OpenClaw left running: '
export const LEFTOVER_UNCHECKED_LINE = 'Agent OS could not check for programs that OpenClaw left running.'
