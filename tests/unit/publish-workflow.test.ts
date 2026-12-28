import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8')

const workflow = read('.github/workflows/check.yml')

/** The text of each job, keyed by its name: a job starts at a two-space key under `jobs:`. */
function jobs(text: string): Record<string, string> {
  const body = text.slice(text.indexOf('\njobs:\n') + 6)
  const out: Record<string, string> = {}
  const parts = body.split(/^  ([a-z][\w-]*):\s*$/m)
  for (let i = 1; i < parts.length; i += 2) out[parts[i] as string] = parts[i + 1] as string
  return out
}

const all = jobs(workflow)
const publish = all['publish'] ?? ''
const topLevel = workflow.slice(0, workflow.indexOf('\njobs:\n'))
const at = (text: string, needle: string | RegExp) => {
  const index = typeof needle === 'string' ? text.indexOf(needle) : text.search(needle)
  expect(index, `${String(needle)} is missing`).toBeGreaterThanOrEqual(0)
  return index
}

describe('the check workflow', () => {
  it('AC1: publish needs one job, which runs on ubuntu-latest only', () => {
    expect(publish).not.toBe('')
    const needs = /^ {4}needs:\s*(.+)$/m.exec(publish)?.[1]?.trim() ?? ''
    expect(needs).toMatch(/^\[?[\w-]+\]?$/)
    const name = needs.replace(/[[\]]/g, '')
    const needed = all[name] ?? ''
    expect(needed).not.toBe('')
    expect(needed).toContain('runs-on: ubuntu-latest')
    expect(needed).not.toMatch(/windows|macos/)
    expect(needed).not.toContain('matrix')
  })

  it('AC2: publish runs only on a push to main', () => {
    const condition = /^ {4}if:\s*(.+)$/m.exec(publish)?.[1] ?? ''
    expect(condition).toContain("github.event_name == 'push'")
    expect(condition).toContain("github.ref == 'refs/heads/main'")
  })

  it('AC3: packages: write is in publish only; the default is contents: read', () => {
    expect(workflow.match(/packages: write/g)).toHaveLength(1)
    expect(publish).toContain('packages: write')
    expect(topLevel).toMatch(/^permissions:\n {2}contents: read\n/m)
    expect(topLevel).not.toContain('packages')
  })

  it('AC4: health wait, stop exit check, login, then the first push', () => {
    const health = at(publish, '/api/health')
    const stop = at(publish, 'docker stop')
    const login = at(publish, 'docker/login-action')
    const push = at(publish, 'docker push')
    expect(health).toBeLessThan(stop)
    expect(stop).toBeLessThan(login)
    expect(login).toBeLessThan(push)
    expect(publish).toContain('secrets.GITHUB_TOKEN')
    // the wait is bounded and fails the job
    expect(publish).toMatch(/seq \d+|for .*\b[0-9]+\b/)
    expect(publish).toMatch(/exit 1/)
  })

  it('AC5: the main tag is moved only after reading the head of main and comparing', () => {
    const tag = at(publish, /docker push "\$IMAGE:main"/)
    const read = at(publish, 'git/ref/heads/main')
    const compare = at(publish, '[ "$head" != "$GITHUB_SHA" ]')
    expect(read).toBeLessThan(compare)
    expect(compare).toBeLessThan(tag)
    const between = publish.slice(compare, tag)
    expect(between).toMatch(/exit 0/)
  })

  it('AC6: sha tag, labels, lower-cased path and a queueing concurrency group', () => {
    expect(publish).toContain('-t "$IMAGE:$GITHUB_SHA"')
    expect(publish).toContain('docker push "$IMAGE:$GITHUB_SHA"')
    expect(publish).toContain('org.opencontainers.image.revision')
    expect(publish).toContain('org.opencontainers.image.source')
    expect(publish).toContain('${GITHUB_REPOSITORY,,}')
    expect(publish).toMatch(/^ {4}concurrency:\n {6}group: .+\n {6}cancel-in-progress: false/m)
    expect(topLevel).not.toContain('concurrency')
  })

  it('AC9: the stop step runs docker stop and fails unless the exit code is 0', () => {
    expect(publish).toContain('docker stop')
    expect(publish).toMatch(/docker inspect[^\n]*ExitCode/)
    expect(publish).toMatch(/\[ "\$code" (-ne|!=) 0 \]|\[ "\$code" -ne "0" \]/)
  })

  it('AC12: Windows and macOS still run check:all and Ubuntu keeps Chromium', () => {
    const others = Object.entries(all)
      .filter(([name]) => name !== 'publish')
      .map(([, text]) => text)
    const windows = others.find((text) => text.includes('windows-latest')) ?? ''
    expect(windows).toContain('macos-latest')
    expect(windows).toContain('fail-fast: false')
    expect(windows).toContain('node run check:all')
    const ubuntu = all[/^ {4}needs:\s*([\w-]+)/m.exec(publish)?.[1] ?? ''] ?? ''
    expect(ubuntu).toContain('npx playwright install --with-deps chromium')
    expect(ubuntu).toContain('node run check:all')
  })
})

describe('the documents', () => {
  it.each(['README.md', 'docs/architecture.md', 'CONTRIBUTING.md'])(
    'AC10: %s names the image and its tags',
    (path) => {
      const text = read(path)
      expect(text).toMatch(/ghcr\.io\/<owner>\/<repo>/)
      expect(text).toMatch(/ghcr\.io\/<owner>\/<repo>:main|`:main`/)
      expect(text).toMatch(/:<sha>|`<sha>`/)
    },
  )

  it('AC10: the architecture says SIGTERM and the README keeps "built on the server"', () => {
    expect(read('docs/architecture.md')).toContain('SIGTERM')
    expect(read('README.md')).toContain('built on the server')
  })
})
