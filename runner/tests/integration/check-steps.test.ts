import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')
const RUN = resolve(ROOT, 'run')
const JOURNEYS = 'The browser journeys against the whole product'

type Scenario = 'scenario_test' | 'scenario_check' | 'scenario_check_all'

interface Case {
  name: string
  scenario: Scenario
  /** Environment of the stubs: RC_<step> is an exit code, OUT_<step> a line printed, LINES_<step> a count of L01.. lines. */
  env: Record<string, string>
  /** Lines of the stubbed commands that must be recorded as called. */
  called: string[]
  /** Lines that must be printed, each exactly once and in this order. */
  order: string[]
  exit: number
  printed: string[]
  absent: string[]
}

const NPX_JOURNEYS = 'CALL npx playwright test --retries=1'
const NPX_FLAKY = 'CALL npx tsx runner/scripts/flaky-journeys.ts'

const CASES: Case[] = [
  {
    name: 'a failing server suite does not stop the runner and web suites (AC1)',
    scenario: 'scenario_test',
    env: { RC_suite_server: '4' },
    called: ['CALL npm suite_runner', 'CALL npm suite_web'],
    order: ['→ Server suite', '→ Runner suite', '→ Web suite'],
    exit: 4,
    printed: ['- Server suite: exit 4'],
    absent: [],
  },
  {
    name: 'a failing lint does not stop formatting and the suites (AC2)',
    scenario: 'scenario_check',
    env: { RC_lint: '1' },
    called: [
      'CALL npx prettier',
      'CALL npm suite_server',
      'CALL npm suite_runner',
      'CALL npm suite_web',
    ],
    order: [],
    exit: 1,
    printed: ['- Lint: exit 1'],
    absent: ['Everything is clean'],
  },
  {
    name: 'a failing server type check does not stop the other type checks (AC3)',
    scenario: 'scenario_check',
    env: { RC_tsc_server: '1' },
    called: ['CALL npx tsc runner', 'CALL npx tsc web'],
    order: [],
    exit: 1,
    printed: ['- Types (server): exit 1'],
    absent: ['Everything is clean'],
  },
  {
    name: 'a failing lint still runs the journeys and the flaky script (AC4)',
    scenario: 'scenario_check_all',
    env: { RC_lint: '1', RC_playwright: '2' },
    called: [NPX_JOURNEYS, NPX_FLAKY],
    order: [],
    exit: 1,
    printed: [],
    absent: [],
  },
  {
    name: 'only the journeys failing exits with the journeys code (AC8)',
    scenario: 'scenario_check_all',
    env: { RC_playwright: '2' },
    called: [NPX_JOURNEYS],
    order: [],
    exit: 2,
    printed: [`- ${JOURNEYS}: exit 2`],
    absent: [],
  },
  {
    name: 'a check where everything passes is clean (AC6)',
    scenario: 'scenario_check',
    env: {},
    called: [],
    order: [],
    exit: 0,
    printed: ['Everything is clean'],
    absent: ['Failed steps:'],
  },
  {
    name: 'check:all where everything passes is clean (AC6)',
    scenario: 'scenario_check_all',
    env: {},
    called: [NPX_JOURNEYS, NPX_FLAKY],
    order: [],
    exit: 0,
    printed: ['Everything is clean'],
    absent: ['Failed steps:'],
  },
  {
    name: 'a type check output streams before the next step and each step line shows once (AC9)',
    scenario: 'scenario_check',
    env: { RC_tsc_server: '1', OUT_tsc_server: 'TYPES-OUT' },
    called: [],
    order: [
      'TYPES-OUT',
      '→ Lint',
      '→ Formatting',
      '→ Server suite',
      '→ Runner suite',
      '→ Web suite',
    ],
    exit: 1,
    printed: ['Failed steps:'],
    absent: [],
  },
  {
    name: 'a chromium that cannot start stops before any step (AC7)',
    scenario: 'scenario_check_all',
    env: { CHROMIUM_FAILS: '1' },
    called: [],
    order: [],
    exit: 1,
    printed: [],
    absent: ['→ Types', 'Failed steps:'],
  },
]

/** The runner's own environment may hold BOARD_TESTS_PASSED_AT: these cases never inherit it. */
function cleanEnv(): NodeJS.ProcessEnv {
  const { BOARD_TESTS_PASSED_AT: _passedAt, ...rest } = process.env
  return rest
}

function exec(scenario: Scenario, env: Record<string, string>) {
  const script = `
    source "${RUN}"
    need_node() { :; }
    need_deps() { :; }
    need_plugins() { :; }
    need_hooks() { :; }
    need_docker() { :; }
    need_chromium() { if [ -n "\${CHROMIUM_FAILS:-}" ]; then exit 1; fi; }
    step() { echo "→ $1"; }
    ok() { echo "$1"; }
    rc() { eval "return \\\${RC_$1:-0}"; }
    stub() {
      echo "CALL $2"
      if [ -n "$(eval "echo \\\${OUT_$1:-}")" ]; then eval "echo \\\${OUT_$1}"; fi
      local n; n=$(eval "echo \\\${LINES_$1:-0}")
      local i=1; while [ "$i" -le "$n" ]; do printf 'L%02d\\n' "$i"; i=$((i+1)); done
      rc "$1"
    }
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
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    cwd: ROOT,
    env: { ...cleanEnv(), ...env },
  })
}

describe('the check scenarios', () => {
  it.each(CASES)('$name', ({ scenario, env, called, order, exit, printed, absent }) => {
    const result = exec(scenario, env)
    const out = result.stdout
    expect(result.status).toBe(exit)
    for (const text of called) expect(out).toContain(text)
    for (const text of printed) expect(out).toContain(text)
    for (const text of absent) expect(out).not.toContain(text)
    const at = out.indexOf('Failed steps:')
    const lines = (at === -1 ? out : out.slice(0, at)).split('\n')
    let last = -1
    for (const text of order) {
      const hits = lines.flatMap((l, i) => (l === text ? [i] : []))
      expect(hits, text).toHaveLength(1)
      const hit = hits[0] ?? -1
      expect(hit).toBeGreaterThan(last)
      last = hit
    }
  })

  it('ends a check:all with one Failed steps block holding the last 30 lines of each step (AC5)', () => {
    const result = exec('scenario_check_all', {
      RC_lint: '1',
      LINES_lint: '40',
      RC_playwright: '2',
    })
    const out = result.stdout
    expect(result.status).toBe(1)
    expect(out.split('Failed steps:').length - 1).toBe(1)
    const at = out.indexOf('Failed steps:')
    expect(at).toBeGreaterThan(out.indexOf('Flaky journeys:'))
    const block = out
      .slice(at)
      .split('\n')
      .filter((l) => l !== '')
    const lint = block.indexOf('- Lint: exit 1')
    const journeys = block.indexOf(`- ${JOURNEYS}: exit 2`)
    expect(lint).toBeGreaterThan(0)
    expect(journeys).toBeGreaterThan(lint)
    const lintLines = block.slice(lint + 1, journeys).filter((l) => /^L\d\d$/.test(l))
    expect(lintLines[0]).toBe('L11')
    expect(lintLines).toHaveLength(30)
    expect(lintLines.at(-1)).toBe('L40')
    expect(block.slice(lint, journeys)).not.toContain('L10')
    expect(block.slice(journeys + 1).filter((l) => !l.startsWith('CALL'))).toEqual([])
  })
})
