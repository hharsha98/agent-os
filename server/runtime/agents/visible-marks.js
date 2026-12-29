// ONE function that makes hidden characters visible, used by the runners (before a question is sent) and by the task manager (before it
// is shown). No imports, so both can load it. Line breaks and tabs stay; everything the eye cannot see becomes a mark like ⟨U+202E⟩.
// Hidden = control characters, format characters (zero-width, bidirectional, soft hyphen, BOM, tags), line/paragraph separators,
// private use, lone surrogates, spaces other than a plain one, and a few letters that draw nothing (Hangul fillers, braille blank).
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Zs}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;

export function markHidden(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(HIDDEN, (char) => (char === "\n" || char === "\t" || char === " " ? char : `⟨U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`));
}
