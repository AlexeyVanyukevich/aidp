// UserPromptSubmit hook: when the prompt asks for a gate review or a note, inject the gate-review skill's rules.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// A word goes on while a letter, number, mark or connector follows, so "reviews", "review_x" and
// "review" with a combining accent do not match. Python's `\b`, which the hook once used, ended
// the word before a mark or a connector other than `_`; no prompt in the dataset tells them apart.
const WORD = '[\\p{L}\\p{N}\\p{Mn}\\p{Mc}\\p{Pc}]'

const GATE = new RegExp(
  // Optional task keys ("aidp-12"), a bare project key, "please" or "again".
  '^\\s*(?:(?:[a-z]+-\\p{Nd}+|aidp|chr|zlc|zlr|please|pls|again)[\\s,]+)*' +
    '(?:' +
    'r+e-?r?e?view|ve?w?rify' + // review, rreview, re-review, verify and their typos
    '|giv(?:e)?(?:\\s+me)?\\s+an?\\s+(?:answer\\s+(?:with|and)\\s+(?:a\\s+)?)?note' +
    '|can\\s+i\\s+approve' +
    `)(?!${WORD})` +
    `(?!\\s+why(?!${WORD}))`, // "review why the run failed" is an investigation, not a gate
  'iu',
)

// The skill is hidden from the model (disable-model-invocation), so its rules arrive here instead.
const SKILL = resolve(join(import.meta.dirname, '..', 'skills', 'gate-review', 'SKILL.md'))

/** Drops the skill's front matter as Python's `splitlines(keepends=True)` would, line endings kept. */
function body(text) {
  let lines = text.split(/(?<=\r\n|\r(?!\n)|\n)/)
  if (lines.length > 0 && lines[0].trim() === '---') {
    const closing = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
    if (closing !== -1) lines = lines.slice(closing + 1)
  }
  return lines.join('').replace(/^\n+/, '')
}

function main() {
  // A board run's agents load this repository's settings too; the owner's review rules are not theirs.
  if (process.env.BOARD_RUN_ID) return 0

  let prompt
  try {
    prompt = JSON.parse(readFileSync(0, 'utf8')).prompt ?? ''
  } catch {
    return 0
  }
  if (typeof prompt !== 'string' || !GATE.test(prompt)) return 0

  let text
  try {
    text = readFileSync(SKILL, 'utf8')
  } catch (error) {
    // Exit 1 shows the problem without blocking the prompt; exit 2 would block it.
    const reason = error instanceof Error ? error.message.replace(/, \w+ '.*'$/, '') : String(error)
    process.stderr.write(`gate-review hook: cannot read ${SKILL}: ${reason}\n`)
    return 1
  }

  const output = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext:
        'This prompt is a gate review request. Follow the rules below.\n\n' + body(text),
    },
  }
  process.stdout.write(JSON.stringify(output) + '\n')
  return 0
}

process.exitCode = main()
