import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const RUN = resolve(import.meta.dirname, '../../../run')
const JOURNEYS = 'The browser journeys against the whole product'
const NPX_JOURNEYS = 'CALL npx playwright test --retries=1'
const NPX_FLAKY = 'CALL npx tsx runner/scripts/flaky-journeys.ts'

type Step =
  | 'Types (server)'
  | 'Types (runner)'
  | 'Types (web)'
  | 'Lint'
  | 'Formatting'
  | 'Server suite'
  | 'Runner suite'
  | 'Web suite'
  | typeof JOURNEYS

const ALL: Step[] = [
  'Types (server)',
  'Types (runner)',
  'Types (web)',
  'Lint',
  'Formatting',
  'Server suite',
  'Runner suite',
  'Web suite',
  JOURNEYS,
]

/** What a step prints as its own line, or its group's header, when it runs. */
const LINE: Record<Step, string> = {
  'Types (server)': '→ Types',
  'Types (runner)': '→ Types',
  'Types (web)': '→ Types',
  Lint: '→ Lint',
  Formatting: '→ Formatting',
  'Server suite': '→ Server suite',
  'Runner suite': '→ Runner suite',
  'Web suite': '→ Web suite',
  [JOURNEYS]: `→ ${JOURNEYS}`,
}

const CALL: Record<Step, string> = {
  'Types (server)': 'CALL npx tsc server',
  'Types (runner)': 'CALL npx tsc runner',
  'Types (web)': 'CALL npx tsc web',
  Lint: 'CALL npx oxlint',
  Formatting: 'CALL npx prettier',
  'Server suite': 'CALL npm suite_server',
  'Runner suite': 'CALL npm suite_runner',
  'Web suite': 'CALL npm suite_web',
  [JOURNEYS]: NPX_JOURNEYS,
}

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
    everything: 'Checking everything: .claude/skills/gate-review/SKILL.md is outside the path map',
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
    name: 'only a web test',
    changed: ['web/tests/x.test.ts'],
    runs: ['Types (web)', 'Lint', 'Web suite', 'Formatting'],
  },
  {
    name: 'only a journey',
    changed: ['tests/ui/a.spec.ts'],
    runs: [JOURNEYS, 'Formatting'],
  },
  {
    name: 'a doc and the lockfile',
    changed: ['docs/a.md', 'package-lock.json'],
    runs: ALL,
    everything: 'Checking everything: package-lock.json is outside the path map',
  },
  { name: 'no changed path', changed: [], runs: [] },
]

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'since-'))
  dirs.push(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 't@example.com')
  git(dir, 'config', 'user.name', 't')
  git(dir, 'config', 'commit.gpgsign', 'false')
  return dir
}

function put(dir: string, path: string, text = 'x'): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), text)
}

function commit(dir: string): string {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'c')
  return git(dir, 'rev-parse', 'HEAD')
}

/** A repository whose second commit changes the paths: returns it and the first commit. */
function changedRepo(changed: string[]): { dir: string; base: string } {
  const dir = repo()
  for (const d of ['server', 'runner', 'web']) put(dir, `${d}/.keep`, 'a')
  put(dir, 'keep.txt', 'a')
  const base = commit(dir)
  for (const p of changed) put(dir, p, 'changed')
  commit(dir)
  return { dir, base }
}

function exec(
  scenario: string,
  cwd: string,
  env: Record<string, string | undefined>,
): { status: number | null; out: string } {
  const script = `
    source "${RUN}"
    need_node() { :; }
    need_deps() { :; }
    need_plugins() { :; }
    need_hooks() { :; }
    need_docker() { :; }
    need_chromium() { :; }
    step() { echo "→ $1"; }
    ok() { echo "$1"; }
    rc() { eval "return \\\${RC_$1:-0}"; }
    stub() { echo "CALL $2"; rc "$1"; }
    npx() {
      case "$1" in
        tsc) stub "tsc_$(basename "$PWD")" "npx tsc $(basename "$PWD")" ;;
        oxlint) stub lint "npx oxlint" ;;
        prettier) stub prettier "npx prettier" ;;
        playwright) stub playwright "npx $*" ;;
        tsx) echo "CALL npx $*"; echo "Flaky journeys:" ;;
      esac
    }
    npm() { stub "suite_$3" "npm suite_$3"; }
    ${scenario} 2>&1
  `
  const { BOARD_TESTS_PASSED_AT: _inherited, ...rest } = process.env
  const merged: Record<string, string | undefined> = { ...rest, ...env }
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k]
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    cwd,
    env: merged as NodeJS.ProcessEnv,
  })
  return { status: r.status, out: r.stdout }
}

const lines = (out: string): string[] => out.split('\n')
const count = (out: string, line: string): number => lines(out).filter((l) => l === line).length
const calls = (out: string): string[] => lines(out).filter((l) => l.startsWith('CALL '))

describe('the check scenarios limited to what changed since a commit', () => {
  it.each(ROWS)('check:all with $name', ({ changed, runs, everything }) => {
    const { dir, base } = changedRepo(changed)
    const { status, out } = exec('scenario_check_all', dir, { BOARD_TESTS_PASSED_AT: base })
    expect(status).toBe(0)
    const expectedCalls = ALL.filter((s) => runs.includes(s)).map((s) => CALL[s])
    const wantFlaky = runs.includes(JOURNEYS)
    expect(calls(out).filter((c) => c !== NPX_FLAKY)).toEqual(
      ALL.filter((s) => runs.includes(s)).map((s) => CALL[s]),
    )
    expect(expectedCalls.length).toBe(runs.length)
    expect(calls(out).includes(NPX_FLAKY)).toBe(wantFlaky)
    expect(lines(out).filter((l) => l.startsWith('Checking'))).toEqual([
      everything ?? `Checking only what changed since ${base}`,
    ])
    for (const step of ALL) {
      const unchanged = `${step}: unchanged since ${base}, passed there`
      if (runs.includes(step)) {
        expect(count(out, unchanged), step).toBe(0)
        expect(count(out, LINE[step]), LINE[step]).toBe(1)
      } else {
        expect(count(out, unchanged), step).toBe(1)
        const sharesHeader = ALL.some(
          (o) => o !== step && runs.includes(o) && LINE[o] === LINE[step],
        )
        if (!sharesHeader) expect(count(out, LINE[step]), LINE[step]).toBe(0)
      }
    }
    const groups = ['→ Types', '→ Tests']
    const wantTypes = runs.some((s) => s.startsWith('Types'))
    const wantTests = runs.some((s) => s.endsWith('suite'))
    expect(count(out, groups[0] ?? '') > 0).toBe(wantTypes)
    expect(count(out, groups[1] ?? '') > 0).toBe(wantTests)
  })

  it('names a commit the repository lacks and runs every step (AC8)', () => {
    const { dir } = changedRepo(['docs/a.md'])
    const sha = '0'.repeat(40)
    const { out } = exec('scenario_check_all', dir, { BOARD_TESTS_PASSED_AT: sha })
    expect(count(out, `Checking everything: commit ${sha} is not in this repository`)).toBe(1)
    expect(calls(out)).toHaveLength(ALL.length + 1)
  })

  it.each([{ value: undefined }, { value: '' }])(
    'runs every step and prints no new line when the variable is $value (AC8)',
    ({ value }) => {
      const { dir } = changedRepo(['docs/a.md'])
      const { out } = exec('scenario_check_all', dir, { BOARD_TESTS_PASSED_AT: value })
      expect(calls(out)).toHaveLength(ALL.length + 1)
      expect(out).not.toContain('unchanged since')
      expect(out).not.toContain('Checking')
    },
  )

  it('limits scenario_test on its own to the suites (AC8)', () => {
    const { dir, base } = changedRepo(['docs/architecture.md'])
    const { out } = exec('scenario_test', dir, { BOARD_TESTS_PASSED_AT: base })
    expect(calls(out)).toEqual([])
    for (const s of ['Server suite', 'Runner suite', 'Web suite']) {
      expect(count(out, `${s}: unchanged since ${base}, passed there`)).toBe(1)
      expect(count(out, `→ ${s}`)).toBe(0)
    }
    expect(out).not.toMatch(/Types|Lint|Formatting/)
  })

  it('fails with the formatting code only, the other steps unchanged (AC9)', () => {
    const { dir, base } = changedRepo(['docs/architecture.md'])
    const failed = exec('scenario_check_all', dir, {
      BOARD_TESTS_PASSED_AT: base,
      RC_prettier: '1',
    })
    expect(failed.status).toBe(1)
    expect(failed.out).toContain('- Formatting: exit 1')
    expect(failed.out.split('- ').filter((l) => /^[\w ()]+: exit/.test(l))).toHaveLength(1)
    expect(count(failed.out, `Runner suite: unchanged since ${base}, passed there`)).toBe(1)
    expect(count(failed.out, '→ Runner suite')).toBe(0)
    expect(failed.out).not.toContain('Everything is clean')
    const clean = exec('scenario_check_all', dir, { BOARD_TESTS_PASSED_AT: base })
    expect(count(clean.out, 'Everything is clean')).toBe(1)
  })

  it('treats a rename as a delete and an add (AC11)', () => {
    const dir = repo()
    for (const d of ['server', 'runner', 'web']) put(dir, `${d}/.keep`, 'a')
    put(dir, 'docs/a.md', 'a')
    const base = commit(dir)
    mkdirSync(join(dir, 'server/src'), { recursive: true })
    renameSync(join(dir, 'docs/a.md'), join(dir, 'server/src/a.ts'))
    commit(dir)
    const { out } = exec('scenario_check_all', dir, { BOARD_TESTS_PASSED_AT: base })
    expect(calls(out)).toContain(CALL['Types (server)'])
    expect(calls(out)).toContain(CALL['Server suite'])
  })
})
