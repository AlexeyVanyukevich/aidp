import { describe, expect, it } from 'vitest'
import type { MockupWork } from '../../src/contract.js'
import { AGENTS, PHASES, mockupTools } from '../../src/phases/agents.js'
import { mockupPrompt } from '../../src/phases/mockup.js'

const READING = ['Read', 'Grep', 'Glob'].concat(
  ['list_projects', 'list_tasks', 'read_task', 'log_step', 'lookup_package', 'lookup_runtime'].map(
    (name) => `mcp__board__${name}`,
  ),
)
const board = (...names: string[]) => names.map((name) => `mcp__board__${name}`)

const links = [
  {
    key: 'ZLC',
    name: 'Zellige',
    note: 'the kit',
    repo_path: '/owner/zlc',
    github_repo: 'owner/zlc',
    base_branch: 'main',
  },
]

const kits = (note: string | null): MockupWork => ({
  run: { id: 'r', number: 2, request: 'kits', note, worktree_path: null },
  project: { key: 'PAY', name: 'Payments', repo_path: '/p', base_branch: 'main' },
  links,
  draw: null,
})

const draw = (round: number, base: string | null): MockupWork => ({
  run: { id: 'r', number: 3, request: 'draw', note: null, worktree_path: null },
  project: { key: 'PAY', name: 'Payments', repo_path: '/p', base_branch: 'main' },
  links,
  draw: {
    mockup_number: 4,
    title: 'Pay screen',
    brief: 'A <pay> screen',
    kit: { kind: 'kit', name: 'zellige', registry: 'npm', source: 'linked', version: '1.2.0' },
    round,
    note: round > 1 ? 'bigger button' : null,
    base_variant_id: base,
  },
})

describe('the mockup phase (AC18)', () => {
  it('runs on Sonnet at high effort', () => {
    expect(PHASES.mockup.model).toBe('sonnet')
    expect(PHASES.mockup.effort).toBe('high')
    expect(AGENTS.mockup!.model).toBe('sonnet')
  })

  it.each([
    { request: 'kits' as const, own: ['save_kit_suggestions'] },
    { request: 'draw' as const, own: ['get_mockup', 'save_mockup'] },
  ])('gives a $request run exactly its tools', ({ request, own }) => {
    expect([...mockupTools(request)].sort()).toEqual([...READING, ...board(...own)].sort())
  })
})

describe('the first message of a mockup run (AC18)', () => {
  it('of a kits run names the project, the run, the request and the note', () => {
    const text = mockupPrompt(kits('look <here>'), { linked: [], hasCode: true })
    expect(text).toContain('<project key="PAY">Payments</project>')
    expect(text).toContain('<mockup_run key="PAY-kits" request="kits">Payments</mockup_run>')
    expect(text).toContain('<owner_note>look &lt;here&gt;</owner_note>')
    expect(text).toContain('ZLC')
    expect(text).not.toContain('<task')
  })

  it('of a draw run names the mockup, its title, the brief, the kit and the round', () => {
    const text = mockupPrompt(draw(2, 'v1'), { linked: [], hasCode: true })
    expect(text).toContain('<mockup_run key="PAY-M4" request="draw">Pay screen</mockup_run>')
    expect(text).toContain('<brief>A &lt;pay&gt; screen</brief>')
    expect(text).toContain('Kit: zellige 1.2.0.')
    expect(text).toContain('Round 2')
    expect(text).toContain('<owner_note>bigger button</owner_note>')
    expect(text).toContain('starts from one variant')
  })

  it('of a round with no base says so', () => {
    expect(mockupPrompt(draw(1, null), { linked: [], hasCode: true })).toContain('no base variant')
  })

  it('of a run on a checkout with no code says the checkout holds none', () => {
    expect(mockupPrompt(draw(1, null), { linked: [], hasCode: false })).toContain(
      'The checkout holds no code',
    )
    expect(mockupPrompt(draw(1, null), { linked: [], hasCode: true })).not.toContain('no code')
  })
})
