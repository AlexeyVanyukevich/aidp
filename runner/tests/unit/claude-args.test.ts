import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENTS, PHASES } from '../../src/phases/agents.js'
import { addDirsOf, buildClaudeArgs } from '../../src/phases/claude-args.js'

const BASE = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  role: 'builder',
  model: 'sonnet',
  effort: 'medium',
  permissionMode: 'acceptEdits',
  tools: ['Read', 'Edit'],
  agentsPath: '/run/agents.json',
  settingsPath: '/run/settings.json',
  mcpPath: '/run/mcp.json',
  budgetUsd: null,
}

describe('buildClaudeArgs', () => {
  // AIDP-265 R1: the prompt goes to stdin and the agents to a file, so the line stays short.
  it('builds the spec’s one-phase call, flag for flag', () => {
    expect(buildClaudeArgs(BASE)).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--session-id',
      '11111111-1111-4111-8111-111111111111',
      '--agents',
      '/run/agents.json',
      '--agent',
      'builder',
      '--model',
      'sonnet',
      '--effort',
      'medium',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Read,Edit',
      '--settings',
      '/run/settings.json',
      '--mcp-config',
      '/run/mcp.json',
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--disable-slash-commands',
      '--include-partial-messages',
      '--output-format',
      'stream-json',
      '--verbose',
    ])
  })

  // AIDP-230: the mirrored skills are not reviewed for a board agent.
  const phaseCalls: [string, Partial<Parameters<typeof buildClaudeArgs>[0]>][] = [
    ['a start', {}],
    ['a resume', { resume: true }],
    ...(Object.keys(PHASES) as (keyof typeof PHASES)[]).map(
      (name): [string, Partial<Parameters<typeof buildClaudeArgs>[0]>] => [
        `the ${name} phase`,
        {
          role: PHASES[name].agent,
          model: PHASES[name].model,
          effort: PHASES[name].effort,
          permissionMode: PHASES[name].permissionMode,
          tools: PHASES[name].tools,
        },
      ],
    ),
  ]
  it.each(phaseCalls)('passes --disable-slash-commands once for %s', (_name, change) => {
    const args = buildClaudeArgs({ ...BASE, ...change })
    expect(args.filter((arg) => arg === '--disable-slash-commands')).toHaveLength(1)
  })

  it('caps the phase’s spend when the task has a budget', () => {
    const args = buildClaudeArgs({ ...BASE, budgetUsd: 3 })
    expect(
      args.slice(args.indexOf('--max-budget-usd'), args.indexOf('--max-budget-usd') + 2),
    ).toEqual(['--max-budget-usd', '3'])
  })

  // Slice 2 spec §3, fact 4: a resume repeats the call's flags, and the role survives it.
  it('resumes a session, every other flag repeated', () => {
    const start = buildClaudeArgs(BASE)
    const resume = buildClaudeArgs({ ...BASE, resume: true })
    expect(resume.slice(0, 5)).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--resume',
      '11111111-1111-4111-8111-111111111111',
    ])
    expect(resume).not.toContain('--session-id')
    expect(resume.slice(5)).toEqual(start.slice(5))
  })
})

// AC2: Windows caps a whole command line at 32,767 characters. Quoting at most doubles an
// argument and adds its quotes and a space, so Σ(2·len + 3) bounds the line from above. The
// prompt is no argument at all (it goes to stdin), so its length cannot matter.
describe('the command line on Windows', () => {
  const CLAUDE = 'C:\\Users\\someone-with-a-long-name\\AppData\\Local\\Programs\\claude\\claude.exe'
  const RUN =
    'C:\\Users\\someone-with-a-long-name\\.aidp\\runs\\00000000-0000-4000-8000-000000000001'
  const bound = (args: string[]) =>
    [CLAUDE, ...args].reduce((sum, arg) => sum + 2 * arg.length + 3, 0)
  it.each(Object.keys(PHASES) as (keyof typeof PHASES)[])(
    'AC2: %s stays under 32,767 characters, whatever the agents',
    (name) => {
      const phase = PHASES[name]
      const args = buildClaudeArgs({
        sessionId: '00000000-0000-4000-8000-000000000003',
        resume: true,
        role: phase.agent,
        model: phase.model,
        effort: phase.effort,
        permissionMode: phase.permissionMode,
        tools: phase.tools,
        agentsPath: `${RUN}\\agents.json`,
        settingsPath: `${RUN}\\settings.json`,
        mcpPath: `${RUN}\\mcp.json`,
        budgetUsd: 12.5,
        addDirs: [`${RUN}-linked\\ZLC`, `${RUN}-linked\\ZLR`],
      })
      expect(args.join(' ')).not.toContain(JSON.stringify(AGENTS).slice(0, 200))
      expect(bound(args)).toBeLessThan(32_767)
    },
  )
})

describe('the linked checkouts', () => {
  const dirsIn = (args: string[]) =>
    args.flatMap((arg, i) => (arg === '--add-dir' ? [args[i + 1]] : []))

  it.each([
    ['a first process', {}],
    ['a resumed process', { resume: true }],
  ])('gives %s one --add-dir for each checkout', (_name, change) => {
    const args = buildClaudeArgs({
      ...BASE,
      ...change,
      addDirs: ['/w/run-linked/ZLC', '/w/run-linked/KIT'],
    })
    expect(dirsIn(args)).toEqual(['/w/run-linked/ZLC', '/w/run-linked/KIT'])
  })

  it.each([
    ['none given', {}],
    ['an empty list', { addDirs: [] }],
  ])('gives no --add-dir with %s', (_name, change) => {
    expect(buildClaudeArgs({ ...BASE, ...change })).not.toContain('--add-dir')
  })

  it('reads the checkouts from linked.json, and none when the run has no file', () => {
    const runDir = mkdtempSync(join(tmpdir(), 'run-'))
    expect(addDirsOf(runDir)).toEqual([])
    writeFileSync(
      join(runDir, 'linked.json'),
      JSON.stringify([
        { key: 'A', path: '/p/A' },
        { key: 'B', path: '/p/B' },
      ]),
    )
    expect(addDirsOf(runDir)).toEqual(['/p/A', '/p/B'])
  })
})

describe('buildClaudeArgs for a helper', () => {
  it('names the helper, Opus, high effort and exactly the helper’s tools', () => {
    const args = buildClaudeArgs({
      ...BASE,
      role: PHASES.help.agent,
      model: PHASES.help.model,
      effort: PHASES.help.effort,
      permissionMode: PHASES.help.permissionMode,
      tools: PHASES.help.tools,
      budgetUsd: 3,
    })
    const after = (flag: string) => args[args.indexOf(flag) + 1]
    expect(after('--agent')).toBe('helper')
    expect(after('--model')).toBe('opus')
    expect(after('--effort')).toBe('high')
    expect(after('--allowedTools')).toBe(PHASES.help.tools.join(','))
    expect(after('--max-budget-usd')).toBe('3')
    expect(args).toContain('--session-id')
    expect(args).not.toContain('--resume')
  })
})
