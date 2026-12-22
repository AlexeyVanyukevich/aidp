import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const UI = join(import.meta.dirname, '../ui')

/** Module-level `let`s a file may keep: [file, name]. */
const ALLOWED_LETS: readonly (readonly [string, string])[] = [
  // A directory made lazily by the first test that needs it.
  ['start-project.spec.ts', 'path'],
]
/** Projects a test may name with no registration of its own: [file, key]. */
const ALLOWED_UNREGISTERED: readonly (readonly [string, string])[] = [
  // Registered through the form, by keyboard, with no Register click.
  ['keyboard.spec.ts', 'OPS'],
]

const REGISTRATION =
  /registerProject\(|approvedTask\(|\.post\(\s*appUrl\(\s*['"`]\/api\/projects['"`]\s*\)|getByRole\(\s*'button',\s*\{\s*name:\s*'Register'/
const KEY_PATH = /(?:\/p\/|\/api\/projects\/)([A-Z][A-Z0-9]*)\b/g

/** The index just past the bracket that closes the one at `open`, skipping strings and comments. */
function closeOf(source: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' }
  const stack: string[] = [pairs[source[open]!]!]
  let i = open + 1
  while (i < source.length && stack.length > 0) {
    const c = source[i]!
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
    } else if (c === '/' && source[i + 1] === '*') {
      i = source.indexOf('*/', i + 2) + 2
      if (i < 2) return source.length
    } else if (c === "'" || c === '"') {
      i++
      while (i < source.length && source[i] !== c) i += source[i] === '\\' ? 2 : 1
      i++
    } else if (c === '`') {
      i++
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\\') i += 2
        else if (source[i] === '$' && source[i + 1] === '{') i = closeOf(source, i + 1)
        else i++
      }
      i++
    } else {
      if (c in pairs) stack.push(pairs[c]!)
      else if (c === stack.at(-1)) stack.pop()
      i++
    }
  }
  return i
}

/** The parts of a spec file's source, by what they are. */
function parts(source: string) {
  const tests: string[] = []
  for (const m of source.matchAll(/^[ \t]*test(?:\.\w+)?\(/gm)) {
    const open = m.index + m[0].length - 1
    tests.push(source.slice(open, closeOf(source, open)))
  }
  // A top-level function or arrow function, by name: from its line to the next top-level line.
  const functions = new Map<string, string>()
  const heads = [
    ...source.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)|const\s+(\w+)\s*=)/gm),
  ]
  const starts = [...source.matchAll(/^\S/gm)].map((m) => m.index)
  for (const h of heads) {
    const next = starts.find(
      (s) =>
        s > h.index + 1 &&
        source.slice(s, s + 2) !== '})' &&
        source[s] !== '}' &&
        source[s] !== ')',
    )
    functions.set((h[1] ?? h[2])!, source.slice(h.index, next ?? source.length))
  }
  return { tests, functions }
}

/** What a spec file does that makes it depend on state it did not set up. */
export function independenceViolations(file: string, source: string): string[] {
  const violations: string[] = []
  for (const m of source.matchAll(/^let\s+(\w+)/gm)) {
    const name = m[1]!
    if (!ALLOWED_LETS.some(([f, n]) => f === file && n === name))
      violations.push(`module-let: ${name}`)
  }
  const imports = [...source.matchAll(/^import\s+([^;]*?)\s+from\s+'([^']+)'/gms)]
  const bindsTest = (clause: string) => {
    if (/^type\s/.test(clause)) return false
    const named = /\{([^}]*)\}/.exec(clause)?.[1] ?? ''
    return named.split(',').some((s) => s.trim() === 'test')
  }
  if (imports.some(([, clause, from]) => from === '@playwright/test' && bindsTest(clause!)))
    violations.push('test-from-playwright')
  if (!imports.some(([, clause, from]) => from === './fixtures' && bindsTest(clause!)))
    violations.push('test-not-from-fixtures')

  const { tests, functions } = parts(source)
  const registers = (body: string, seen: Set<string>): boolean => {
    if (REGISTRATION.test(body)) return true
    return [...functions].some(([name, text]) => {
      if (seen.has(name) || !new RegExp(`\\b${name}\\(`).test(body)) return false
      seen.add(name)
      return registers(text, seen)
    })
  }
  const reported = new Set<string>()
  for (const body of tests) {
    const keys = new Set([...body.matchAll(KEY_PATH)].map((m) => m[1]!))
    if (keys.size === 0 || registers(body, new Set())) continue
    for (const key of keys) {
      if (ALLOWED_UNREGISTERED.some(([f, k]) => f === file && k === key)) continue
      const line = `no-registration: ${key}`
      if (!reported.has(line)) violations.push(line)
      reported.add(line)
    }
  }
  return violations
}

const FIXTURES_IMPORT = "import { expect, test } from './fixtures'\n"

interface Sample {
  name: string
  file: string
  source: string
  violations: string[]
}

const SAMPLES: Sample[] = [
  {
    name: 'a clean file',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async () => {\n  expect(1).toBe(1)\n})\n`,
    violations: [],
  },
  {
    name: 'a module-level let',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}let shared = 1\ntest('x', async () => {})\n`,
    violations: ['module-let: shared'],
  },
  {
    name: 'a let inside a function',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async () => {\n  let local = 1\n  expect(local).toBe(1)\n})\n`,
    violations: [],
  },
  {
    name: 'the allow-listed let',
    file: 'start-project.spec.ts',
    source: `${FIXTURES_IMPORT}let path: string | undefined\ntest('x', async () => {})\n`,
    violations: [],
  },
  {
    name: 'the allow-listed name in another file',
    file: 'other.spec.ts',
    source: `${FIXTURES_IMPORT}let path: string | undefined\ntest('x', async () => {})\n`,
    violations: ['module-let: path'],
  },
  {
    name: 'test imported from Playwright',
    file: 'a.spec.ts',
    source: "import { expect, test } from '@playwright/test'\ntest('x', async () => {})\n",
    violations: ['test-from-playwright', 'test-not-from-fixtures'],
  },
  {
    name: 'types imported from Playwright beside test from the fixtures',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}import type { Page } from '@playwright/test'\ntest('x', async () => {})\n`,
    violations: [],
  },
  {
    name: 'a body naming /p/PAY with no registration',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async ({ page }) => {\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: ['no-registration: PAY'],
  },
  {
    name: 'the same body with registerProject',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async ({ page, request }) => {\n  await registerProject(request, PAY)\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: [],
  },
  {
    name: 'a same-file function that registers',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}async function setUp(request) {\n  return approvedTask(request, PAY, 't')\n}\ntest('x', async ({ page, request }) => {\n  await setUp(request)\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: [],
  },
  {
    name: 'a same-file function that does not register',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}async function setUp(request) {\n  return 1\n}\ntest('x', async ({ page, request }) => {\n  await setUp(request)\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: ['no-registration: PAY'],
  },
  {
    name: 'a POST to /api/projects',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async ({ page, request }) => {\n  await request.post(appUrl('/api/projects'), { data: {} })\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: [],
  },
  {
    name: 'a click on the Register button',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async ({ page }) => {\n  await page.getByRole('button', { name: 'Register' }).click()\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: [],
  },
  {
    name: 'a second test that names a key its file registered in the first',
    file: 'a.spec.ts',
    source: `${FIXTURES_IMPORT}test('one', async ({ request }) => {\n  await registerProject(request, PAY)\n})\ntest('two', async ({ page }) => {\n  await page.goto(appUrl('/p/PAY'))\n})\n`,
    violations: ['no-registration: PAY'],
  },
  {
    name: 'the keyboard journey route in keyboard.spec.ts',
    file: 'keyboard.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async ({ page }) => {\n  await page.route('**/api/projects/OPS/tasks', () => {})\n})\n`,
    violations: [],
  },
  {
    name: 'the same route in another file',
    file: 'other.spec.ts',
    source: `${FIXTURES_IMPORT}test('x', async ({ page }) => {\n  await page.route('**/api/projects/OPS/tasks', () => {})\n})\n`,
    violations: ['no-registration: OPS'],
  },
]

describe('independenceViolations', () => {
  it.each(SAMPLES)('$name', ({ file, source, violations }) => {
    expect(independenceViolations(file, source)).toEqual(violations)
  })
})

describe('the journeys', () => {
  const specs = readdirSync(UI)
    .filter((f) => f.endsWith('.spec.ts'))
    .sort()

  it('are found', () => {
    expect(specs.length).toBeGreaterThan(0)
  })

  it.each(specs)('%s sets up its own state', (file) => {
    expect(independenceViolations(file, readFileSync(join(UI, file), 'utf8'))).toEqual([])
  })
})
