import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { main, needLocalEnv } from '../../src/run.js'
import { Died, World, type WorldOptions } from './run-world.js'

const JOURNEYS = 'The browser journeys against the whole product'
const PLAYWRIGHT = 'npx playwright test --retries=1'
const FLAKY = 'npx tsx runner/scripts/flaky-journeys.ts'
const COMPOSE_DB_URL = 'postgres://postgres:postgres@localhost:5435/board'

/** What `check` runs, in order, when every step passes. */
const CHECK = [
  'platform: npx tsc --noEmit',
  'server: npx tsc --noEmit',
  'runner: npx tsc --noEmit',
  'web: npx tsc --noEmit',
  'web: npx oxlint --deny-warnings',
  'npx prettier --check .',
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

describe('check:all', () => {
  interface Row {
    name: string
    statuses: Record<string, number>
    exit: number
    /** The commands run, in order. */
    lines: string[]
    journeys: boolean
  }
  const ROWS: Row[] = [
    {
      name: 'a check that fails with 3 runs no journeys and prints no block',
      statuses: { 'npx prettier --check .': 3 },
      exit: 3,
      lines: CHECK.slice(0, 6),
      journeys: false,
    },
    {
      name: 'a check whose first command fails and whose last would succeed still fails',
      statuses: { 'platform: npx tsc --noEmit': 1 },
      exit: 1,
      lines: CHECK.slice(0, 1),
      journeys: false,
    },
    {
      name: 'a failing suite fails the check before the journeys',
      statuses: { 'npm run --workspace runner test': 1 },
      exit: 1,
      lines: CHECK.slice(0, 9),
      journeys: false,
    },
    {
      name: 'journeys that fail with 2 print the block and exit 2',
      statuses: { [PLAYWRIGHT]: 2 },
      exit: 2,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      journeys: true,
    },
    {
      name: 'journeys that pass print the block and exit 0',
      statuses: {},
      exit: 0,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      journeys: true,
    },
    {
      name: "the flaky block's own status changes nothing",
      statuses: { [FLAKY]: 5 },
      exit: 0,
      lines: [...CHECK, PLAYWRIGHT, FLAKY],
      journeys: true,
    },
  ]

  it.each(ROWS)('$name', async ({ statuses, exit, lines, journeys }) => {
    const { w, code, lines: ran } = await scenario(['check:all'], { statuses })
    expect(code).toBe(exit)
    expect(ran).toEqual(lines)
    expect(w.out.includes(`→ ${JOURNEYS}`)).toBe(journeys)
  })

  it('stops before anything when Chromium cannot start', async () => {
    const { died, lines } = await scenario(['check:all'], { node: 1 })
    expect(died).toMatchObject({
      message: 'Chromium cannot start.',
      hint: 'Install it:  npx playwright install chromium',
    })
    expect(lines).toEqual([])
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
        '→ Platform suite',
        '→ Server suite',
        '→ Runner suite',
        '→ Web suite',
        '✓ Everything is clean',
      ],
    },
    { name: 'test', argv: ['test'], commands: CHECK.slice(6).map((line) => ({ line })) },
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
      argv: ['price:set', 'claude-opus-5-5', '5', '25', '0.5', '6.25'],
      commands: [
        { line: 'docker compose up -d db' },
        { line: 'npm run --silent --workspace server migrate', database: COMPOSE_DB_URL },
        {
          line: 'server: npx tsx scripts/set-price.ts claude-opus-5-5 5 25 0.5 6.25',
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
      notes: ['This spends real tokens — a few cents to a dollar — and opens a pull request.'],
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
    const pg = 'docker compose exec -T db pg_isready -U postgres -d board'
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

describe('the usage list', () => {
  it.each([[[]], [['-h']], [['--help']]])('%j prints it and gives 0', async (argv) => {
    const { w, code } = await scenario(argv)
    expect(code).toBe(0)
    const text = w.out.join('')
    expect(text).toMatch(/^\.\/run <scenario>\n\n/)
    for (const name of [
      'dev',
      'stop',
      'test',
      'test:ui',
      'check',
      'check:all',
      'migrate',
      'smoke',
      'price:set',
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
  const HEX = /^RUNNER_KEY=[0-9a-f]{64}(\r?)$/m
  it.each([
    {
      name: 'a new .env gets a key',
      created: true,
      before: 'PORT=4100\nRUNNER_KEY=\nBOARD_HOME=\n',
      cr: '',
      notes: ['Created .env from .env.example', 'Generated RUNNER_KEY in .env'],
    },
    {
      name: 'an existing .env with no key gets one',
      created: false,
      before: 'RUNNER_KEY=\n',
      cr: '',
      notes: ['Generated RUNNER_KEY in .env'],
    },
    {
      name: 'a CRLF .env keeps its line ends',
      created: false,
      before: 'PORT=4100\r\nRUNNER_KEY=\r\nBOARD_HOME=\r\n',
      cr: '\r',
      notes: ['Generated RUNNER_KEY in .env'],
    },
  ])('$name', ({ created, before, cr, notes }) => {
    const w = new World({ platform: 'win32', envCreated: created })
    writeFileSync(w.envFile, before)
    needLocalEnv(w.machine())
    const after = readFileSync(w.envFile, 'utf8')
    expect(HEX.exec(after)?.[1]).toBe(cr)
    expect(after.replace(/RUNNER_KEY=[0-9a-f]{64}/, 'RUNNER_KEY=')).toBe(before)
    expect(w.notes).toEqual(notes)
  })

  it('keeps a key already there', () => {
    const w = new World({ platform: 'linux' })
    const before = `RUNNER_KEY=${'a'.repeat(64)}\nOTHER_RUNNER_KEY=\n`
    writeFileSync(w.envFile, before)
    needLocalEnv(w.machine())
    expect(readFileSync(w.envFile, 'utf8')).toBe(before)
    expect(w.notes).toEqual([])
  })
})
