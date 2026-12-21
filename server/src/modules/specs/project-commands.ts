import type { ProjectCommands } from '../../db/schema.js'
import type { LintFinding } from './spec-parser.js'

const SECTION = /^##\s+project commands\s*#*\s*$/i
const NEXT_SECTION = /^##\s+/
const ITEM = /^(?:\d+[.)]|[-*+])\s+(.*)$/
const SETUP_NONE = /^Setup:\s*none$/
// A command stands in a code span: one or more backticks, closed by as many.
const SETUP = /^Setup:\s*(`+)(.*)\1$/
const TEST = /^Test\s+(.*?)(\s+\(default\))?\s*:\s*(`+)(.*)\3$/
const NAME_LIMIT = 40
const COMMAND_LIMIT = 500

/** A span of two or more backticks pads its content with one space on each side. */
const inSpan = (fence: string, content: string) =>
  fence.length > 1 && content.startsWith(' ') && content.endsWith(' ')
    ? content.slice(1, -1)
    : content

const usable = (command: string) => command.trim() !== '' && command.length <= COMMAND_LIMIT

/** The lines of every `## Project commands` section, blank ones left out; null without one. */
function sectionLines(markdown: string): string[] | null {
  let lines: string[] | null = null
  let inside = false
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd()
    if (SECTION.test(line)) {
      inside = true
      lines ??= []
    } else if (NEXT_SECTION.test(line)) inside = false
    else if (inside && line !== '') lines?.push(line)
  }
  return lines
}

/**
 * A Start task's `## Project commands`: the commands it states, or what is wrong with it.
 * `commands` is null exactly when there is a finding. Pure.
 */
export function parseProjectCommands(markdown: string): {
  commands: ProjectCommands | null
  findings: LintFinding[]
} {
  const lines = sectionLines(markdown)
  if (lines === null) return { commands: null, findings: [{ code: 'no_project_commands' }] }
  const findings: LintFinding[] = []
  let setup: string | null = null
  let setups = 0
  const tests: ProjectCommands['tests'] = []
  const names = new Set<string>()
  for (const line of lines) {
    const item = ITEM.exec(line)?.[1]?.trim()
    const text = item ?? line.trim()
    const unknown = () => findings.push({ code: 'commands_unknown_item', text })
    const bad = () => findings.push({ code: 'commands_bad_command', text })
    if (item === undefined) {
      unknown()
      continue
    }
    if (SETUP_NONE.test(item)) {
      setups += 1
      continue
    }
    const stated = SETUP.exec(item)
    if (stated !== null) {
      setups += 1
      const command = inSpan(stated[1] ?? '', stated[2] ?? '')
      if (usable(command)) setup = command
      else bad()
      continue
    }
    const test = TEST.exec(item)
    if (test === null) {
      unknown()
      continue
    }
    const name = (test[1] ?? '').trim()
    const command = inSpan(test[3] ?? '', test[4] ?? '')
    if (name.length < 1 || name.length > NAME_LIMIT)
      findings.push({ code: 'commands_long_name', text: name })
    if (names.has(name.toLowerCase())) findings.push({ code: 'commands_repeated_name', text: name })
    names.add(name.toLowerCase())
    if (!usable(command)) bad()
    tests.push({ name, command, default: test[2] !== undefined })
  }
  if (setups === 0) findings.push({ code: 'commands_setup_missing' })
  if (setups > 1) findings.push({ code: 'commands_setup_repeated' })
  const defaults = tests.filter((test) => test.default).length
  if (tests.length === 0) findings.push({ code: 'commands_no_test' })
  else if (defaults === 0) findings.push({ code: 'commands_no_default' })
  else if (defaults > 1) findings.push({ code: 'commands_two_defaults' })
  return findings.length > 0
    ? { commands: null, findings }
    : { commands: { setup, tests }, findings }
}
