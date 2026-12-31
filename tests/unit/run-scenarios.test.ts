import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { main, needLocalEnv } from '../../scripts/run.js'
import { Died, launcher, record, World, type Proc, type WorldOptions } from './run-world.js'

const JOURNEYS = 'The browser journeys against the whole product'
const PLAYWRIGHT = 'npx playwright test --retries=1'
const FLAKY = 'npx tsx runner/scripts/flaky-journeys.ts'
const COMPOSE_DB_URL = 'postgres://postgres:postgres@localhost:5435/board'

/** What `check` runs, in order, when every step passes. */
const CHECK = [
  'npx tsc --noEmit',
  'platform: npx tsc --noEmit',
  'server: npx tsc --noEmit',
  'runner: npx tsc --noEmit',
  'web: npx tsc --noEmit',
  'web: npx oxlint --deny-warnings',
  'npx prettier --check .',
  'npx vitest run',
  'npm run --workspace platform test',
  'npm run --workspace server test',
  'npm run --workspace runner test',
  'npm run --workspace web test',
]

async function scenario(argv: string[], o: Partial<WorldOptions> = {}) {
  const w = new World({ platform: 'linux', ...o })
  let code: number | undefined
  let died: Died | undefined
  try {
    code = await main(argv, w.machine())
  } catch (error) {
    if (!(error instanceof Died)) throw error
    died = error
  }
  return { w, code, died, lines: w.commands.map((c) => c.line) }
}

describe("web's lint script", () => {
  it('is the oxlint command the check runs in web', async () => {
    const { lines } = await scenario(['check'])
    const ran = lines
      .filter((l) => l.startsWith('web: ') && l.includes('oxlint'))
      .map((l) => l.slice('web: '.length).replace(/^npx /, ''))
    const manifest = JSON.parse(readFileSync('web/package.json', 'utf8')) as {
      scripts?: Record<string, string>
    }
    expect(ran).toHaveLength(1)
    expect(manifest.scripts?.lint).toBe(ran[0])
  })
})

describe('check:all', () => {
  it('stops before anything when Chromium cannot start', async () => {
    const { died, lines } = await scenario(['check:all'], { node: 1 })
    expect(died).toMatchObject({
      message: 'Chromium cannot start.',
      hint: 'Install it:  npx playwright install chromium',
    })
    expect(lines).toEqual([])
  })
})

describe('test:ui', () => {
  it('stops before the journeys when Chromium cannot start', async () => {
    const { w, died, lines } = await scenario(['test:ui'], { node: 1 })
    expect(died).toMatchObject({
      message: 'Chromium cannot start.',
      hint: 'Install it:  npx playwright install chromium',
    })
    expect(lines).toEqual([])
    expect(w.out).not.toContain(`→ ${JOURNEYS}`)
  })

  it('checks Chromium after Node, dependencies and Docker, before plugins and hooks', async () => {
    const w = new World({ platform: 'linux' })
    const calls: string[] = []
    const record = (name: string) => () => void calls.push(name)
    w.core.needNode = record('node')
    w.core.needDeps = record('dependencies')
    w.core.needDocker = record('docker')
    w.core.needPlugins = record('plugins')
    w.core.needHooks = record('hooks')
    const runNode = () => {
      calls.push('chromium')
      return 1
    }
    await expect(main(['test:ui'], w.machine({ runNode }))).rejects.toBeInstanceOf(Died)
    expect(calls).toEqual(['node', 'dependencies', 'docker', 'chromium'])
  })

  it('runs the journeys once when Chromium starts and gives their status', async () => {
    const { w, code, lines } = await scenario(['test:ui'], {
      node: 0,
      statuses: { 'npx playwright test': 3 },
    })
    expect(lines).toEqual(['npx playwright test'])
    expect(w.out).toContain(`→ ${JOURNEYS}`)
    expect(code).toBe(3)
  })
})

/** Every line printed, in order, whatever wrote it. */
const printed = (w: World): string[] =>
  w.out.flatMap((text) => text.split('\n')).filter((line) => line !== '')
const count = (lines: string[], line: string) => lines.filter((l) => l === line).length

// d8260fe: every step runs whatever the earlier ones returned, and a failed run ends with one
// Failed steps block and the first failed step's code.
describe('the check steps keep going', () => {
  interface Row {
    name: string
    argv: string[]
    statuses: Record<string, number>
    exit: number
    /** The commands run, in order. */
    lines: string[]
    printed: string[]
    absent: string[]
  }
  const ROWS: Row[] = [
    {
      name: 'a failing server suite does not stop the runner and web suites',
      argv: ['test'],
      statuses: { 'npm run --workspace server test': 4 },
      exit: 4,
      lines: CHECK.slice(7),
      printed: ['- Server suite: exit 4'],
      absent: [],
    },
    {
      name: 'a failing lint does not stop formatting and the suites',
      argv: ['check'],
      statuses: { 'web: npx oxlint --deny-warnings': 1 },
      exit: 1,
      lines: CHECK,
      printed: ['- Lint: exit 1'],
      absent: ['✓ Everything is clean'],
    },
    {
      name: 'a failing server type check does not stop the other type checks',
      argv: ['check'],
      statuses: { 'server: npx tsc --noEmit': 1 },
      exit: 1,
      lines: CHECK,
      printed: ['- Types (server): exit 1'],
      absent: ['✓ Everything is clean'],
    },
    {
      name: 'a failing lint still runs the journeys and the flaky script',
      argv: ['check:all'],
      statuses: { 'web: npx oxlint --deny-warnings': 1, [PLAYWRIGHT]: 2 },
      exit: 1,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      printed: ['- Lint: exit 1', `- ${JOURNEYS}: exit 2`],
      absent: [],
    },
    {
      name: "only the journeys failing exits with the journeys' code",
      argv: ['check:all'],
      statuses: { [PLAYWRIGHT]: 2 },
      exit: 2,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      printed: [`- ${JOURNEYS}: exit 2`, '✓ Everything is clean'],
      absent: [],
    },
    {
      name: 'a check where everything passes is clean',
      argv: ['check'],
      statuses: {},
      exit: 0,
      lines: CHECK,
      printed: ['✓ Everything is clean'],
      absent: ['Failed steps:'],
    },
    {
      name: 'check:all where everything passes is clean',
      argv: ['check:all'],
      statuses: {},
      exit: 0,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      printed: ['✓ Everything is clean'],
      absent: ['Failed steps:'],
    },
    {
      name: "the flaky block's own status changes nothing",
      argv: ['check:all'],
      statuses: { [FLAKY]: 5 },
      exit: 0,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      printed: [],
      absent: ['Failed steps:'],
    },
  ]

  it.each(ROWS)('$name', async ({ argv, statuses, exit, lines, printed: shown, absent }) => {
    const { w, code, lines: ran } = await scenario(argv, { statuses })
    expect(code).toBe(exit)
    expect(ran).toEqual(lines)
    const out = printed(w)
    for (const line of shown) expect(out, line).toContain(line)
    for (const line of absent) expect(out, line).not.toContain(line)
  })

  it("streams a step's output before the next step, and prints each step's line once", async () => {
    const { w } = await scenario(['check'], {
      statuses: { 'server: npx tsc --noEmit': 1 },
      output: { 'server: npx tsc --noEmit': ['TYPES-OUT'] },
    })
    const out = printed(w)
    const before = out.slice(0, out.indexOf('Failed steps:'))
    let last = -1
    for (const line of [
      'TYPES-OUT',
      '→ Lint',
      '→ Formatting',
      '→ Root suite',
      '→ Platform suite',
      '→ Server suite',
      '→ Runner suite',
      '→ Web suite',
    ]) {
      expect(count(before, line), line).toBe(1)
      expect(before.indexOf(line), line).toBeGreaterThan(last)
      last = before.indexOf(line)
    }
  })

  it('ends with one Failed steps block, the last 30 lines of each failed step, in run order', async () => {
    const forty = Array.from({ length: 40 }, (_, i) => `L${String(i + 1).padStart(2, '0')}`)
    const { w, code } = await scenario(['check:all'], {
      statuses: { 'web: npx oxlint --deny-warnings': 1, [PLAYWRIGHT]: 2 },
      output: { 'web: npx oxlint --deny-warnings': forty },
    })
    expect(code).toBe(1)
    const out = printed(w)
    expect(count(out, 'Failed steps:')).toBe(1)
    const block = out.slice(out.indexOf('Failed steps:'))
    const lint = block.indexOf('- Lint: exit 1')
    const journeys = block.indexOf(`- ${JOURNEYS}: exit 2`)
    expect(lint).toBe(1)
    expect(journeys).toBeGreaterThan(lint)
    expect(block.slice(lint + 1, journeys)).toEqual(forty.slice(10))
    // The block is the last thing printed, after the flaky script ran.
    expect(block.slice(journeys + 1)).toEqual([])
    expect(w.commands.at(-1)?.line).toBe(FLAKY)
  })
})

// 0e6e974: with BOARD_TESTS_PASSED_AT set, only the steps the paths changed since then reach.
describe('the check steps limited to what changed since a passing commit', () => {
  const SHA = 'a'.repeat(40)
  type Step =
    | 'Types (root)'
    | 'Types (platform)'
    | 'Types (server)'
    | 'Types (runner)'
    | 'Types (web)'
    | 'Lint'
    | 'Formatting'
    | 'Root suite'
    | 'Platform suite'
    | 'Server suite'
    | 'Runner suite'
    | 'Web suite'
    | typeof JOURNEYS
  /** Each step, in run order, with its command. */
  const STEPS: [Step, string][] = [
    ['Types (root)', 'npx tsc --noEmit'],
    ['Types (platform)', 'platform: npx tsc --noEmit'],
    ['Types (server)', 'server: npx tsc --noEmit'],
    ['Types (runner)', 'runner: npx tsc --noEmit'],
    ['Types (web)', 'web: npx tsc --noEmit'],
    ['Lint', 'web: npx oxlint --deny-warnings'],
    ['Formatting', 'npx prettier --check .'],
    ['Root suite', 'npx vitest run'],
    ['Platform suite', 'npm run --workspace platform test'],
    ['Server suite', 'npm run --workspace server test'],
    ['Runner suite', 'npm run --workspace runner test'],
    ['Web suite', 'npm run --workspace web test'],
    [JOURNEYS, PLAYWRIGHT],
  ]
  const ALL = STEPS.map(([step]) => step)
  /** The line a step prints, or its group's header. */
  const header = (step: Step) => (step.startsWith('Types') ? '→ Types' : `→ ${step}`)
  const since = (paths: string[], extra: Partial<WorldOptions> = {}) => ({
    env: { BOARD_TESTS_PASSED_AT: SHA },
    asks: {
      [`git diff --name-only --no-renames ${SHA} HEAD`]: { status: 0, stdout: paths.join('\n') },
    },
    ...extra,
  })

  interface Row {
    name: string
    changed: string[]
    runs: Step[]
    /** Set when everything runs because of this line. */
    everything?: string
  }
  const ROWS: Row[] = [
    { name: 'only docs/architecture.md', changed: ['docs/architecture.md'], runs: ['Formatting'] },
    { name: 'only README.md', changed: ['README.md'], runs: ['Formatting'] },
    {
      name: 'only a .md under .claude',
      changed: ['.claude/skills/gate-review/SKILL.md'],
      runs: ALL,
      everything:
        'Checking everything: .claude/skills/gate-review/SKILL.md is outside the path map',
    },
    {
      name: 'only a runner test',
      changed: ['runner/tests/unit/x.test.ts'],
      runs: ['Types (runner)', 'Runner suite', 'Formatting'],
    },
    {
      name: 'only runner code',
      changed: ['runner/src/delivery.ts'],
      runs: ['Types (runner)', 'Runner suite', 'Formatting', JOURNEYS],
    },
    {
      name: 'only server code',
      changed: ['server/src/app.ts'],
      runs: [
        'Types (server)',
        'Server suite',
        'Types (runner)',
        'Runner suite',
        'Formatting',
        JOURNEYS,
      ],
    },
    {
      name: 'only platform code, which ./run, server and runner import',
      changed: ['platform/src/index.ts'],
      runs: [
        'Types (root)',
        'Root suite',
        'Types (platform)',
        'Platform suite',
        'Types (server)',
        'Server suite',
        'Types (runner)',
        'Runner suite',
        'Formatting',
        JOURNEYS,
      ],
    },
    {
      name: 'only a platform test',
      changed: ['platform/tests/unit/x.test.ts'],
      runs: [
        'Types (root)',
        'Root suite',
        'Types (platform)',
        'Platform suite',
        'Types (server)',
        'Server suite',
        'Types (runner)',
        'Runner suite',
        'Formatting',
      ],
    },
    {
      name: 'only a web test',
      changed: ['web/tests/x.test.ts'],
      runs: ['Types (web)', 'Lint', 'Web suite', 'Formatting'],
    },
    { name: 'only a journey', changed: ['tests/ui/a.spec.ts'], runs: [JOURNEYS, 'Formatting'] },
    {
      name: "only ./run's logic, which starts the board the journeys use",
      changed: ['scripts/run.ts'],
      runs: ['Types (root)', 'Root suite', 'Formatting', JOURNEYS],
    },
    {
      name: "only a unit test of ./run's logic",
      changed: ['tests/unit/run-board.test.ts'],
      runs: ['Types (root)', 'Root suite', 'Formatting'],
    },
    {
      name: "only an integration test of ./run's logic",
      changed: ['tests/integration/run-part.test.ts'],
      runs: ['Types (root)', 'Root suite', 'Formatting'],
    },
    {
      name: 'a doc and the lockfile',
      changed: ['docs/a.md', 'package-lock.json'],
      runs: ALL,
      everything: 'Checking everything: package-lock.json is outside the path map',
    },
    { name: 'no changed path', changed: [], runs: [] },
  ]

  it.each(ROWS)('check:all with $name', async ({ changed, runs, everything }) => {
    const { w, code, lines: ran } = await scenario(['check:all'], since(changed))
    expect(code).toBe(0)
    expect(ran.filter((line) => line !== FLAKY)).toEqual(
      STEPS.filter(([step]) => runs.includes(step)).map(([, line]) => line),
    )
    expect(ran.includes(FLAKY)).toBe(runs.includes(JOURNEYS))
    const out = printed(w)
    expect(out.filter((line) => line.startsWith('Checking'))).toEqual([
      everything ?? `Checking only what changed since ${SHA}`,
    ])
    for (const step of ALL) {
      const unchanged = `${step}: unchanged since ${SHA}, passed there`
      if (runs.includes(step)) {
        expect(count(out, unchanged), step).toBe(0)
        expect(count(out, header(step)), header(step)).toBe(1)
      } else {
        expect(count(out, unchanged), step).toBe(1)
        const shared = ALL.some((o) => o !== step && runs.includes(o) && header(o) === header(step))
        if (!shared) expect(count(out, header(step)), header(step)).toBe(0)
      }
    }
    expect(out.includes('→ Types')).toBe(runs.some((s) => s.startsWith('Types')))
    expect(out.includes('→ Tests')).toBe(runs.some((s) => s.endsWith('suite')))
  })

  it('names a commit the repository lacks and runs every step', async () => {
    const { w, lines: ran } = await scenario(
      ['check:all'],
      since(['docs/a.md'], {
        asks: { [`git cat-file -e ${SHA}^{commit}`]: { status: 128, stdout: '' } },
      }),
    )
    expect(count(printed(w), `Checking everything: commit ${SHA} is not in this repository`)).toBe(
      1,
    )
    expect(ran).toEqual([...CHECK, PLAYWRIGHT, FLAKY])
  })

  it.each([{ value: undefined }, { value: '' }])(
    'runs every step and prints no new line when the variable is $value',
    async ({ value }) => {
      const env = value === undefined ? {} : { BOARD_TESTS_PASSED_AT: value }
      const { w, lines: ran } = await scenario(['check:all'], { env })
      expect(ran).toEqual([...CHECK, PLAYWRIGHT, FLAKY])
      const out = printed(w).join('\n')
      expect(out).not.toContain('unchanged since')
      expect(out).not.toContain('Checking')
      expect(w.asked.some((line) => line.startsWith('git '))).toBe(false)
    },
  )

  it('limits test on its own to the suites', async () => {
    const { w, lines: ran } = await scenario(['test'], since(['docs/architecture.md']))
    expect(ran).toEqual([])
    const out = printed(w)
    for (const s of ['Root suite', 'Platform suite', 'Server suite', 'Runner suite', 'Web suite']) {
      expect(count(out, `${s}: unchanged since ${SHA}, passed there`)).toBe(1)
      expect(count(out, `→ ${s}`)).toBe(0)
    }
    expect(out.join('\n')).not.toMatch(/Types|Lint|Formatting/)
  })

  it('fails with the formatting code only, the other steps unchanged', async () => {
    const failed = await scenario(
      ['check:all'],
      since(['docs/architecture.md'], { statuses: { 'npx prettier --check .': 1 } }),
    )
    expect(failed.code).toBe(1)
    const out = printed(failed.w)
    expect(out.filter((line) => /^- .+: exit \d+$/.test(line))).toEqual(['- Formatting: exit 1'])
    expect(count(out, `Runner suite: unchanged since ${SHA}, passed there`)).toBe(1)
    expect(out).not.toContain('✓ Everything is clean')
    const clean = await scenario(['check:all'], since(['docs/architecture.md']))
    expect(count(printed(clean.w), '✓ Everything is clean')).toBe(1)
  })

  it('reads renames as a delete and an add', async () => {
    const { w } = await scenario(['check:all'], since(['docs/a.md', 'server/src/a.ts']))
    expect(w.asked).toContain(`git diff --name-only --no-renames ${SHA} HEAD`)
    expect(w.commands.map((c) => c.line)).toContain('server: npx tsc --noEmit')
  })
})

describe('the scenarios run what they run today', () => {
  interface Row {
    name: string
    argv: string[]
    world?: Partial<WorldOptions>
    commands: { line: string; database?: string }[]
    out?: string[]
    notes?: string[]
  }
  const ROWS: Row[] = [
    {
      name: 'check',
      argv: ['check'],
      commands: CHECK.map((line) => ({ line })),
      out: [
        '→ Types',
        '→ Lint',
        '→ Formatting',
        '→ Tests',
        '→ Root suite',
        '→ Platform suite',
        '→ Server suite',
        '→ Runner suite',
        '→ Web suite',
        '✓ Everything is clean',
      ],
    },
    { name: 'test', argv: ['test'], commands: CHECK.slice(7).map((line) => ({ line })) },
    {
      name: 'test:ui',
      argv: ['test:ui'],
      commands: [{ line: 'npx playwright test' }],
      out: [`→ ${JOURNEYS}`],
    },
    {
      name: 'migrate',
      argv: ['migrate'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
      ],
      out: [
        '→ Starting PostgreSQL on port 5435',
        '✓ PostgreSQL ready',
        '→ Applying migrations',
        '✓ Migrations applied',
      ],
    },
    {
      name: "migrate keeps the environment's DATABASE_URL",
      argv: ['migrate'],
      world: { env: { DATABASE_URL: 'postgres://elsewhere/board' } },
      commands: [
        { line: 'docker compose up -d db' },
        {
          line: 'npm run --silent --workspace server migrate',
          database: 'postgres://elsewhere/board',
        },
      ],
    },
    {
      name: 'price:set',
      argv: ['price:set', 'claude-opus-5-5', '5', '25', '0.5', '10', '6.25'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
        {
          line: 'server: npx tsx scripts/set-price.ts claude-opus-5-5 5 25 0.5 10 6.25',
          database: COMPOSE_DB_URL,
        },
      ],
    },
    {
      name: 'settings:set',
      argv: ['settings:set', 'context-ceiling-tokens', '90000'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
        {
          line: 'server: npx tsx scripts/settings-set.ts context-ceiling-tokens 90000',
          database: COMPOSE_DB_URL,
        },
      ],
    },
    {
      name: 'user:add',
      argv: ['user:add', 'ann@example.com'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
        {
          line: 'server: npx tsx scripts/user-add.ts ann@example.com',
          database: COMPOSE_DB_URL,
        },
      ],
    },
    {
      name: 'user:reset',
      argv: ['user:reset', 'ann@example.com'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
        {
          line: 'server: npx tsx scripts/user-reset.ts ann@example.com',
          database: COMPOSE_DB_URL,
        },
      ],
    },
    {
      name: 'project:hand-over',
      argv: ['project:hand-over', 'ann@example.com', 'AIDP', 'CHR'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
        {
          line: 'server: npx tsx scripts/project-hand-over.ts ann@example.com AIDP CHR',
          database: COMPOSE_DB_URL,
        },
      ],
    },
    {
      name: 'smoke',
      argv: ['smoke', '--draft'],
      world: {
        env: { SMOKE_REPO_PATH: '/tmp/smoke', SMOKE_GITHUB_REPO: 'owner/smoke' },
        programs: ['claude', 'gh'],
        health: 200,
      },
      commands: [{ line: 'npx tsx runner/scripts/smoke.ts --draft' }],
      notes: [
        'Generated SECRETS_KEY in .env',
        'This spends real tokens — a few cents to a dollar — and opens a pull request.',
      ],
    },
    {
      name: 'stop, with nothing running',
      argv: ['stop'],
      commands: [],
      notes: ['Nothing was running in the background'],
    },
  ]

  it.each(ROWS)('$name', async ({ argv, world, commands, out, notes }) => {
    const { w, code, died } = await scenario(argv, world)
    expect(died).toBeUndefined()
    expect(code).toBe(0)
    expect(w.commands).toEqual(commands)
    if (out !== undefined) expect(w.out).toEqual(out)
    if (notes !== undefined) expect(w.notes).toEqual(notes)
  })

  it('waits for PostgreSQL, a second at a time, up to a minute', async () => {
    const pg = 'docker compose exec -T db pg_isready -h 127.0.0.1 -U postgres -d board'
    const { w, died } = await scenario(['migrate'], { statuses: { [pg]: 2 } })
    expect(died).toMatchObject({
      message: 'PostgreSQL did not become ready within a minute.',
      hint: 'Check:  docker compose logs db',
    })
    expect(w.asked.length).toBeGreaterThanOrEqual(60)
    expect(w.elapsed).toBeLessThanOrEqual(62_000)
  })

  it('a failing step ends the scenario with its status', async () => {
    const { code, lines } = await scenario(['migrate'], {
      statuses: { 'docker compose up -d db': 14 },
    })
    expect(code).toBe(14)
    expect(lines).toEqual(['docker compose up -d db'])
  })

  it.each([
    {
      name: 'no throwaway repository',
      world: {},
      message: 'SMOKE_REPO_PATH and SMOKE_GITHUB_REPO are not set.',
    },
    {
      name: 'no claude',
      world: { env: { SMOKE_REPO_PATH: '/r', SMOKE_GITHUB_REPO: 'o/r' }, programs: ['gh'] },
      message: 'claude is not on PATH.',
    },
    {
      name: 'no gh',
      world: { env: { SMOKE_REPO_PATH: '/r', SMOKE_GITHUB_REPO: 'o/r' }, programs: ['claude'] },
      message: 'gh is not on PATH.',
    },
  ])('smoke stops with $name', async ({ world, message }) => {
    const { died, lines } = await scenario(['smoke'], world)
    expect(died?.message).toBe(message)
    expect(lines).toEqual([])
  })

  it('smoke stops when the board does not answer', async () => {
    const w = new World({
      platform: 'linux',
      env: { SMOKE_REPO_PATH: '/r', SMOKE_GITHUB_REPO: 'o/r' },
      programs: ['claude', 'gh'],
    })
    await expect(main(['smoke'], w.machine({ get: async () => 503 }))).rejects.toMatchObject({
      message: 'The board is not answering.',
      hint: 'Start it first:  ./run dev --bg',
    })
  })

  it('dev refuses beside a running board and starts nothing', async () => {
    const { w, died } = await scenario(['dev', '--bg'], { answering: [5174] })
    expect(died?.message).toBe('Not starting a second board.')
    expect(w.commands).toEqual([])
  })
})

describe('the checks need Docker only without a test database server', () => {
  const VALUES: { name: string; value: string | undefined; docker: boolean }[] = [
    { name: 'unset', value: undefined, docker: true },
    { name: 'empty', value: '', docker: true },
    { name: 'blank', value: '  ', docker: true },
    { name: 'a server', value: 'postgres://postgres:root@localhost:5432/postgres', docker: false },
  ]
  const rows = ['check', 'test', 'test:ui', 'check:all'].flatMap((name) =>
    VALUES.map((v) => ({ scenario: name, ...v })),
  )
  it.each(rows)('$scenario with TEST_DATABASE_URL $name: Docker checked $docker', async (row) => {
    const env = row.value === undefined ? {} : { TEST_DATABASE_URL: row.value }
    const { w, died } = await scenario([row.scenario], { env })
    expect(died).toBeUndefined()
    if (row.docker) expect(w.dockerChecks).toBeGreaterThan(0)
    else expect(w.dockerChecks).toBe(0)
  })

  it('migrate still checks for Docker with a test database server: it uses compose', async () => {
    const { w } = await scenario(['migrate'], {
      env: { TEST_DATABASE_URL: 'postgres://postgres:root@localhost:5432/postgres' },
    })
    expect(w.dockerChecks).toBeGreaterThan(0)
  })
})

describe('stop on a hosted board’s runner (AC17)', () => {
  it('asks it to stop in that board’s own home', async () => {
    const startedAt = new Date(2026, 11, 8, 15, 0, 0)
    const w = new World({
      platform: 'linux',
      procs: [{ pid: 101, command: launcher('runner'), startedAt }],
      groups: [101],
      env: { BOARD_HOME: '', BOARD_URL: 'https://board.example.com' },
    })
    mkdirSync(w.runDir, { recursive: true })
    writeFileSync(join(w.runDir, 'runner.pid'), record(101, startedAt))
    await main(['stop'], w.machine())
    expect(existsSync(join(w.dir, '.aidp/boards/board.example.com/runner.stop'))).toBe(true)
    expect(existsSync(join(w.dir, '.aidp/runner.stop'))).toBe(false)
  })
})

describe('./run runner (AC19)', () => {
  const KEY = 'k'.repeat(64)

  /** A world whose spawned part lives, leads a group and says it is claiming. */
  async function runner(argv: string[], env: NodeJS.ProcessEnv, procs: Proc[] = []) {
    const w = new World({
      platform: 'linux',
      env,
      procs,
      groups: procs.map((p) => p.pid),
      tick: (world) => {
        if (!argv.includes('--bg')) world.signals.emit('SIGINT')
      },
    })
    const before = `RUNNER_KEY=${env.RUNNER_KEY ?? ''}\n`
    writeFileSync(w.envFile, before)
    if (procs.length > 0) {
      mkdirSync(w.runDir, { recursive: true })
      writeFileSync(join(w.runDir, 'runner.pid'), record(101, w.start))
    }
    const spawned: string[] = []
    const machine = w.machine({
      spawnPart: (part, logFile) => {
        spawned.push(part)
        w.procs.set(201, { pid: 201, command: launcher(part), startedAt: w.now() })
        w.groups.add(201)
        appendFileSync(logFile, 'board-cli: runner x claiming from https://board.example.com\n')
        return 201
      },
    })
    let code: number | undefined
    let died: Died | undefined
    try {
      code = await main(argv, machine)
    } catch (error) {
      if (!(error instanceof Died)) throw error
      died = error
    }
    return { w, before, code, died, spawned }
  }

  it.each([
    { argv: ['runner', '--bg'], code: 0, alive: true },
    { argv: ['runner'], code: 130, alive: false },
  ])('$argv starts the runner part alone', async ({ argv, code, alive }) => {
    const ran = await runner(argv, { RUNNER_KEY: KEY })
    expect(ran.died).toBeUndefined()
    expect(ran.spawned).toEqual(['runner'])
    expect(ran.code).toBe(code)
    expect(ran.w.commands).toEqual([])
    expect(ran.w.dockerChecks).toBe(0)
    expect(ran.w.procs.has(201)).toBe(alive)
  })

  it('refuses a blank key, naming it, and writes none', async () => {
    const { w, before, died, spawned } = await runner(['runner'], { RUNNER_KEY: '' })
    expect(died?.message).toContain('RUNNER_KEY')
    expect(spawned).toEqual([])
    expect(readFileSync(w.envFile, 'utf8')).toBe(before)
  })

  it('refuses beside a runner already running', async () => {
    const startedAt = new Date(2026, 11, 8, 15, 0, 0)
    const { died, spawned } = await runner(['runner'], { RUNNER_KEY: KEY }, [
      { pid: 101, command: launcher('runner'), startedAt },
    ])
    expect(died).toMatchObject({ message: 'A runner is already running here.' })
    expect(spawned).toEqual([])
  })
})

describe('the usage list', () => {
  it.each([[[]], [['-h']], [['--help']]])('%j prints it and gives 0', async (argv) => {
    const { w, code } = await scenario(argv)
    expect(code).toBe(0)
    const text = w.out.join('')
    expect(text).toMatch(/^\.\/run <scenario>\n\n/)
    for (const name of [
      'dev',
      'runner',
      'stop',
      'test',
      'test:ui',
      'check',
      'check:all',
      'migrate',
      'smoke',
      'price:set',
      'settings:set',
      'user:add',
      'user:reset',
      'project:hand-over',
    ])
      expect(text).toContain(`  ${name} `)
  })

  it('an unknown scenario stops with 1 and the hint', async () => {
    const { died } = await scenario(['nope'])
    expect(died).toMatchObject({
      message: 'Unknown scenario: nope',
      hint: 'Run ./run with no arguments to see the list.',
    })
  })
})

describe('needLocalEnv', () => {
  const RUNNER = /^RUNNER_KEY=[0-9a-f]{64}(\r?)$/m
  const SECRETS = /^SECRETS_KEY=([A-Za-z0-9+/]{43}=)(\r?)$/m
  const STORED = `RUNNER_KEY=${'a'.repeat(64)}\nSECRETS_KEY=${'b'.repeat(43)}=\n`
  it.each([
    {
      name: 'a new file gets both keys',
      created: true,
      before: 'PORT=4100\nRUNNER_KEY=\nSECRETS_KEY=\nBOARD_HOME=\n',
      cr: '',
      notes: [
        'Created .env from .env.example',
        'Generated RUNNER_KEY in .env',
        'Generated SECRETS_KEY in .env',
      ],
    },
    {
      name: 'an existing file with blank keys gets both',
      created: false,
      before: 'RUNNER_KEY=\nSECRETS_KEY=\n',
      cr: '',
      notes: ['Generated RUNNER_KEY in .env', 'Generated SECRETS_KEY in .env'],
    },
    {
      name: 'a file with no SECRETS_KEY line gets one',
      created: false,
      before: `RUNNER_KEY=${'a'.repeat(64)}\nPORT=4100\n`,
      cr: '',
      notes: ['Generated SECRETS_KEY in .env'],
    },
    {
      name: 'a CRLF file keeps its line ends',
      created: false,
      before: 'PORT=4100\r\nRUNNER_KEY=\r\nSECRETS_KEY=\r\nBOARD_HOME=\r\n',
      cr: '\r',
      notes: ['Generated RUNNER_KEY in .env', 'Generated SECRETS_KEY in .env'],
    },
    {
      name: 'a CRLF file with no SECRETS_KEY line gets one in CRLF',
      created: false,
      before: `RUNNER_KEY=${'a'.repeat(64)}\r\nPORT=4100\r\n`,
      cr: '\r',
      notes: ['Generated SECRETS_KEY in .env'],
    },
  ])('AC19: $name', ({ created, before, cr, notes }) => {
    const w = new World({ platform: 'win32', envCreated: created })
    writeFileSync(w.envFile, before)
    needLocalEnv(w.machine())
    const after = readFileSync(w.envFile, 'utf8')
    const secrets = SECRETS.exec(after)
    expect(secrets?.[2]).toBe(cr)
    // The value is base64 of 32 bytes, the form the server accepts.
    expect(Buffer.from(secrets![1]!, 'base64')).toHaveLength(32)
    if (/^RUNNER_KEY=\r?$/m.test(before)) expect(RUNNER.exec(after)?.[1]).toBe(cr)
    expect(after.split('\n').filter((l) => l.replace('\r', '') === '')).toHaveLength(1)
    expect(w.notes).toEqual(notes)
  })

  it('AC19: keeps keys already there, and writes no note', () => {
    const w = new World({ platform: 'linux' })
    writeFileSync(w.envFile, STORED + 'OTHER_RUNNER_KEY=\n')
    needLocalEnv(w.machine())
    expect(readFileSync(w.envFile, 'utf8')).toBe(STORED + 'OTHER_RUNNER_KEY=\n')
    expect(w.notes).toEqual([])
  })
})

describe('a moved variable still set (AC20)', () => {
  const MOVED: { name: string; place: string }[] = [
    { name: 'TEST_TIMEOUT_MS', place: "the project's Settings page" },
    { name: 'RESUME_AT_RESET', place: "the board's Settings page" },
    { name: 'CONTEXT_CEILING_TOKENS', place: "the board's Settings page" },
    { name: 'BOARD_PROJECT_KEY', place: "the board's Settings page" },
    { name: 'CLAUDE_ALLOW_UNTESTED', place: 'Runners page' },
  ]
  const KEY = 'k'.repeat(64)
  const SCENARIOS = [
    {
      name: 'dev',
      run: (env: NodeJS.ProcessEnv) => scenario(['dev', '--bg'], { env, answering: [5174] }),
    },
    {
      name: 'runner',
      run: (env: NodeJS.ProcessEnv) => scenario(['runner'], { env: { RUNNER_KEY: KEY, ...env } }),
    },
  ]
  const ignored = (notes: string[]) => notes.filter((note) => note.includes('ignored'))

  it.each(SCENARIOS.flatMap((s) => MOVED.map((m) => ({ ...m, scenario: s }))))(
    '$scenario.name with $name set writes one line naming it and its new place',
    async ({ name, place, scenario: s }) => {
      const { w } = await s.run({ [name]: 'x' })
      const lines = ignored(w.notes)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(name)
      expect(lines[0]).toContain(place)
    },
  )

  const QUIET: { name: string; env: NodeJS.ProcessEnv }[] = [
    {
      name: 'every moved variable blank',
      env: Object.fromEntries(MOVED.map((m) => [m.name, '  '])),
    },
    { name: 'SECRETS_KEY set', env: { SECRETS_KEY: 'x' } },
    { name: 'SWEEP_MS set', env: { SWEEP_MS: '1000' } },
  ]
  it.each(SCENARIOS.flatMap((s) => QUIET.map((q) => ({ ...q, scenario: s }))))(
    '$scenario.name writes no such line with $name',
    async ({ env, scenario: s }) => {
      const { w } = await s.run(env)
      expect(ignored(w.notes)).toEqual([])
    },
  )
})

// `./run` installs the project's plugins unless a run's runner tells it not to.
describe('CHARTER_SKIP_PLUGINS', () => {
  const VALUES: { name: string; env: NodeJS.ProcessEnv; installs: number }[] = [
    { name: 'exactly 1', env: { CHARTER_SKIP_PLUGINS: '1' }, installs: 0 },
    { name: 'unset', env: {}, installs: 1 },
    { name: '0', env: { CHARTER_SKIP_PLUGINS: '0' }, installs: 1 },
    { name: 'empty', env: { CHARTER_SKIP_PLUGINS: '' }, installs: 1 },
    { name: 'true', env: { CHARTER_SKIP_PLUGINS: 'true' }, installs: 1 },
  ]
  const ROWS = ['test', 'test:ui', 'check:all'].flatMap((command) =>
    VALUES.map((value) => ({ command, ...value })),
  )

  it.each(ROWS)('$command, $name: needPlugins calls: $installs', async (row) => {
    const w = new World({ platform: 'linux', env: row.env })
    const calls: string[] = []
    const record = (name: string) => () => void calls.push(name)
    w.core.needNode = record('node')
    w.core.needDeps = record('dependencies')
    w.core.needPlugins = record('plugins')
    w.core.needHooks = record('hooks')
    await main([row.command], w.machine())
    const made = (name: string) => calls.filter((call) => call === name).length
    expect(made('plugins')).toBe(row.installs)
    for (const name of ['node', 'dependencies', 'hooks']) expect(made(name)).toBe(1)
  })
})
