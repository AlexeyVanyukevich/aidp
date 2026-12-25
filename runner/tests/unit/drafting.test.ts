import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Checkpoint, RunWork, Work } from '../../src/contract.js'
import { draftSpec } from '../../src/drafting.js'
import { StartFailure } from '../../src/phases/process.js'
import { INTERRUPTED } from '../../src/run-steps.js'
import { RUN, checkpoint, harness, type Script } from './run-harness.js'

const SPEC_RUN: RunWork = { ...RUN, kind: 'spec', spec: null }
const START: Extract<Work, { kind: 'start' }> = { kind: 'start', run: SPEC_RUN }
const specResume = (message: string | null): Work => ({
  kind: 'resume',
  run: SPEC_RUN,
  checkpoint: checkpoint('spec', 1, 'spec-phase') as Checkpoint,
  message,
  allowed_files: [],
})
const runDirOf = (home: string) => join(home, 'runs', RUN.id)
const draft = (work: Work, h: ReturnType<typeof harness>) =>
  draftSpec(work as Extract<Work, { kind: 'start' | 'resume' }>, h.deps)
const resumed = (h: ReturnType<typeof harness>) => h.calls.find((c) => c.startsWith('resume'))

describe('a spec run resumed with its worktree gone', () => {
  it('AC27: blocks as step_failed, clears the directory and reports the failure', async () => {
    const h = harness({ worktreeGone: true, recreateFails: true })
    expect(await draft(specResume(INTERRUPTED), h)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({ blocks: true, cause: 'step_failed' })
    const worktree = join(h.home, 'worktrees', RUN.id)
    expect(existsSync(worktree)).toBe(false)
    expect(
      h.log().filter((l) => l.caller === 'recreate' && l.path === worktree).length,
    ).toBeGreaterThan(0)
    expect(h.log().find((l) => l.action === 'recreate')).toMatchObject({
      caller: 'draft_resume',
      result: 'failed',
    })
    expect(h.of('tool_call').find((e) => e.tool === 'recreate_worktree')).toMatchObject({
      status: 'error',
      payload: { result: 'failed' },
    })
  })

  it('makes a detached worktree again and goes on into the spec phase', async () => {
    const h = harness({ worktreeGone: true })
    expect(await draft(specResume(INTERRUPTED), h)).toBe('drafted')
    expect(h.of('tool_call').find((e) => e.tool === 'recreate_worktree')).toMatchObject({
      status: 'ok',
      payload: { caller: 'draft_resume', result: 'recreated' },
    })
    expect(h.order).toContain('phase')
  })
})

describe('a spec run resumed at the spec stage', () => {
  it('AC2: fast-forwards the worktree before the spec-writer resumes, after a stop', async () => {
    const h = harness({ moveTo: { head: 'new1', commits: 1, paths: ['src/retry.ts'] } })
    expect(await draft(specResume(INTERRUPTED), h)).toBe('drafted')
    expect(h.order).toEqual(['fetch', 'undo', 'ff', 'phase'])
  })

  it('AC3: blocks as step_failed at spec when the fetch fails, and runs no process', async () => {
    const h = harness({ fails: 'fetch' })
    expect(await draft(specResume('an answer'), h)).toBe('released')
    expect(h.order).not.toContain('phase')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'spec',
      command: 'git fetch origin main',
    })
  })

  it('AC5, AC12: a new run records its HEAD in spec-base.txt, never plan-base.txt, and names it', async () => {
    const h = harness({})
    expect(await draft(START, h)).toBe('drafted')
    const dir = runDirOf(h.home)
    expect(readFileSync(join(dir, 'spec-base.txt'), 'utf8')).toBe('abc123')
    expect(existsSync(join(dir, 'plan-base.txt'))).toBe(false)
    expect(h.handoffs['spec-1']).toContain('<base branch="main" commit="abc123"/>')
  })

  it('AC11: keeps the answer across a blocked refresh and delivers it, not the nudge', async () => {
    const script: Script = { fails: 'fetch' }
    const h = harness(script)
    expect(await draft(specResume('1. yes'), h)).toBe('released')
    const pending = join(runDirOf(h.home), 'pending-answer.json')
    expect(JSON.parse(readFileSync(pending, 'utf8'))).toEqual({ kind: 'words', text: '1. yes' })

    delete script.fails
    expect(await draft(specResume(INTERRUPTED), h)).toBe('drafted')
    expect(resumed(h)).toBe('resume spec-1: 1. yes')
    expect(h.of('tool_call').filter((e) => e.tool === 'saved_answer')).toHaveLength(1)
    expect(existsSync(pending)).toBe(false)
  })

  it('AC12, AC14: a process that fails to start blocks at spec and keeps the answer', async () => {
    const failure = new StartFailure('/missing/claude', 'spawn /missing/claude ENOENT')
    const h = harness({ phaseThrows: failure })
    expect(await draft(specResume('1. yes'), h)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: {
        blocks: true,
        cause: 'step_failed',
        stage: 'spec',
        command: '/missing/claude',
        output: 'spawn /missing/claude ENOENT',
      },
    })
    expect(h.runEnd()).toBeUndefined()
    expect(JSON.parse(readFileSync(join(runDirOf(h.home), 'pending-answer.json'), 'utf8'))).toEqual(
      { kind: 'words', text: '1. yes' },
    )
  })

  interface NoteRow {
    name: string
    base: string | null
    moveTo?: Script['moveTo']
    note: RegExp[] | null
    written: string
  }
  const NOTE_ROWS: NoteRow[] = [
    {
      name: 'AC6: the base moved',
      base: 'old0',
      moveTo: { head: 'new1', commits: 1, paths: ['src/retry.ts'] },
      note: [
        /old0/,
        /new1, 1 commit later/,
        /src\/retry\.ts/,
        /save the spec again with save_spec if it changes\.\n\n1\. yes$/,
      ],
      written: 'new1',
    },
    { name: 'AC7: the base did not move', base: 'abc123', note: null, written: 'abc123' },
    {
      name: 'AC8: no spec-base.txt yet',
      base: null,
      moveTo: { head: 'new1', commits: 2, paths: ['a.ts'] },
      note: [/abc123/, /new1, 2 commits later/],
      written: 'new1',
    },
  ]
  it.each(NOTE_ROWS)('$name', async ({ base, moveTo, note, written }) => {
    const h = harness({ ...(moveTo === undefined ? {} : { moveTo }) })
    const dir = runDirOf(h.home)
    if (base !== null) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'spec-base.txt'), base)
    }
    expect(await draft(specResume('1. yes'), h)).toBe('drafted')
    const message = resumed(h) ?? ''
    if (note === null) {
      expect(message).toBe('resume spec-1: 1. yes')
    } else {
      expect(message.startsWith('resume spec-1: The base branch moved')).toBe(true)
      for (const part of note) expect(message).toMatch(part)
    }
    expect(readFileSync(join(dir, 'spec-base.txt'), 'utf8')).toBe(written)
  })
})

describe('a spec run whose origin has no base branch', () => {
  it('AC4: blocks as step_failed at prepare with the board’s sentence', async () => {
    const h = harness({ baseMissing: true })
    expect(await draft({ kind: 'start', run: SPEC_RUN }, h)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'prepare',
      command: expect.stringMatching(/^git -C .+ fetch origin main$/),
      output: expect.stringMatching(
        / has no branch main: .*push a first commit to main on origin, then try again\.$/,
      ),
    })
  })
})

describe('a spec run queued from Failed (AIDP-55)', () => {
  const FAILED = { run: 3, reason: 'verify failed on attempt 3: AC4 <b>' }
  const withFailed: RunWork = { ...SPEC_RUN, failed_run: FAILED }
  const element = '<failed_run run="3">\nverify failed on attempt 3: AC4 &lt;b&gt;\n</failed_run>'

  it('AC8: a new run’s handoff carries one <failed_run> element', async () => {
    const h = harness({})
    await draft({ kind: 'start', run: withFailed }, h)
    expect(h.handoffs['spec-1']).toContain(element)
    expect(h.handoffs['spec-1']?.match(/<failed_run/g)).toHaveLength(1)
  })

  it('AC8: a resume whose session is gone restarts with the element too', async () => {
    const h = harness({ acts: { 'spec-1': ['gone', 'ok'] } })
    await draft({ ...(specResume(INTERRUPTED) as object), run: withFailed } as Work, h)
    expect(h.restarts).toHaveLength(1)
    expect(h.restarts[0]?.handoff).toContain(element)
    expect(h.restarts[0]?.handoff.match(/<failed_run/g)).toHaveLength(1)
  })

  it.each([
    ['null', { ...SPEC_RUN, failed_run: null }],
    ['absent', SPEC_RUN],
  ])('AC8: a run with failed_run %s carries none', async (_name, run) => {
    const h = harness({})
    await draft({ kind: 'start', run }, h)
    expect(h.handoffs['spec-1']).not.toContain('<failed_run')
  })
})

describe('a refused spec phase (AIDP-14)', () => {
  // Constructed rows, following the fields quoted in AIDP-14's description.
  const KINDS = ['usage_limit', 'sign_in', 'billing'] as const
  it.each(KINDS)('AC3: a %s refusal blocks the run at spec and sends no run_end', async (kind) => {
    const h = harness({
      refusals: {
        'spec-1': [{ kind, message: 'm', api_status: null, window: null, resets_at: null }],
      },
    })
    expect(await draft(START, h)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'refused',
      stage: 'spec',
      refusal: kind,
    })
    expect(h.runEnd()).toBeUndefined()
  })
})

describe('the spec run’s handoff', () => {
  it.each([
    { name: 'the board’s own project', boardProjectKey: undefined, managed: false },
    { name: 'a managed project', boardProjectKey: 'AIDP', managed: true },
  ])(
    'AC5: carries the managed project element for $name only when managed',
    async ({ boardProjectKey, managed }) => {
      const h = harness(boardProjectKey === undefined ? {} : { boardProjectKey })
      await draft(START, h)
      const text = h.handoffs['spec-1'] ?? ''
      expect(text.length).toBeGreaterThan(0)
      expect(text.includes('<managed_project base_branch="main">')).toBe(managed)
    },
  )
})

describe('the spec run’s handoff with a base version that has a prototype', () => {
  it('carries no prototype element and writes no page', async () => {
    const h = harness({})
    const run = {
      ...SPEC_RUN,
      spec: {
        version: 1,
        body_md: 'v1',
        criteria: [],
        prototype: { html: '<p>PAGE</p>', states: ['default'], kit_gaps: [] },
      },
    }
    await draft({ kind: 'start', run }, h)
    expect(h.handoffs['spec-1'] ?? '').not.toContain('<prototype')
    expect(existsSync(join(runDirOf(h.home), 'prototype.html'))).toBe(false)
  })
})
