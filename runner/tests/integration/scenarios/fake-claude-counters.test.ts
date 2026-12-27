// The fake claude counts a title script's calls per task, and the default script's per agent.
// It is spawned directly with prompts the test writes: only `edit` steps, so no board is needed.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeClaude } from '../../fake/programs.js'

type Call = {
  /** The tag the handoff carries, or none for a resumed prompt without one. */
  task: 'id:PAY-1' | 'key:PAY-1' | 'id:PAY-2' | 'none'
  resume?: boolean
}
type Row = {
  name: string
  /** Whether the script is under byTitle "Same", or is the default one. */
  byTitle: boolean
  /** How many calls the script has: call n writes `call-n`. */
  calls: number
  sequence: Call[]
  /** The file each call played, in order. */
  played: string[]
}

const ROWS: Row[] = [
  {
    name: 'AC1: two tasks of one title each play call 0',
    byTitle: true,
    calls: 2,
    sequence: [{ task: 'id:PAY-1' }, { task: 'id:PAY-2' }],
    played: ['call-0', 'call-0'],
  },
  {
    name: 'AC2: one task called twice plays call 0 then call 1',
    byTitle: true,
    calls: 2,
    sequence: [{ task: 'id:PAY-1' }, { task: 'id:PAY-1' }],
    played: ['call-0', 'call-1'],
  },
  {
    name: 'AC3: id and key name the same task',
    byTitle: true,
    calls: 2,
    sequence: [{ task: 'id:PAY-1' }, { task: 'key:PAY-1' }],
    played: ['call-0', 'call-1'],
  },
  {
    name: 'AC4: a resume with no task tag plays the same task next call',
    byTitle: true,
    calls: 2,
    sequence: [{ task: 'id:PAY-1' }, { task: 'none', resume: true }],
    played: ['call-0', 'call-1'],
  },
  {
    name: 'AC5: the default script counts per agent across tasks',
    byTitle: false,
    calls: 2,
    sequence: [{ task: 'id:PAY-1' }, { task: 'id:PAY-2' }],
    played: ['call-0', 'call-1'],
  },
  {
    name: 'AC6: past the end of a script the last call repeats',
    byTitle: true,
    calls: 1,
    sequence: [{ task: 'id:PAY-1' }, { task: 'id:PAY-1' }],
    played: ['call-0', 'call-0'],
  },
]

function tag(task: Call['task']): string {
  if (task === 'none') return 'Carry on.'
  const [attribute, key] = task.split(':')
  const open =
    attribute === 'id' ? `<task id="${key}" phase="spec" attempt="1">` : `<task key="${key}">`
  return `${open}Same thing</task>`
}

describe('fake claude call counters', () => {
  it.each(ROWS)('$name', (row) => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-counters-'))
    try {
      const steps = Array.from({ length: row.calls }, (_, n) => [
        { edit: `call-${n}`, content: String(n) },
      ])
      const script = row.byTitle
        ? { byTitle: { Same: { 'spec-writer': steps } } }
        : { 'spec-writer': steps }
      const scriptPath = join(dir, 'script.json')
      writeFileSync(scriptPath, JSON.stringify(script))
      const agents = join(dir, 'agents.json')
      writeFileSync(agents, '{}')
      const settings = join(dir, 'settings.json')
      writeFileSync(settings, JSON.stringify({ hooks: {} }))

      row.sequence.forEach((call, index) => {
        const cwd = join(dir, `work-${index}`)
        mkdirSync(cwd)
        const message = {
          type: 'user',
          message: { role: 'user', content: tag(call.task) },
        }
        const result = spawnSync(
          fakeClaude(),
          [
            '--agent',
            'spec-writer',
            '--agents',
            agents,
            '--settings',
            settings,
            ...(call.resume === true
              ? ['--resume', 'session-1']
              : ['--session-id', `session-${index + 1}`]),
          ],
          {
            cwd,
            input: `${JSON.stringify(message)}\n`,
            encoding: 'utf8',
            env: { ...process.env, FAKE_CLAUDE_SCRIPT: scriptPath },
          },
        )
        expect(result.status, result.stderr).toBe(0)
        const played = Array.from({ length: row.calls }, (_, n) => `call-${n}`).filter((file) =>
          existsSync(join(cwd, file)),
        )
        expect(played).toEqual([row.played[index]])
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

type OwnRow = {
  name: string
  agent: string
  /** The first message of each call, in order. */
  messages: string[]
  played: string[]
}

const RUN = (key: string, text = 'Pay screen') =>
  `<mockup_run key="${key}" request="draw">${text}</mockup_run>`
const HELP = (key: string, text = 'Pay screen') => `<mockup_help key="${key}">${text}</mockup_help>`

const OWN_ROWS: OwnRow[] = [
  {
    name: 'AC41: two draw runs of one key play call 0 then call 1',
    agent: 'mockup',
    messages: [RUN('PAY-M1'), RUN('PAY-M1')],
    played: ['call-0', 'call-1'],
  },
  {
    name: 'AC41: draw runs of two keys each play call 0',
    agent: 'mockup',
    messages: [RUN('PAY-M1'), RUN('PAY-M2')],
    played: ['call-0', 'call-0'],
  },
  {
    name: 'AC41: a mockup help takes the script its title names',
    agent: 'helper',
    messages: [HELP('PAY-M1')],
    played: ['call-0'],
  },
  {
    name: 'AC41: a kits help takes the script its title names',
    agent: 'helper',
    messages: [HELP('PAY-kits')],
    played: ['call-0'],
  },
]

describe('fake claude scripts of a mockup run and a mockup help (AC41)', () => {
  it.each(OWN_ROWS)('$name', (row) => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-own-'))
    try {
      const steps = [[{ edit: 'call-0', content: '0' }], [{ edit: 'call-1', content: '1' }]]
      const scriptPath = join(dir, 'script.json')
      writeFileSync(
        scriptPath,
        JSON.stringify({
          byTitle: { 'Pay screen': { [row.agent]: steps } },
          [row.agent]: [[{ edit: 'default', content: 'x' }]],
        }),
      )
      const agents = join(dir, 'agents.json')
      writeFileSync(agents, '{}')
      const settings = join(dir, 'settings.json')
      writeFileSync(settings, JSON.stringify({ hooks: {} }))
      row.messages.forEach((content, index) => {
        const cwd = join(dir, `work-${index}`)
        mkdirSync(cwd)
        const result = spawnSync(
          fakeClaude(),
          [
            '--agent',
            row.agent,
            '--agents',
            agents,
            '--settings',
            settings,
            '--session-id',
            `session-${index + 1}`,
          ],
          {
            cwd,
            input: `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`,
            encoding: 'utf8',
            env: { ...process.env, FAKE_CLAUDE_SCRIPT: scriptPath },
          },
        )
        expect(result.status, result.stderr).toBe(0)
        const played = ['default', 'call-0', 'call-1'].filter((file) => existsSync(join(cwd, file)))
        expect(played).toEqual([row.played[index]])
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
