import { describe, expect, it } from 'vitest'
import { parseProjectCommands } from '../../src/modules/specs/project-commands.js'
import type { ProjectCommands } from '../../src/db/schema.js'
import type { LintFinding } from '../../src/modules/specs/spec-parser.js'

const section = (...lines: string[]) =>
  `## Goal\nA thing.\n\n## Project commands\n${lines.join('\n')}\n\n## Open questions\n`
const SETUP = '- Setup: `npm ci`'
const TEST = '- Test tests (default): `npm test`'

const valid: { name: string; body: string; commands: ProjectCommands }[] = [
  {
    name: 'a setup command and two tests',
    body: section(SETUP, TEST, '- Test e2e: `npx playwright test`'),
    commands: {
      setup: 'npm ci',
      tests: [
        { name: 'tests', command: 'npm test', default: true },
        { name: 'e2e', command: 'npx playwright test', default: false },
      ],
    },
  },
  {
    name: 'no setup',
    body: section('- Setup: none', TEST),
    commands: { setup: null, tests: [{ name: 'tests', command: 'npm test', default: true }] },
  },
  {
    name: 'a command holding backticks and a name holding a space',
    body: section('- Setup: `` echo `date` ``', '- Test unit tests (default): `make test`'),
    commands: {
      setup: 'echo `date`',
      tests: [{ name: 'unit tests', command: 'make test', default: true }],
    },
  },
]

const broken: { name: string; body: string; findings: LintFinding[] }[] = [
  { name: 'no section', body: '## Goal\nA thing.\n', findings: [{ code: 'no_project_commands' }] },
  { name: 'no setup item', body: section(TEST), findings: [{ code: 'commands_setup_missing' }] },
  {
    name: 'two setup items',
    body: section(SETUP, '- Setup: none', TEST),
    findings: [{ code: 'commands_setup_repeated' }],
  },
  { name: 'no test', body: section(SETUP), findings: [{ code: 'commands_no_test' }] },
  {
    name: 'no default',
    body: section(SETUP, '- Test tests: `npm test`'),
    findings: [{ code: 'commands_no_default' }],
  },
  {
    name: 'two defaults',
    body: section(SETUP, TEST, '- Test e2e (default): `npm run e2e`'),
    findings: [{ code: 'commands_two_defaults' }],
  },
  {
    name: 'a name repeated in another case',
    body: section(SETUP, TEST, '- Test Tests: `npm run t`'),
    findings: [{ code: 'commands_repeated_name', text: 'Tests' }],
  },
  {
    name: 'a name of 41 characters',
    body: section(SETUP, TEST, `- Test ${'n'.repeat(41)}: \`x\``),
    findings: [{ code: 'commands_long_name', text: 'n'.repeat(41) }],
  },
  {
    name: 'a command of 501 characters',
    body: section(`- Setup: \`${'c'.repeat(501)}\``, TEST),
    findings: [{ code: 'commands_bad_command', text: `Setup: \`${'c'.repeat(501)}\`` }],
  },
  {
    name: 'a blank command',
    body: section('- Setup: `  `', TEST),
    findings: [{ code: 'commands_bad_command', text: 'Setup: `  `' }],
  },
  {
    name: 'an extra item',
    body: section(SETUP, TEST, '- Lint: `npm run lint`'),
    findings: [{ code: 'commands_unknown_item', text: 'Lint: `npm run lint`' }],
  },
  {
    name: 'a line that is not an item',
    body: section(SETUP, TEST, 'Run these.'),
    findings: [{ code: 'commands_unknown_item', text: 'Run these.' }],
  },
  {
    name: 'a command without backticks',
    body: section('- Setup: npm ci', SETUP, TEST),
    findings: [{ code: 'commands_unknown_item', text: 'Setup: npm ci' }],
  },
]

describe('parseProjectCommands', () => {
  it.each(valid)('reads $name', ({ body, commands }) => {
    expect(parseProjectCommands(body)).toEqual({ commands, findings: [] })
  })

  it.each(broken)('finds $name', ({ body, findings }) => {
    expect(parseProjectCommands(body)).toEqual({ commands: null, findings })
  })
})
