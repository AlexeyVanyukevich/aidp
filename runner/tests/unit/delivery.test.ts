import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { foldsCase } from '@board/platform'
import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/api.js'
import type { ArtifactView, Checkpoint, RunnerEvent, RunWork, Work } from '../../src/contract.js'
import {
  carryOut,
  cleanUp,
  INTERRUPTED,
  type DeliveryDeps,
  type Phases,
} from '../../src/delivery.js'
import { REMINDER_TEXT, unchangedBuildReason } from '../../src/failure-reason.js'
import { Git, GitError } from '../../src/git.js'
import {
  StartFailure,
  untestedVersionOutput,
  VERSION_CHECK_COMMAND,
} from '../../src/phases/process.js'
import { RESUME_INTRO, type ProofRow } from '../../src/unsaved-proofs.js'
import type { Refusal } from '../../src/refusal.js'
import { LOG_FILE } from '../../src/worktree-log.js'
import type { PhaseRecord, StepResult } from '../../src/phases/phase.js'
import {
  BRANCH,
  FORK,
  ORIGIN,
  RUN,
  RUN_DIR,
  START,
  type Script,
  type Verdict,
  checkpoint,
  harness,
  resume,
  withPlan,
} from './run-harness.js'

describe('a run carried out from the start, as slice 1 did', () => {
  it('plans, builds, verifies, and opens the pull request', async () => {
    const h = harness({})
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    expect(h.calls).toEqual([
      'start plan-1',
      'end plan-1 ok',
      'start build-1',
      'end build-1 ok',
      'start verify-1',
      'end verify-1 ok',
    ])
    expect(h.gitCalls).toEqual([
      `worktree ${BRANCH}`,
      `push ${BRANCH}`,
      'find pr',
      'create pr',
      'remove',
    ])
    expect(h.runEnd()).toMatchObject({
      payload: { outcome: 'review', pr_number: 9, branch: BRANCH },
    })
    expect(h.checkpoints().map((c) => c.stage)).toEqual(
      expect.arrayContaining(['prepare', 'plan', 'build', 'tests', 'verify', 'push', 'pr']),
    )
    expect(readFileSync(join(h.home, 'runs', RUN.id, 'allowed-files.json'), 'utf8')).toBe(
      '["src/retry.ts"]',
    )
  })

  it('hands a failing report to the next build, and gives up after the third', async () => {
    const h = harness({
      buildHeads: [undefined, 'head-2', 'head-3'],
      verdicts: ['fail', 'fail', 'fail'],
    })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('failed')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start plan-1',
      'start build-1',
      'start verify-1',
      'start build-2',
      'start verify-2',
      'start build-3',
      'start verify-3',
    ])
    expect(h.handoffs['build-2']).toContain('<verify_report>')
    expect(h.runEnd()).toMatchObject({
      payload: {
        outcome: 'failed',
        reason: 'verify failed on attempt 3, after 3 Verify runs: AC1',
      },
    })
  })

  it('AC5: hands every phase the managed project element only on a managed project', async () => {
    const own = harness({ verdicts: ['pass'] })
    await carryOut(START as Extract<Work, { kind: 'start' }>, own.deps)
    const managed = harness({ verdicts: ['pass'], boardProjectKey: 'AIDP' })
    await carryOut(START as Extract<Work, { kind: 'start' }>, managed.deps)
    const keys = ['plan-1', 'build-1', 'verify-1']
    for (const key of keys) {
      expect(own.handoffs[key]).not.toContain('<managed_project')
      expect(managed.handoffs[key]).toContain('<managed_project base_branch="main">')
    }
  })

  it('hands every build the base branch and the verifier none', async () => {
    const h = harness({ verdicts: ['fail', 'pass'] })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['build-1']).toContain(`<base branch="main" commit="${FORK}"/>`)
    expect(h.handoffs['build-2']).toContain(`<base branch="main" commit="${FORK}"/>`)
    expect(h.handoffs['verify-1']).not.toContain('<base ')
  })

  const resumeWork = (...args: Parameters<typeof resume>) =>
    resume(...args) as Extract<Work, { kind: 'resume' }>
  interface CommitsRow {
    name: string
    script: Script
    work: Extract<Work, { kind: 'start' | 'resume' }>
    seeded: boolean
    /** The phase calls to read, and the base commits each should have received. */
    expected: Record<string, readonly string[] | undefined>
  }
  const BOTH = [FORK, ORIGIN]
  const COMMITS_ROWS: CommitsRow[] = [
    {
      name: 'a Build start with the base moved',
      script: { forkMoved: true },
      work: START as Extract<Work, { kind: 'start' }>,
      seeded: false,
      expected: { 'start plan-1': undefined, 'start build-1': BOTH, 'start verify-1': undefined },
    },
    {
      name: 'a Build resume with the base moved',
      script: { forkMoved: true },
      work: resumeWork(checkpoint('build', 1, 'build-phase'), 'Go on.', ['src/retry.ts']),
      seeded: true,
      expected: { 'resume build-1': BOTH },
    },
    {
      name: 'a Build restart with the base moved',
      script: { forkMoved: true, acts: { 'build-1': ['gone', 'ok'] }, hasMessages: false },
      work: resumeWork(checkpoint('build', 1, 'build-phase'), 'Go on.', ['src/retry.ts']),
      seeded: true,
      expected: { 'resume build-1': BOTH, 'restart build-1': BOTH },
    },
    {
      name: 'a Build start with the base where the branch holds it',
      script: {},
      work: START as Extract<Work, { kind: 'start' }>,
      seeded: false,
      expected: { 'start build-1': [FORK] },
    },
    {
      name: 'a Plan and a Verify resume',
      script: { forkMoved: true },
      work: resumeWork(checkpoint('verify', 1, 'verify-phase'), 'Go on.', ['src/retry.ts']),
      seeded: true,
      expected: { 'resume verify-1': undefined },
    },
    {
      name: 'a Plan resume',
      script: { forkMoved: true },
      work: resumeWork(checkpoint('plan', 1, 'plan-phase'), 'Go on.'),
      seeded: false,
      expected: { 'resume plan-1': undefined },
    },
  ]
  it.each(COMMITS_ROWS)('gives $name its base commits', async (row) => {
    const h = row.seeded ? withPlan(harness(row.script)) : harness(row.script)
    await carryOut(row.work, h.deps)
    for (const [call, commits] of Object.entries(row.expected)) {
      expect(call in h.baseCommits, call).toBe(true)
      expect(h.baseCommits[call], call).toEqual(commits)
    }
  })

  it.each(['start', 'resume'] as const)(
    'blocks as step_failed, with no Build %s, when the base commits cannot be computed',
    async (how) => {
      const script: Script = { revParseFails: true }
      const work: Extract<Work, { kind: 'start' | 'resume' }> =
        how === 'start'
          ? (START as Extract<Work, { kind: 'start' }>)
          : resumeWork(checkpoint('build', 1, 'build-phase'), 'Go on.', ['src/retry.ts'])
      const h = how === 'start' ? harness(script) : withPlan(harness(script))
      expect(await carryOut(work, h.deps)).toBe('released')
      expect(h.of('error').at(-1)?.payload).toMatchObject({
        blocks: true,
        cause: 'step_failed',
        command: 'git -C wt rev-parse --verify origin/main',
      })
      expect(h.calls.filter((c) => /build/.test(c) && !c.startsWith('end'))).toEqual([])
      expect(Object.keys(h.baseCommits).filter((c) => c.includes('build'))).toEqual([])
    },
  )

  it.each([
    { key: 'build-1', tags: [['plan', 1]] },
    {
      key: 'verify-1',
      tags: [
        ['plan', 1],
        ['build', 1],
      ],
    },
    {
      key: 'build-2',
      tags: [
        ['plan', 1],
        ['build', 1],
        ['verify', 1],
      ],
    },
    {
      key: 'verify-2',
      tags: [
        ['plan', 1],
        ['build', 1],
        ['verify', 1],
        ['build', 2],
      ],
    },
  ] as { key: string; tags: [string, number][] }[])(
    'hands $key the summary of every phase that succeeded before it',
    async ({ key, tags }) => {
      const h = harness({ buildHeads: [undefined, 'head-2'], verdicts: ['fail', 'pass'] })
      await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
      for (const [phase, attempt] of tags)
        expect(h.handoffs[key]).toContain(
          `<summary phase="${phase}" attempt="${attempt}">${phase}-${attempt} done</summary>`,
        )
    },
  )

  it('opens the pull request when the report holds pass and owner and no fail', async () => {
    const h = harness({ verdicts: ['owner-pass'] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start plan-1',
      'start build-1',
      'start verify-1',
    ])
    expect(h.gitCalls).toContain(`push ${BRANCH}`)
    expect(h.gitCalls).toContain('create pr')
  })

  it('opens the pull request when the report holds pass and withdrawn and no fail', async () => {
    const h = harness({ verdicts: ['withdrawn-pass'] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start plan-1',
      'start build-1',
      'start verify-1',
    ])
    expect(h.gitCalls).toContain('create pr')
  })

  it('still fails after the third report that holds an owner and a fail', async () => {
    const h = harness({
      buildHeads: [undefined, 'head-2', 'head-3'],
      verdicts: ['owner-fail', 'owner-fail', 'owner-fail'],
    })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('failed')
    expect(h.calls.filter((c) => c.startsWith('start verify'))).toHaveLength(3)
    expect(h.runEnd()).toMatchObject({
      payload: {
        outcome: 'failed',
        reason: 'verify failed on attempt 3, after 3 Verify runs: AC1',
      },
    })
  })

  it('counts a build with no commit as a failed verify, without running Verify', async () => {
    const h = harness({ commits: [0, 1] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start plan-1',
      'start build-1',
      'start build-2',
      'start verify-2',
    ])
    expect(h.handoffs['build-2']).toContain('made no commit')
  })

  it.each([
    ['a planner that saved no plan', { savesPlan: false }, 'the planner saved no plan'],
    [
      'a plan phase that failed',
      { acts: { 'plan-1': ['fails' as const] } },
      'the plan phase failed',
    ],
    [
      'a verifier that saved no report',
      { verdicts: ['no-report' as const] },
      'the verifier saved no report',
    ],
  ])('fails the run on %s, saying why', async (_name, script, reason) => {
    const h = harness(script)
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('failed')
    expect(h.runEnd()).toMatchObject({ payload: { outcome: 'failed', reason } })
    expect(h.gitCalls.at(-1)).toBe('remove')
  })

  it('ends a cancelled run as cancelled', async () => {
    const h = harness({ acts: { 'build-1': ['cancelled'] } })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('cancelled')
    expect(h.runEnd()).toMatchObject({ payload: { outcome: 'cancelled' } })
  })
})

describe('a run holding a copied plan', () => {
  const KEPT: RunWork = { ...RUN, kept_plan: { artifact_id: 'plan-1', from_run: 1 } }
  const kept = (h: ReturnType<typeof harness>) => {
    withPlan(h)
    return { kind: 'start', run: KEPT } as Extract<Work, { kind: 'start' }>
  }

  it('AC6: starts no planner and raises no gate; Build follows prepare', async () => {
    const h = harness({})
    expect(await carryOut(kept(h), h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start build-1',
      'start verify-1',
    ])
    expect(h.calls.some((c) => c.includes('plan-'))).toBe(false)
    expect(h.of('approval_requested')).toEqual([])
    expect(h.handoffs['build-1']).toContain('<plan>')
    expect(readFileSync(join(h.home, 'runs', RUN.id, 'allowed-files.json'), 'utf8')).toBe(
      '["src/retry.ts"]',
    )
    expect(h.checkpoints().every((c) => c.plan_artifact_id === 'plan-1')).toBe(true)
  })

  it('AC7: a resume from before Build goes on in Build with the plan, no planner', async () => {
    const h = harness({})
    withPlan(h)
    const work: Work = {
      kind: 'resume',
      run: KEPT,
      checkpoint: { ...checkpoint('prepare', 1), plan_artifact_id: 'plan-1' },
      message: INTERRUPTED,
      allowed_files: ['src/retry.ts'],
    }
    expect(await carryOut(work as Extract<Work, { kind: 'resume' }>, h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))[0]).toBe('start build-1')
    expect(h.of('approval_requested')).toEqual([])
  })
})

describe('a run with a Re-run note', () => {
  const NOTE = 'keep tests in tests/unit'
  const rerunNotes = (h: ReturnType<typeof harness>) =>
    Object.fromEntries(
      Object.entries(h.handoffs).map(([name, text]) => [
        name,
        (text.match(/<rerun_note>/g) ?? []).length,
      ]),
    )

  it('plan again: only the Plan handoff carries it', async () => {
    const h = harness({})
    const work = { kind: 'start', run: { ...RUN, note: NOTE } } as Extract<Work, { kind: 'start' }>
    await carryOut(work, h.deps)
    expect(h.handoffs['plan-1']).toContain(`<rerun_note>\n${NOTE}\n</rerun_note>`)
    expect(rerunNotes(h)).toMatchObject({ 'plan-1': 1, 'build-1': 0, 'verify-1': 0 })
  })

  it('keep plan: every Build and Verify handoff carries it, and a resume still does', async () => {
    const h = harness({})
    withPlan(h)
    const run: RunWork = { ...RUN, note: NOTE, kept_plan: { artifact_id: 'plan-1', from_run: 1 } }
    await carryOut({ kind: 'start', run } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(rerunNotes(h)).toEqual({ 'build-1': 1, 'verify-1': 1 })

    const again = harness({})
    withPlan(again)
    const work: Work = {
      kind: 'resume',
      run,
      checkpoint: { ...checkpoint('prepare', 1), plan_artifact_id: 'plan-1' },
      message: INTERRUPTED,
      allowed_files: ['src/retry.ts'],
    }
    await carryOut(work as Extract<Work, { kind: 'resume' }>, again.deps)
    expect(again.handoffs['build-1']).toContain(`<rerun_note>\n${NOTE}\n</rerun_note>`)
  })
})

describe('a run whose spec has an approval note', () => {
  const NOTE = 'avoid the fake clock'
  const WITH: RunWork = { ...RUN, spec: { ...RUN.spec!, approval_note: NOTE } }
  const counts = (h: ReturnType<typeof harness>) =>
    Object.fromEntries(
      Object.entries(h.handoffs).map(([name, text]) => [
        name,
        (text.match(/<approval_note>/g) ?? []).length,
      ]),
    )

  it('AC2: hands it to the plan, build and verify handoffs', async () => {
    const h = harness({})
    await carryOut({ kind: 'start', run: WITH } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['plan-1']).toContain(`<approval_note>\n${NOTE}\n</approval_note>`)
    expect(counts(h)).toMatchObject({ 'plan-1': 1, 'build-1': 1, 'verify-1': 1 })
  })

  it('hands it to build and verify when the plan is kept', async () => {
    const h = harness({})
    withPlan(h)
    const run: RunWork = { ...WITH, kept_plan: { artifact_id: 'plan-1', from_run: 1 } }
    await carryOut({ kind: 'start', run } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(counts(h)).toEqual({ 'build-1': 1, 'verify-1': 1 })
  })

  it('hands it to every attempt, a send-back’s included', async () => {
    const h = harness({ buildHeads: [undefined, 'head-2', 'head-3'], verdicts: ['fail', 'pass'] })
    await carryOut({ kind: 'start', run: WITH } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(counts(h)).toMatchObject({ 'build-2': 1, 'verify-2': 1 })
  })

  it('hands it with the Re-run note when planning again', async () => {
    const h = harness({})
    const run: RunWork = { ...WITH, note: 'keep tests in tests/unit' }
    await carryOut({ kind: 'start', run } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(counts(h)['plan-1']).toBe(1)
    expect((h.handoffs['plan-1'] ?? '').match(/<rerun_note>/g)).toHaveLength(1)
  })

  it('hands nothing for a spec without a note', async () => {
    const h = harness({})
    await carryOut({ kind: 'start', run: RUN } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(Object.values(counts(h)).every((n) => n === 0)).toBe(true)
  })
})

describe('the pass rule on the report’s notes', () => {
  type Note = { note: string; point: string; status: string; evidence: string }
  const note = (status: string): Note => ({ note: 'approval', point: 'p', status, evidence: 'e' })
  const ROWS: { name: string; notes: Note[] | undefined; pushes: boolean }[] = [
    { name: 'one dropped entry', notes: [note('kept'), note('dropped')], pushes: false },
    { name: 'a dropped entry alone', notes: [note('dropped')], pushes: false },
    {
      name: 'only kept, ruled_out and owner entries',
      notes: [note('kept'), note('ruled_out'), note('owner')],
      pushes: true,
    },
    { name: 'no notes field', notes: undefined, pushes: true },
    { name: 'an empty notes array', notes: [], pushes: true },
  ]
  it.each(ROWS)('AC7: every criterion passing with $name', async ({ notes, pushes }) => {
    const h = harness({
      buildHeads: [undefined, 'head-2', 'head-3'],
      verdicts: ['pass', 'pass', 'pass'],
    })
    const push = h.artifacts.push.bind(h.artifacts)
    let reports = 0
    h.artifacts.push = (...added) => {
      for (const a of added)
        if (a.kind === 'verify_report' && notes !== undefined && ++reports === 1)
          (a.data as { notes?: Note[] }).notes = notes
      return push(...added)
    }
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    const started = h.calls.filter((c) => c.startsWith('start'))
    expect(started.includes('start build-2')).toBe(!pushes)
    // The first report decides: a push before any second Build, or the second Build first.
    expect(h.gitCalls.includes(`push ${BRANCH}`)).toBe(true)
  })
})

describe('a re-planning run', () => {
  it('AC9: hands the planner the previous plans, and a medium plan still meets the gate', async () => {
    const h = harness({ confidence: ['medium'] })
    const work = {
      kind: 'start',
      run: { ...RUN, previous_plans: [{ run: 1, accepted: true, body_md: 'old plan' }] },
    } as Extract<Work, { kind: 'start' }>
    await carryOut(work, h.deps)
    expect(h.handoffs['plan-1']).toContain(
      '<previous_plan run="1" spec_version="1" accepted="yes">\nold plan\n</previous_plan>',
    )
    expect(h.handoffs['plan-1']).not.toContain('<plan>')
    expect(h.of('approval_requested')).toHaveLength(1)
  })
})

describe('a re-planning run with revisions and build answers', () => {
  it('AC12: passes revision and referenced on, and only earlier runs’ build answers', async () => {
    const h = harness({ confidence: ['medium'] })
    const entry = (run: number, text: string) => ({
      run,
      spec_version: 1,
      kind: 'question',
      decision: 'answered',
      request: 'Which?',
      text,
    })
    const work = {
      kind: 'start',
      run: {
        ...RUN,
        previous_plans: [
          {
            run: 1,
            spec_version: 1,
            accepted: false,
            body_md: 'newest',
            revision: 2,
            referenced: false,
          },
          {
            run: 1,
            spec_version: 1,
            accepted: false,
            body_md: 'first',
            revision: 1,
            referenced: true,
          },
        ],
        plan_answers: [{ run: 1, spec_version: 1, approved: false, text: 'fix', revision: 1 }],
        build_answers: [entry(1, 'from run one'), entry(RUN.number, 'from this run')],
      },
    } as Extract<Work, { kind: 'start' }>
    await carryOut(work, h.deps)
    const plan = h.handoffs['plan-1'] ?? ''
    expect(plan).toContain('<previous_plan run="1" spec_version="1" revision="2" accepted="no">')
    expect(plan).toContain('<previous_plan run="1" spec_version="1" revision="1" accepted="no">')
    expect(plan).toContain('<plan_answer run="1" spec_version="1" revision="1" approved="no">')
    expect(plan).toContain('from run one')
    expect(plan).not.toContain('from this run')
    expect(h.handoffs['verify-1'] ?? '').not.toContain('<build_answer')
    expect(h.handoffs['verify-1'] ?? '').not.toContain('revision=')
  })
})

describe('a run with a plan note', () => {
  const ELEMENT = '<plan_note>\nKeep tests in tests/unit.\n</plan_note>'
  it('AC7: both Build handoffs and the Verify handoff carry it, through a failed Verify', async () => {
    const h = harness({ buildHeads: [undefined, 'head-2', 'head-3'], verdicts: ['fail', 'pass'] })
    const work = {
      kind: 'start',
      run: { ...RUN, plan_note: 'Keep tests in tests/unit.' },
    } as Extract<Work, { kind: 'start' }>
    await carryOut(work, h.deps)
    expect(h.handoffs['build-1']).toContain(ELEMENT)
    expect(h.handoffs['verify-1']).toContain(ELEMENT)
    expect(h.handoffs['build-2']).toContain(ELEMENT)
    expect(h.handoffs['verify-2']).toContain(ELEMENT)
    expect(h.handoffs['plan-1']).not.toContain('<plan_note')
  })
  it('a claim without the field gives handoffs without it', async () => {
    const h = harness({})
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['build-1']).not.toContain('<plan_note')
    expect(h.handoffs['verify-1']).not.toContain('<plan_note')
  })
})

describe('a re-planning run with plan answers', () => {
  // RUN is run 2: the planner sees run 1's answer, the verifier sees both.
  const answers = [
    { run: 1, approved: false, text: 'keep tests in tests/unit' },
    { run: 2, approved: false, text: 'Drop AC2: the file is gone.' },
  ]
  it('AC6, AC7: the planner is handed the earlier runs’ answers, the verifier every one', async () => {
    const h = harness({})
    const work = { kind: 'start', run: { ...RUN, plan_answers: answers } } as Extract<
      Work,
      { kind: 'start' }
    >
    await carryOut(work, h.deps)
    const one =
      '<plan_answer run="1" spec_version="1" approved="no">\nkeep tests in tests/unit\n</plan_answer>'
    const two =
      '<plan_answer run="2" spec_version="1" approved="no">\nDrop AC2: the file is gone.\n</plan_answer>'
    expect(h.handoffs['plan-1']).toContain(one)
    expect(h.handoffs['plan-1']).not.toContain('run="2"')
    expect(h.handoffs['verify-1']).toContain(one)
    expect(h.handoffs['verify-1']).toContain(two)
    expect(h.handoffs['build-1']).not.toContain('<plan_answer')
  })

  it('AC7: the verifier’s answers over the bound end with the left-out tag', async () => {
    const h = harness({})
    const long = [1, 1, 1].map((run) => ({ run, approved: false, text: 'x'.repeat(8_000) }))
    const work = { kind: 'start', run: { ...RUN, plan_answers: long } } as Extract<
      Work,
      { kind: 'start' }
    >
    await carryOut(work, h.deps)
    expect(h.handoffs['verify-1']).toContain('<plan_answers_left_out count="1" runs="1"/>')
  })

  it('AIDP-55: the planner is handed answers of every version, the verifier only its own', async () => {
    const h = harness({})
    const mixed = [
      { run: 1, spec_version: 0, approved: false, text: 'on an earlier spec' },
      { run: 1, spec_version: 1, approved: true, text: 'on this spec' },
    ]
    const work = { kind: 'start', run: { ...RUN, plan_answers: mixed } } as Extract<
      Work,
      { kind: 'start' }
    >
    await carryOut(work, h.deps)
    expect(h.handoffs['plan-1']).toContain('<plan_answer run="1" spec_version="0" approved="no">')
    expect(h.handoffs['plan-1']).toContain('<plan_answer run="1" spec_version="1" approved="yes">')
    expect(h.handoffs['verify-1']).not.toContain('on an earlier spec')
    expect(h.handoffs['verify-1']).toContain(
      '<plan_answer run="1" spec_version="1" approved="yes">',
    )
  })

  it('AC8: a claim without the field gives a handoff without the tag', async () => {
    const h = harness({})
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['plan-1']).not.toContain('<plan_answer')
  })
})

describe('pausing and resuming', () => {
  it('releases a run that pauses in Build: no phase end, no run end, the worktree kept', async () => {
    const h = harness({ acts: { 'build-1': ['paused'] } })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.calls).toEqual(['start plan-1', 'end plan-1 ok', 'start build-1'])
    expect(h.runEnd()).toBeUndefined()
    expect(h.gitCalls).not.toContain('remove')
    const last = h.checkpoints().at(-1)!
    expect(last).toMatchObject({ stage: 'build', attempt: 1, plan_artifact_id: 'plan-1' })
    expect(last.session).toMatchObject({ id: expect.any(String) })
  })

  it('resumes Build with the answer and carries on to a pull request', async () => {
    const h = withPlan(harness({}))
    const outcome = await carryOut(
      resume(
        checkpoint('build', 1, 'build-phase'),
        'The owner answered your question:\n\nBlue',
      ) as Extract<Work, { kind: 'resume' }>,
      h.deps,
    )
    expect(outcome).toBe('review')
    expect(h.calls).toEqual([
      'resume build-1: The owner answered your question:\n\nBlue',
      'end build-1 ok',
      'start verify-1',
      'end verify-1 ok',
    ])
    expect(h.gitCalls).not.toContain(`worktree ${BRANCH}`)
  })

  it('writes the approved migrations beside the allowed files on resume', async () => {
    const h = withPlan(harness({}))
    const M = 'server/src/db/migrations/004_x.ts'
    const work = {
      ...resume(checkpoint('build', 1, 'build-phase'), 'The owner allowed the migration.', [
        'src/retry.ts',
        M,
      ]),
      approved_migrations: [{ path: M, content: 'export const x = 1\n' }],
    } as Extract<Work, { kind: 'resume' }>
    await carryOut(work, h.deps)
    const dir = join(h.home, 'runs', RUN.id)
    expect(JSON.parse(readFileSync(join(dir, 'approved-migrations.json'), 'utf8'))).toEqual([
      { path: M, content: 'export const x = 1\n' },
    ])
    expect(JSON.parse(readFileSync(join(dir, 'allowed-files.json'), 'utf8'))).toContain(M)
  })

  it.each([
    ['plain strings', ['server/src/db/migrations/004_x.ts']],
    ['an entry without content', [{ path: 'a' }]],
    ['an entry whose content is a number', [{ path: 'a', content: 1 }]],
  ])('fails a claim whose approved_migrations holds %s, before any phase', async (_name, claim) => {
    const h = withPlan(harness({}))
    const work = {
      ...resume(checkpoint('build', 1, 'build-phase'), 'Go on.', ['src/retry.ts']),
      approved_migrations: claim,
    } as Extract<Work, { kind: 'resume' }>
    expect(await carryOut(work, h.deps)).toBe('failed')
    expect(h.runEnd()).toMatchObject({
      payload: { outcome: 'failed', reason: expect.stringContaining('approved_migrations') },
    })
    expect(h.calls).toEqual([])
    expect(existsSync(join(RUN_DIR(h.home), 'approved-migrations.json'))).toBe(false)
  })

  it('writes the base branch to the run directory on start and on resume', async () => {
    const started = withPlan(harness({}))
    await carryOut(START as Extract<Work, { kind: 'start' }>, started.deps)
    expect(readFileSync(join(started.home, 'runs', RUN.id, 'base-branch.txt'), 'utf8')).toBe('main')
    const resumed = withPlan(harness({}))
    await carryOut(
      resume(checkpoint('build', 1, 'build-phase'), 'Go on.', ['src/retry.ts']) as Extract<
        Work,
        { kind: 'resume' }
      >,
      resumed.deps,
    )
    expect(readFileSync(join(resumed.home, 'runs', RUN.id, 'base-branch.txt'), 'utf8')).toBe('main')
  })

  it('stops at the plan gate when the planner is not confident', async () => {
    const h = harness({ confidence: ['medium'] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.calls).toEqual(['start plan-1'])
    expect(h.of('approval_requested')).toEqual([
      expect.objectContaining({
        phase_id: expect.any(String),
        payload: expect.objectContaining({
          approval_id: expect.any(String),
          kind: 'plan',
          context_md: '1. Backoff',
        }),
      }),
    ])
  })

  it('fails the run in plain words when the board refuses the plan gate', async () => {
    const refusal = new ApiError(
      400,
      'POST /api/runner/events answered 400: {"error":"validation_error"}',
      {
        error: 'validation_error',
        details: { findings: [{ field: 'context_md', code: 'too_long' }] },
      },
    )
    const h = harness({ confidence: ['medium'], refuse: refusal })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('failed')
    expect(h.calls).toContain('end plan-1 failed')
    const reason = String(h.runEnd()?.payload.reason)
    expect(reason).toBe('The board refused the plan gate: context_md is too long.')
    expect(reason).not.toContain('answered 400')
    expect(reason).not.toContain('{')
  })

  it('fails the run with a bare sentence when the refusal names nothing', async () => {
    const h = harness({ confidence: ['medium'], refuse: new ApiError(400, 'answered 400: no') })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.runEnd()).toMatchObject({
      payload: { outcome: 'failed', reason: 'The board refused the plan gate.' },
    })
  })

  it('starts Build once the owner approves the plan', async () => {
    const h = withPlan(harness({}))
    expect(
      await carryOut(
        resume(checkpoint('plan', 1, 'plan-phase'), null) as Extract<Work, { kind: 'resume' }>,
        h.deps,
      ),
    ).toBe('review')
    expect(h.calls.slice(0, 2)).toEqual(['end plan-1 ok', 'start build-1'])
  })

  it('resumes the planner with the changes the owner asks for, then gates the new plan', async () => {
    const h = withPlan(harness({ confidence: ['high'] }))
    expect(
      await carryOut(
        resume(checkpoint('plan', 1, 'plan-phase'), 'Split step 2.') as Extract<
          Work,
          { kind: 'resume' }
        >,
        h.deps,
      ),
    ).toBe('review')
    expect(h.calls.slice(0, 3)).toEqual([
      'resume plan-1: Split step 2.',
      'end plan-1 ok',
      'start build-1',
    ])
  })
})

describe('blocks', () => {
  it('blocks the run on a push git refused, with the command and its output', async () => {
    const h = harness({ push: ['fails'] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: {
        blocks: true,
        cause: 'step_failed',
        stage: 'push',
        command: `git push -u origin ${BRANCH}`,
        output: 'rejected',
      },
    })
    expect(h.runEnd()).toBeUndefined()
  })

  it('retries the push on Resume, and opens the pull request', async () => {
    const h = withPlan(harness({}))
    expect(
      await carryOut(
        resume(checkpoint('push', 1), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
        h.deps,
      ),
    ).toBe('review')
    expect(h.gitCalls).toEqual([`push ${BRANCH}`, 'find pr', 'create pr', 'remove'])
  })

  it('takes the pull request a stopped run already opened, rather than creating another', async () => {
    const h = withPlan(harness({ prOpen: true }))
    expect(
      await carryOut(
        resume(checkpoint('pr', 1), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
        h.deps,
      ),
    ).toBe('review')
    expect(h.gitCalls).not.toContain('create pr')
    expect(h.runEnd()).toMatchObject({ payload: { pr_number: 5 } })
  })

  // A runner without the GitHub CLI pushes the branch and opens no pull request (AIDP-298).
  it('without gh, pushes the branch and ends in Review with no pull request', async () => {
    const h = harness({ noGh: true })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    expect(h.gitCalls).toEqual([`worktree ${BRANCH}`, `push ${BRANCH}`, 'remove'])
    const payload = h.runEnd()?.payload as Record<string, unknown>
    expect(payload).toMatchObject({ outcome: 'review', branch: BRANCH })
    expect(payload).not.toHaveProperty('pr_number')
    expect(payload).not.toHaveProperty('pr_url')
  })

  it('without gh, a run resumed at its pr stage looks for no pull request and opens none', async () => {
    const h = withPlan(harness({ noGh: true, prOpen: true }))
    expect(
      await carryOut(
        resume(checkpoint('pr', 1), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
        h.deps,
      ),
    ).toBe('review')
    expect(h.gitCalls).not.toContain('find pr')
    expect(h.gitCalls).not.toContain('create pr')
    const payload = h.runEnd()?.payload as Record<string, unknown>
    expect(payload).toMatchObject({ outcome: 'review', branch: BRANCH })
    expect(payload).not.toHaveProperty('pr_number')
  })

  // AC9: a test command that ends while the daemon stops is never judged, however it ended: a
  // command can fail on its own as the stop arrives.
  it('AC9: blocks the run, judging nothing, when the daemon stops during the tests stage', async () => {
    const h = harness({ testResults: [{ exitCode: 1 }], stopDuringTests: true })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    const blocking = h.of('error').filter((e) => (e.payload as { blocks?: boolean }).blocks)
    expect(blocking.map((e) => e.payload)).toEqual([
      expect.objectContaining({ cause: 'runner_stopped', stage: 'tests' }),
    ])
    expect(h.calls.filter((c) => c.startsWith('start build-2'))).toEqual([])
  })

  it('blocks the run when the daemon stops it mid-Verify', async () => {
    const h = harness({ acts: { 'verify-1': ['shutdown'] } })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: { blocks: true, cause: 'runner_stopped', stage: 'verify' },
    })
  })

  // Spec R5, R6: the code moved under a phase. The phase's result is kept, then the run blocks.
  describe('when the runner code moved during a phase', () => {
    it('blocks the run as a failed runner code check, keeping the session', async () => {
      const h = harness({ acts: { 'build-1': ['moved'] } })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
      expect(h.of('error').at(-1)).toMatchObject({
        payload: {
          blocks: true,
          cause: 'step_failed',
          stage: 'build',
          command: 'runner code check',
          output: expect.stringContaining('Resume then continues the run'),
        },
      })
      expect(h.checkpoints().at(-1)).toMatchObject({
        stage: 'build',
        session: { id: expect.any(String) },
      })
    })

    it.each<[string, 'moved-paused' | 'moved-cancelled' | 'moved-shutdown', string]>([
      ['paused', 'moved-paused', 'released'],
      ['cancelled', 'moved-cancelled', 'cancelled'],
      ['shut down', 'moved-shutdown', 'released'],
    ])('handles a phase that was %s as before', async (_name, act, outcome) => {
      const h = harness({ acts: { 'build-1': [act] } })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe(outcome)
      const last = h.of('error').at(-1)
      expect(last?.payload?.command).not.toBe('runner code check')
    })
  })

  describe('a resume whose worktree is gone', () => {
    const SETUP = 'npm ci'
    const WITH_SETUP: RunWork = { ...RUN, project: { ...RUN.project, setup_command: SETUP } }
    const claim = (script: Script, stage: 'build' | 'plan' = 'build') => {
      const h = withPlan(harness({ worktreeGone: true, setupCommand: SETUP, ...script }))
      const work = {
        ...resume(checkpoint(stage, 1, 'p'), INTERRUPTED),
        run: WITH_SETUP,
      } as Extract<Work, { kind: 'resume' }>
      return { h, work }
    }
    const setups = (h: ReturnType<typeof harness>) =>
      h.of('tool_call').filter((e) => e.tool === 'setup_command')

    it('re-creates it on the branch, sets up once and goes on', async () => {
      const { h, work } = claim({})
      expect(await carryOut(work, h.deps)).toBe('review')
      expect(h.gitCalls).toContain(`add on ${BRANCH}`)
      expect(setups(h)).toHaveLength(1)
      expect(h.of('tool_call').find((e) => e.tool === 'recreate_worktree')).toMatchObject({
        agent: 'runner',
        status: 'ok',
        payload: { caller: 'delivery_resume', result: 'recreated', branch: BRANCH },
      })
      expect(h.log().find((l) => l.action === 'recreate')).toMatchObject({
        caller: 'delivery_resume',
        result: 'recreated',
      })
    })

    it('AC21: runs setup exactly once when the Plan-stage refresh does it', async () => {
      const { h, work } = claim({}, 'plan')
      await carryOut(work, h.deps)
      expect(setups(h)).toHaveLength(1)
    })

    it('AC22: fails the run when the branch is gone as well', async () => {
      const { h, work } = claim({ branchGone: true })
      expect(await carryOut(work, h.deps)).toBe('failed')
      const reason = `the run's worktree and its branch ${BRANCH} are gone`
      expect(h.runEnd()).toMatchObject({ payload: { reason } })
      expect(h.log().find((l) => l.action === 'recreate')).toMatchObject({ result: 'failed' })
      expect(h.of('tool_call').find((e) => e.tool === 'recreate_worktree')).toMatchObject({
        status: 'error',
        payload: { result: 'failed' },
      })
    })

    it('AC23: blocks as step_failed and clears what a failed add left', async () => {
      const { h, work } = claim({ recreateFails: true })
      expect(await carryOut(work, h.deps)).toBe('released')
      expect(h.of('error').at(-1)?.payload).toMatchObject({ blocks: true, cause: 'step_failed' })
      expect(existsSync(join(h.home, 'worktrees', RUN.id))).toBe(false)
      expect(h.log().some((l) => l.caller === 'recreate')).toBe(true)
    })

    it('AC24: blocks as step_failed and removes the worktree when setup fails', async () => {
      const { h, work } = claim({ setupExits: [1] })
      expect(await carryOut(work, h.deps)).toBe('released')
      expect(h.of('error').at(-1)?.payload).toMatchObject({ blocks: true, cause: 'step_failed' })
      expect(existsSync(join(h.home, 'worktrees', RUN.id))).toBe(false)
      expect(h.log().find((l) => l.caller === 'recreate' && l.action === 'remove')).toBeDefined()
    })
  })

  it('starts a phase again when its session is gone and held no message', async () => {
    const h = withPlan(harness({ acts: { 'build-1': ['gone', 'ok'] }, hasMessages: false }))
    expect(
      await carryOut(
        resume(checkpoint('build', 1, 'b'), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
        h.deps,
      ),
    ).toBe('review')
    expect(h.calls.slice(0, 3)).toEqual([
      `resume build-1: ${INTERRUPTED}`,
      'restart build-1',
      'end build-1 ok',
    ])
  })

  it('fails a run whose session is gone with its messages', async () => {
    const h = withPlan(harness({ acts: { 'build-1': ['gone'] }, hasMessages: true }))
    expect(
      await carryOut(
        resume(checkpoint('build', 1, 'b'), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
        h.deps,
      ),
    ).toBe('failed')
    expect(h.runEnd()).toMatchObject({
      payload: { reason: "the run's Claude Code session is gone; Re-run starts again from Plan" },
    })
  })
})

describe('cleaning up', () => {
  it('removes the worktree of a run cancelled while paused', async () => {
    // The board knows no path for a run that never ended: the runner's own convention finds it.
    const h = harness({})
    await cleanUp(
      { kind: 'cleanup', run: { id: RUN.id, repo_path: '/repo', worktree_path: null } },
      h.deps,
    )
    expect(h.gitCalls).toEqual(['remove'])
  })
})

describe('a delivery run of a project that links another', () => {
  const ZLC = {
    key: 'ZLC',
    name: 'Zellige',
    note: 'the kit',
    repo_path: '/zlc',
    github_repo: 'owner/zellige',
    base_branch: 'main',
  }
  const LINKED: Work = { kind: 'start', run: { ...RUN, links: [ZLC] } }

  it('AC19: pushes and opens its pull request only for its own project', async () => {
    const h = harness({})
    expect(await carryOut(LINKED, h.deps)).toBe('review')
    const linkedPath = join(h.home, 'worktrees', `${RUN.id}-linked`, 'ZLC')
    expect(h.gitCalls).toContain(`linked /zlc main ${linkedPath}`)
    const worktree = join(h.home, 'worktrees', RUN.id)
    expect(h.writes).toEqual([
      `push in ${worktree}`,
      `create pr in ${worktree} for owner/pay on main`,
    ])
    expect(h.gitCalls).toContain('remove linked /zlc')
  })

  it('makes the checkout in prepare, before any phase, and makes none without links', async () => {
    const withLinks = harness({})
    await carryOut(LINKED, withLinks.deps)
    expect(withLinks.gitCalls.findIndex((c) => c.startsWith('linked'))).toBe(1)
    const without = harness({})
    await carryOut(START, without.deps)
    expect(without.gitCalls.some((c) => c.startsWith('linked'))).toBe(false)
  })

  it('AC12: a cleanup claimed after a Cancel removes the linked checkouts too', async () => {
    const h = harness({})
    const runDir = join(h.home, 'runs', RUN.id)
    mkdirSync(runDir, { recursive: true })
    const path = join(h.home, 'worktrees', `${RUN.id}-linked`, 'ZLC')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(runDir, 'linked.json'), JSON.stringify([{ ...ZLC, path }]))
    await cleanUp(
      { kind: 'cleanup', run: { id: RUN.id, repo_path: '/repo', worktree_path: null } },
      h.deps,
    )
    expect(h.gitCalls).toEqual(['remove linked /zlc', 'remove'])
    expect(existsSync(path)).toBe(false)
  })

  it('AC12: logs the cleanup’s removals with caller cleanup, and sends no event', async () => {
    const h = harness({})
    const runDir = join(h.home, 'runs', RUN.id)
    mkdirSync(runDir, { recursive: true })
    const path = join(h.home, 'worktrees', `${RUN.id}-linked`, 'ZLC')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(runDir, 'linked.json'), JSON.stringify([{ ...ZLC, path }]))
    await cleanUp(
      { kind: 'cleanup', run: { id: RUN.id, repo_path: '/repo', worktree_path: null } },
      h.deps,
    )
    expect(h.log().map((l) => `${l.action} ${l.caller} ${l.result}`)).toEqual([
      'remove cleanup removed',
      'delete cleanup deleted',
      'remove cleanup removed',
    ])
    expect(h.of('tool_call')).toEqual([])
  })

  it('AC15: refuses a worktree path that belongs to another run', async () => {
    const h = harness({})
    const other = join(h.home, 'worktrees', 'another-run')
    mkdirSync(other, { recursive: true })
    await cleanUp(
      { kind: 'cleanup', run: { id: RUN.id, repo_path: '/repo', worktree_path: other } },
      h.deps,
    )
    expect(h.gitCalls).toEqual([])
    expect(existsSync(other)).toBe(true)
    expect(h.log().map((l) => l.result)).toContain('refused')
    expect(h.log().find((l) => l.result === 'refused')?.path).toBe(other)
  })
})

describe('the run’s end and its removals', () => {
  const start = START as Extract<Work, { kind: 'start' }>
  const failing: Work = { ...start, run: { ...RUN, spec: null } }

  it('AC4: keeps the worktree when the board refuses run_end, and says why', async () => {
    const error = new ApiError(401, 'Unauthorized', undefined)
    const h = harness({ runEndFails: error })
    const worktree = join(h.home, 'worktrees', RUN.id)

    await expect(carryOut(failing, h.deps)).rejects.toBe(error)

    expect(h.gitCalls).not.toContain('remove')
    expect(existsSync(worktree)).toBe(true)
    const ending = h.log().filter((l) => l.caller === 'run_end')
    expect(ending).toHaveLength(1)
    expect(ending[0]).toMatchObject({
      action: 'keep',
      caller: 'run_end',
      result: 'kept',
      output: error.message,
    })
  })

  it('AC5: removes the worktree when run_end is spooled for a network failure', async () => {
    const h = harness({ runEndFails: new TypeError('fetch failed') })
    const outcome = await carryOut(failing, h.deps)
    expect(outcome).toBe('failed')
    expect(readFileSync(join(h.home, 'events.ndjson'), 'utf8')).toContain('"run_end"')
    expect(h.log().find((l) => l.caller === 'run_end')?.result).toBe('removed')
    expect(existsSync(join(h.home, 'worktrees', RUN.id))).toBe(false)
  })

  it('AC6: sends run_end first, then the removal as a runner tool call', async () => {
    const h = harness({})
    await carryOut(failing, h.deps)
    const types = h.sent.map((e) => e.type)
    const endAt = types.indexOf('run_end')
    const removal = h.sent.findIndex((e) => e.tool === 'remove_worktree')
    expect(endAt).toBeGreaterThan(-1)
    expect(removal).toBeGreaterThan(endAt)
    expect(h.sent[removal]).toMatchObject({
      agent: 'runner',
      target: join(h.home, 'worktrees', RUN.id),
      status: 'ok',
      payload: { action: 'remove', caller: 'run_end', result: 'removed', run_id: RUN.id },
    })
  })

  it('AC8: cuts git’s output at 4,096 characters and ends the run as before', async () => {
    const output = `${'a'.repeat(5_904)}${'z'.repeat(4_096)}`
    const h = harness({ removeFails: new GitError('git worktree remove', output) })
    expect(await carryOut(failing, h.deps)).toBe('failed')
    const line = h.log().find((l) => l.caller === 'run_end' && l.action === 'remove')
    expect(line).toMatchObject({ result: 'failed', output: 'z'.repeat(4_096) })
    const event = h.sent.find((e) => e.tool === 'remove_worktree')
    expect(event).toMatchObject({ status: 'error', payload: { output: 'z'.repeat(4_096) } })
    expect(h.runEnd()).toMatchObject({ payload: { outcome: 'failed' } })
  })

  it('AC10: removes the worktree although the log cannot be written', async () => {
    const h = harness({})
    mkdirSync(join(h.home, LOG_FILE))
    expect(await carryOut(failing, h.deps)).toBe('failed')
    expect(existsSync(join(h.home, 'worktrees', RUN.id))).toBe(false)
  })

  it('AC11: logs a remove line per checkout and a delete line for the -linked directory', async () => {
    const h = harness({})
    const two: Work = {
      ...failing,
      run: {
        ...RUN,
        spec: null,
        links: [
          {
            key: 'ZLC',
            name: 'Z',
            note: '',
            repo_path: '/zlc',
            github_repo: 'o/z',
            base_branch: 'main',
          },
          {
            key: 'ZLR',
            name: 'R',
            note: '',
            repo_path: '/zlr',
            github_repo: 'o/r',
            base_branch: 'main',
          },
        ],
      },
    }
    await carryOut(two, h.deps)
    const ours = h.log().filter((l) => l.caller === 'run_end')
    expect(ours.filter((l) => l.action === 'remove' && l.path.includes('-linked'))).toHaveLength(2)
    expect(ours.filter((l) => l.action === 'delete')).toHaveLength(1)
  })

  it('AC13: logs absent paths, calls no git and sends no removal event', async () => {
    const h = harness({ worktreeGone: true })
    await carryOut(failing, h.deps)
    const ours = h.log().filter((l) => l.caller === 'run_end')
    expect(ours.map((l) => `${l.action} ${l.result}`)).toEqual(['remove absent', 'delete absent'])
    expect(h.gitCalls).not.toContain('remove')
    expect(h.sent.some((e) => e.tool === 'remove_worktree')).toBe(false)
  })
})

describe('the files gate', () => {
  const start = START as Extract<Work, { kind: 'start' }>
  const EXTRA = { committed: ['src/extra.ts'] }
  const resumeAt = (cp: Checkpoint, allowed?: string[]) =>
    resume(cp, INTERRUPTED, allowed) as Extract<Work, { kind: 'resume' }>
  const gateFailure = (attempt: number): Checkpoint => ({
    ...checkpoint('build', attempt),
    failing_report_id: 'files_gate',
  })

  it('AC10: a commit outside the plan skips the test command and sends Build round again', async () => {
    const h = harness({ trees: [EXTRA, {}] })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start plan-1',
      'start build-1',
      'start build-2',
      'start verify-2',
    ])
    expect(h.testRuns).toHaveLength(1)
    expect(readFileSync(join(RUN_DIR(h.home), 'files-gate-report.md'), 'utf8')).toContain(
      'src/extra.ts',
    )
    const second = h.checkpoints().find((c) => c.stage === 'build' && c.attempt === 2)
    expect(second).toMatchObject({ failing_report_id: 'files_gate' })
    for (const text of ['src/extra.ts', 'not in the plan', 'out_of_plan', 'migration'])
      expect(h.handoffs['build-2']).toContain(text)
  })

  it('AC11: an untracked file and no commit hands the gate report, not the no-commit text', async () => {
    const h = harness({ commits: [0, 1], trees: [{ uncommitted: ['src/extra.ts'] }, {}] })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(h.handoffs['build-2']).toContain('src/extra.ts')
    expect(h.handoffs['build-2']).not.toContain('made no commit')
  })

  it('AC12: once the owner allows the file, the test command runs and Verify follows', async () => {
    const h = withPlan(harness({ initial: EXTRA }))
    const allowed = ['src/retry.ts', 'src/extra.ts']
    const at = { ...checkpoint('tests', 2), failing_report_id: 'files_gate' }
    expect(await carryOut(resumeAt(at, allowed), h.deps)).toBe('review')
    expect(h.calls).toContain('start verify-2')
    expect(h.testRuns).toHaveLength(1)
  })

  // R6: the gate judges a path's case against the paths the fork point holds.
  describe('a planned path in another case', () => {
    const folds = foldsCase(process.platform)

    it('AC8: goes round with the planned spelling of a file Build left in another case', async () => {
      const h = harness({ trees: [{ committed: ['src/Retry.ts'] }, {}] })
      expect(await carryOut(start, h.deps)).toBe('review')
      const second = h.checkpoints().find((c) => c.stage === 'build' && c.attempt === 2)
      expect(second).toMatchObject({ failing_report_id: 'files_gate' })
      const report = readFileSync(join(RUN_DIR(h.home), 'files-gate-report.md'), 'utf8')
      expect(report).toContain(folds ? '`src/Retry.ts` → `src/retry.ts`' : 'not in the plan')
    })

    it('AC8: passes a change to a file the fork point holds in another case than listed', async () => {
      const h = harness({
        initial: { committed: ['src/retry.ts'] },
        forkPaths: ['src/retry.ts'],
      })
      h.artifacts.push({
        id: 'plan-1',
        kind: 'plan',
        phase_id: 'plan-phase',
        body_md: '1. Backoff',
        uri: null,
        data: {
          summary: 's',
          confidence: 'high',
          steps: [{ title: 'b', requirements: ['R1'], files: ['src/Retry.ts'] }],
          checks: [],
        },
      })
      await carryOut(resumeAt(checkpoint('tests', 1), ['src/Retry.ts']), h.deps)
      expect(h.sent.find((e) => e.tool === 'files_gate')).toMatchObject({
        status: folds ? 'ok' : 'error',
      })
    })
  })

  describe('an approved migration the build changed', () => {
    const M = 'server/src/db/migrations/004_x.ts'
    const APPROVED = 'export const x = 1\n'
    const atTests = (attempt: number) =>
      ({
        ...resume(checkpoint('tests', attempt), INTERRUPTED, []),
        approved_migrations: [{ path: M, content: APPROVED }],
      }) as Extract<Work, { kind: 'resume' }>
    const withGit = (h: ReturnType<typeof harness>, head: string | null) => {
      Object.assign(h.deps.git, { fileAtHead: async () => head })
      return h.deps
    }
    const writeWorktreeFile = (h: ReturnType<typeof harness>, content: string) => {
      const file = join(h.home, 'worktrees', RUN.id, M)
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, content)
    }

    it('AC19: skips the test command, names the path in the report and goes back to Build', async () => {
      const h = withPlan(harness({ initial: { uncommitted: [M] } }))
      writeWorktreeFile(h, 'export const x = 2\n')
      await carryOut(atTests(1), withGit(h, null))
      expect(h.testRuns).toHaveLength(0)
      const report = readFileSync(join(RUN_DIR(h.home), 'files-gate-report.md'), 'utf8')
      expect(report).toContain(
        `\`${M}\` – a migration that differs from the one the owner approved`,
      )
      expect(h.calls).toContain('start build-2')
    })
    it('AC19: blocks the run at tests on attempt 3 instead of ending it', async () => {
      const h = withPlan(harness({ initial: { uncommitted: [M] } }))
      writeWorktreeFile(h, 'export const x = 2\n')
      expect(await carryOut(atTests(3), withGit(h, null))).toBe('released')
      expect(h.runEnd()).toBeUndefined()
      expect(h.testRuns).toHaveLength(0)
    })
    it('hands every Build session the approved content, a restarted one included', async () => {
      const h = withPlan(harness({ initial: { uncommitted: [M] } }))
      writeWorktreeFile(h, 'export const x = 2\n')
      await carryOut(atTests(1), withGit(h, null))
      expect(h.handoffs['build-2']).toContain(
        `<approved_migration path="${M}">\n\`\`\`\n${APPROVED}\`\`\`\n</approved_migration>`,
      )
    })
    it('lets the tests run when the file holds the approved content', async () => {
      const h = withPlan(harness({ initial: { uncommitted: [M] } }))
      writeWorktreeFile(h, 'export const x = 1\r\n')
      expect(await carryOut(atTests(1), withGit(h, null))).toBe('review')
      expect(h.testRuns).toHaveLength(1)
    })
  })

  it('AC13: a Build resumed after a refusal is handed the report file, with no git command', async () => {
    const h = withPlan(harness({ acts: { 'build-2': ['paused'] } }))
    mkdirSync(RUN_DIR(h.home), { recursive: true })
    writeFileSync(join(RUN_DIR(h.home), 'files-gate-report.md'), 'REPORT-TEXT-FROM-FILE')
    expect(await carryOut(resumeAt(gateFailure(2)), h.deps)).toBe('released')
    expect(h.handoffs['build-2']).toContain('REPORT-TEXT-FROM-FILE')
    expect(h.changed()).toBe(0)
  })

  it('AC13: with the report file missing, the handoff tells the builder to check its files', async () => {
    const h = withPlan(harness({ acts: { 'build-2': ['paused'] } }))
    await carryOut(resumeAt(gateFailure(2)), h.deps)
    expect(h.handoffs['build-2']).toContain("only the plan's files")
  })

  it('AC13: a run resumed at the tests stage runs the gate again', async () => {
    const h = withPlan(harness({ initial: EXTRA, trees: [{}] }))
    expect(await carryOut(resumeAt(checkpoint('tests', 1)), h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start build-2',
      'start verify-2',
    ])
    expect(h.handoffs['build-2']).toContain('src/extra.ts')
    expect(h.testRuns).toHaveLength(1)
  })

  it('AC14: a failing git command blocks at the tests stage, and Resume runs the gate again', async () => {
    const h = withPlan(harness({ changedFails: [1] }))
    expect(await carryOut(resumeAt(checkpoint('tests', 1)), h.deps)).toBe('released')
    expect(h.testRuns).toHaveLength(0)
    expect(h.of('error').at(-1)).toMatchObject({
      payload: {
        blocks: true,
        cause: 'step_failed',
        stage: 'tests',
        command: 'git -C wt merge-base HEAD origin/main',
      },
    })
    expect(h.runEnd()).toBeUndefined()
    expect(await carryOut(resumeAt(checkpoint('tests', 1)), h.deps)).toBe('review')
    expect(h.testRuns).toHaveLength(1)
  })

  it.each(['allowed-files.json', 'approved-migrations.json', 'excluded-paths.json'])(
    'AC10: a malformed %s fails a run resumed at the tests stage, and the test command does not run',
    async (name) => {
      const h = withPlan(harness({}))
      mkdirSync(RUN_DIR(h.home), { recursive: true })
      writeFileSync(join(RUN_DIR(h.home), name), 'not json')
      expect(await carryOut(resumeAt(checkpoint('tests', 1), []), h.deps)).toBe('failed')
      expect(h.runEnd()).toMatchObject({
        payload: { outcome: 'failed', reason: expect.stringContaining(name) },
      })
      expect(h.testRuns).toHaveLength(0)
    },
  )

  const many = Array.from({ length: 22 }, (_, i) => `p${String(i).padStart(2, '0')}.ts`)
  const gateBlock = (h: ReturnType<typeof harness>) =>
    h
      .of('error')
      .map(
        (e) =>
          e.payload as {
            blocks?: boolean
            cause?: string
            stage?: string
            command?: string
            output?: string
          },
      )
      .filter((p) => p.blocks === true)
  it('AC7: blocks the run on the third refusal, naming up to 20 paths and an instruction', async () => {
    const h = harness({ trees: [EXTRA, EXTRA, { committed: many }] })
    expect(await carryOut(start, h.deps)).toBe('released')
    expect(h.calls.filter((c) => c.startsWith('start build'))).toHaveLength(3)
    expect(h.runEnd()).toBeUndefined()
    expect(h.testRuns).toHaveLength(0)
    const blocks = gateBlock(h)
    expect(blocks).toHaveLength(1)
    const block = blocks[0]
    expect(block).toMatchObject({ cause: 'step_failed', stage: 'tests', command: 'files gate' })
    const lines = (block?.output ?? '').split('\n')
    expect(lines[0]).toBe('the build changed files the run does not allow, on attempt 3')
    expect(lines[1]).toBe('p00.ts – not in the plan (committed)')
    expect(lines).toContain('and 2 more')
    expect(lines.filter((l) => l.endsWith('(committed)'))).toHaveLength(20)
    expect(block?.output).toContain('Allow files')
    expect(block?.output).not.toContain('made no commit')
    expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 3 })
    expect(readFileSync(join(RUN_DIR(h.home), 'files-gate-report.md'), 'utf8')).toContain('p21.ts')
  })

  it('AC7: the same holds on attempt 4', async () => {
    const h = withPlan(harness({ initial: EXTRA }))
    expect(await carryOut(resumeAt(checkpoint('tests', 4)), h.deps)).toBe('released')
    expect(h.runEnd()).toBeUndefined()
    expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 4 })
    expect(gateBlock(h)[0]?.output?.split('\n')[0]).toBe(
      'the build changed files the run does not allow, on attempt 4',
    )
  })

  it('AC7: on the no-commit path an uncommitted path blocks, and the instruction warns', async () => {
    const h = withPlan(harness({ commits: [0], initial: { uncommitted: ['secret.txt'] } }))
    expect(await carryOut(resumeAt(checkpoint('tests', 3)), h.deps)).toBe('released')
    expect(h.runEnd()).toBeUndefined()
    expect(h.testRuns).toHaveLength(0)
    const output = gateBlock(h)[0]?.output ?? ''
    expect(output.split('\n')[0]).toBe(
      'the build changed files the run does not allow, on attempt 3',
    )
    expect(output).toContain('secret.txt – not in the plan (uncommitted)')
    expect(output).toContain('Allow files')
    expect(output).toContain('made no commit')
    expect(output).toContain('Resume ends the run failed')
  })

  it('AC7: a Resume on the no-commit path with the gate passing still ends the run failed', async () => {
    const h = withPlan(harness({ commits: [0] }))
    expect(await carryOut(resumeAt(checkpoint('tests', 3)), h.deps)).toBe('failed')
    expect(h.runEnd()).toMatchObject({
      payload: { reason: 'the build made no commit on attempt 3' },
    })
  })

  it('AC7: on attempt 2 a committing branch still sends Build round with files_gate', async () => {
    const h = withPlan(harness({ initial: EXTRA }))
    await carryOut(resumeAt(checkpoint('tests', 2)), h.deps)
    expect(h.checkpoints().find((c) => c.stage === 'build' && c.attempt === 3)).toMatchObject({
      failing_report_id: 'files_gate',
    })
    expect(gateBlock(h).some((b) => b.output?.includes('on attempt 2'))).toBe(false)
  })

  it('AC5: a resumed claim that allows the path passes the gate and the test command runs', async () => {
    const h = withPlan(harness({ initial: EXTRA }))
    const claim = resumeAt({ ...checkpoint('tests', 3), failing_report_id: 'files_gate' }, [
      'src/extra.ts',
    ])
    expect(await carryOut(claim, h.deps)).toBe('review')
    expect(
      h
        .of('tool_call')
        .filter((e) => e.tool === 'files_gate')
        .at(-1),
    ).toMatchObject({
      status: 'ok',
    })
    expect(h.testRuns).toHaveLength(1)
  })

  it('AC16: sends a files_gate event with the violations, and an ok one when there are none', async () => {
    const h = harness({ trees: [{ committed: ['src/extra.ts'], uncommitted: ['notes.txt'] }, {}] })
    await carryOut(start, h.deps)
    const gates = h.of('tool_call').filter((e) => e.tool === 'files_gate')
    expect(gates).toHaveLength(2)
    expect(gates[0]).toMatchObject({
      agent: 'runner',
      status: 'error',
      target: '2 paths the run does not allow',
      payload: {
        violations: [
          { path: 'src/extra.ts', reason: 'not in the plan', committed: true },
          { path: 'notes.txt', reason: 'not in the plan', committed: false },
        ],
      },
    })
    expect(gates[1]).toMatchObject({
      status: 'ok',
      target: 'every changed path is allowed',
      payload: { violations: [] },
    })
  })

  it('AC16: words one violation in the singular', async () => {
    const h = harness({ trees: [{ committed: ['src/extra.ts'] }, {}] })
    await carryOut(start, h.deps)
    expect(h.of('tool_call').find((e) => e.tool === 'files_gate')).toMatchObject({
      target: '1 path the run does not allow',
    })
  })

  it('AC19: pushes nothing and fails the run when Verify moved HEAD', async () => {
    const h = harness({ verifyHeads: ['def456'] })
    expect(await carryOut(start, h.deps)).toBe('failed')
    expect(h.writes).toEqual([])
    expect(h.gitCalls).not.toContain(`push ${BRANCH}`)
    expect(h.runEnd()).toMatchObject({
      payload: {
        outcome: 'failed',
        reason: 'Verify changed the branch: HEAD is def456, Build ended on abc123',
      },
    })
  })

  it('AC19: pushes as today when HEAD is where the gate left it', async () => {
    const h = harness({ verifyHeads: ['abc123'] })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(h.gitCalls).toContain(`push ${BRANCH}`)
  })

  describe('exclusions', () => {
    it('AC6: a file the runner’s test run wrote is excluded on the next attempt', async () => {
      const h = harness({
        trees: [{}, { uncommitted: ['coverage.txt'] }],
        testWrites: [['coverage.txt']],
        buildHeads: [undefined, 'head-2'],
        verdicts: ['fail', 'pass'],
      })
      expect(await carryOut(start, h.deps)).toBe('review')
      expect(
        JSON.parse(readFileSync(join(RUN_DIR(h.home), 'excluded-paths.json'), 'utf8')),
      ).toEqual(['coverage.txt'])
      expect(h.testRuns).toHaveLength(2)
    })

    it('AC7: before any runner test run, a file the builder’s own test run left is a violation', async () => {
      const h = harness({ trees: [{ uncommitted: ['coverage.txt'] }, {}] })
      expect(await carryOut(start, h.deps)).toBe('review')
      expect(h.handoffs['build-2']).toContain('`coverage.txt` – not in the plan (uncommitted)')
      expect(h.handoffs['build-2']).toContain('delete the file if a command you ran generated it')
    })

    it('records what setup left in the worktree as excluded', async () => {
      const setup = 'npm ci'
      const h = harness({ setupCommand: setup, afterSetup: ['package-lock.json'] })
      const work = {
        kind: 'start',
        run: { ...RUN, project: { ...RUN.project, setup_command: setup } },
      } as Extract<Work, { kind: 'start' }>
      expect(await carryOut(work, h.deps)).toBe('review')
      expect(
        JSON.parse(readFileSync(join(RUN_DIR(h.home), 'excluded-paths.json'), 'utf8')),
      ).toEqual(['package-lock.json'])
    })
  })
})

const START_FAILURE = new StartFailure('/missing/claude', 'spawn /missing/claude ENOENT')

describe('a process that fails to start', () => {
  it('AC11: blocks the run as step_failed and keeps the worktree', async () => {
    const h = harness({ startThrows: START_FAILURE })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    const errors = h.of('error')
    expect(errors.at(-1)).toMatchObject({
      payload: {
        blocks: true,
        cause: 'step_failed',
        stage: 'plan',
        command: '/missing/claude',
        output: 'spawn /missing/claude ENOENT',
      },
    })
    expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'plan' })
    expect(h.sent.findIndex((e) => e.type === 'checkpoint')).toBeLessThan(
      h.sent.findIndex((e) => e.type === 'error'),
    )
    expect(h.runEnd()).toBeUndefined()
    expect(h.gitCalls).not.toContain('remove')
  })

  it('AC11: a process of an untested version blocks the run with the check’s command and output', async () => {
    const failure = new StartFailure(VERSION_CHECK_COMMAND, untestedVersionOutput('2.2.0'))
    const h = harness({ startThrows: failure })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: {
        blocks: true,
        cause: 'step_failed',
        command: VERSION_CHECK_COMMAND,
        output: failure.output,
      },
    })
    expect(h.runEnd()).toBeUndefined()
    expect(h.gitCalls).not.toContain('remove')
  })

  it('AC13: a plain error still ends the run failed', async () => {
    const h = harness({ startThrows: new Error('boom') })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('failed')
    expect(h.runEnd()).toMatchObject({ payload: { outcome: 'failed', reason: 'boom' } })
  })

  it('AC15: Resume resumes the session the failed start was given, then restarts it if gone', async () => {
    const first = harness({ startThrows: START_FAILURE })
    await carryOut(START as Extract<Work, { kind: 'start' }>, first.deps)
    const blocked = first.checkpoints().at(-1)!
    expect(blocked.phase_id).not.toBeNull()
    expect(blocked.session?.id).toBeDefined()

    const again = withPlan(harness({ acts: { 'plan-1': ['gone', 'ok'] }, hasMessages: false }))
    const work = resume(blocked, INTERRUPTED, [])
    await carryOut(work as Extract<Work, { kind: 'resume' }>, again.deps)
    expect(again.calls.some((c) => c.startsWith('resume plan-1'))).toBe(true)
    expect(again.calls).toContain('restart plan-1')
    expect(again.restarts).toHaveLength(1)
    expect(again.restarts[0]?.phaseId).toBe(blocked.phase_id)
    expect(again.restarts[0]?.handoff).toContain('phase="plan" attempt="1"')
    expect(
      again.sent.some(
        (e) => e.type === 'run_end' && (e.payload as { outcome?: string }).outcome === 'failed',
      ),
    ).toBe(false)
  })
})

describe('a Plan-stage resume refreshes the base first', () => {
  const SETUP = 'npm ci'
  const WITH_SETUP: RunWork = { ...RUN, project: { ...RUN.project, setup_command: SETUP } }
  const claim = (
    message: string | null,
    run: RunWork = WITH_SETUP,
    cp = checkpoint('plan', 1, 'plan-phase'),
  ) => ({ ...resume(cp, message), run }) as Extract<Work, { kind: 'resume' }>
  const seed = (h: ReturnType<typeof harness>, files: Record<string, string>) => {
    mkdirSync(RUN_DIR(h.home), { recursive: true })
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(RUN_DIR(h.home), name), text)
  }
  const file = (h: ReturnType<typeof harness>, name: string) => join(RUN_DIR(h.home), name)
  const NOTE_FOR_B = (h: ReturnType<typeof harness>) =>
    h.calls.find((c) => c.startsWith('resume plan-1'))!
  const answerEvents = (h: ReturnType<typeof harness>) =>
    h.of('tool_call').filter((e) => e.tool === 'saved_answer')

  const MOVE = { head: 'def456', commits: 3, paths: ['a.ts', 'b.ts'] }

  it.each<[string, string | null, boolean]>([
    ['words at the gate', 'Split step 2.', true],
    ['Approve plan', null, false],
    ['an answer to the planner’s own question', 'The owner answered your question:\n\nBlue', true],
    ['Resume after a block', INTERRUPTED, true],
  ])(
    'AC1, AC2: %s fetches, fast-forwards and sets up once, before any phase',
    async (_n, message, planner) => {
      const h = withPlan(harness({ setupCommand: SETUP, moveTo: MOVE }))
      await carryOut(claim(message), h.deps)
      // The tests stage fetches and sets up again later; the refresh is what comes before any phase.
      const refresh = h.order.slice(0, h.order.indexOf('phase'))
      expect(refresh).toEqual(['fetch', 'undo', 'ff', 'setup'])
      expect(h.order.filter((o) => o === 'ff')).toHaveLength(1)
      expect(h.calls.some((c) => c.startsWith('resume plan'))).toBe(planner)
      if (!planner) expect(h.calls.slice(0, 2)).toEqual(['end plan-1 ok', 'start build-1'])
    },
  )

  // The tests stage fetches by itself (R5), and so does a resumed Build, to tell it when the
  // base moved (AIDP-14, R9); only the refresh fast-forwards.
  it.each<[string, Checkpoint, RunWork, string]>([
    ['Build', checkpoint('build', 1, 'build-phase'), WITH_SETUP, 'fetch'],
    ['tests', checkpoint('tests', 1), WITH_SETUP, 'fetch'],
    ['Verify', checkpoint('verify', 1, 'verify-phase'), WITH_SETUP, 'phase'],
    [
      'a kept plan',
      checkpoint('plan', 1),
      { ...WITH_SETUP, kept_plan: { artifact_id: 'plan-1', from_run: 1 } },
      'phase',
    ],
  ])('AC3: a resume in %s does no refresh', async (_n, cp, run, first) => {
    const h = withPlan(harness({ setupCommand: SETUP, moveTo: MOVE }))
    await carryOut(claim(INTERRUPTED, run, cp), h.deps)
    expect(h.order).not.toContain('ff')
    expect(h.order[0]).toBe(first)
  })

  it('AC3: a Build resume gets its message unchanged and writes no plan-base.txt', async () => {
    const h = withPlan(harness({ moveTo: MOVE }))
    await carryOut(claim('Blue', RUN, checkpoint('build', 1, 'build-phase')), h.deps)
    expect(h.calls[0]).toBe('resume build-1: Blue')
    expect(existsSync(file(h, 'plan-base.txt'))).toBe(false)
  })

  it.each<[string, Script, string]>([
    ['the fetch', { fails: 'fetch' }, 'git fetch origin main'],
    ['the fast-forward', { fails: 'ff' }, 'git merge --ff-only origin/main'],
    ['a linked project’s checkout', { fails: 'link' }, 'git -C /chr fetch origin main'],
  ])('AC6, AC9: %s failing blocks the run at plan, with no phase', async (_n, script, command) => {
    const h = withPlan(harness(script))
    const run: RunWork = {
      ...RUN,
      links: [
        {
          key: 'CHR',
          name: 'c',
          note: '',
          repo_path: '/chr',
          github_repo: 'o/c',
          base_branch: 'main',
        },
      ],
    }
    expect(await carryOut(claim('Go', run), h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: { blocks: true, cause: 'step_failed', stage: 'plan', command },
    })
    expect(h.checkpoints().at(-1)?.stage).toBe('plan')
    expect(h.order).not.toContain('phase')
  })

  it('AC7: remakes the checkouts from the current links, not restoring the stale one', async () => {
    const h = withPlan(harness({ confidence: ['medium'] }))
    const link = (key: string) => ({
      key,
      name: key,
      note: 'n',
      repo_path: `/${key.toLowerCase()}`,
      github_repo: `o/${key}`,
      base_branch: 'main',
    })
    const path = join(h.home, 'worktrees', `${RUN.id}-linked`)
    seed(h, { 'linked.json': JSON.stringify([{ ...link('ZLC'), path: join(path, 'ZLC') }]) })
    const run: RunWork = { ...RUN, links: [link('CHR'), link('ZLR')] }
    // No session: the planner starts, and its handoff names the checkouts.
    const work = claim('Go', run, checkpoint('plan', 1))
    expect(await carryOut(work, h.deps)).toBe('released')
    expect(h.gitCalls).toContain(`linked /chr main ${join(path, 'CHR')}`)
    expect(h.gitCalls).toContain(`linked /zlr main ${join(path, 'ZLR')}`)
    expect(h.gitCalls.filter((c) => c.startsWith('linked /zlc'))).toEqual([])
    const listed = JSON.parse(readFileSync(file(h, 'linked.json'), 'utf8')) as { key: string }[]
    expect(listed.map((c) => c.key)).toEqual(['CHR', 'ZLR'])
    expect(h.handoffs['plan-1']).toContain('CHR')
    expect(h.handoffs['plan-1']).toContain('ZLR')
    expect(h.handoffs['plan-1']).not.toContain('ZLC')
  })

  it('AC8: a run with no linked.json gets its link checked out and listed', async () => {
    const h = withPlan(harness({ confidence: ['medium'] }))
    const run: RunWork = {
      ...RUN,
      links: [
        {
          key: 'CHR',
          name: 'c',
          note: '',
          repo_path: '/chr',
          github_repo: 'o/c',
          base_branch: 'main',
        },
      ],
    }
    await carryOut(claim('Go', run), h.deps)
    expect(h.gitCalls.some((c) => c.startsWith('linked /chr'))).toBe(true)
    expect(readFileSync(file(h, 'linked.json'), 'utf8')).toContain('"CHR"')
  })

  it('AC10: runs setup once as a tool_call and records what it left as excluded', async () => {
    const h = withPlan(harness({ setupCommand: SETUP, afterSetup: ['package-lock.json'] }))
    await carryOut(claim('Go'), h.deps)
    expect(h.of('tool_call').filter((e) => e.tool === 'setup_command')).toHaveLength(1)
    expect(JSON.parse(readFileSync(file(h, 'excluded-paths.json'), 'utf8'))).toEqual([
      'package-lock.json',
    ])
  })

  it('AC10: a project without setup gets an empty excluded list', async () => {
    const h = withPlan(harness({}))
    seed(h, { 'excluded-paths.json': '["old"]' })
    await carryOut(claim('Go', RUN), h.deps)
    expect(JSON.parse(readFileSync(file(h, 'excluded-paths.json'), 'utf8'))).toEqual([])
  })

  it('AC10: a failing setup blocks at plan with no phase', async () => {
    const h = withPlan(harness({ setupCommand: SETUP, setupExits: [1] }))
    expect(await carryOut(claim('Go'), h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: { cause: 'step_failed', stage: 'plan', command: SETUP },
    })
    expect(h.order).not.toContain('phase')
  })

  describe('the base-moved note', () => {
    it.each<[string, Record<string, string>]>([
      ['plan-base.txt names the old commit', { 'plan-base.txt': 'abc123' }],
      ['a run paused before the file existed', {}],
    ])('AC11: %s: the session gets the note, then the message', async (_n, files) => {
      const h = withPlan(harness({ moveTo: MOVE }))
      seed(h, files)
      await carryOut(claim('Split step 2.', RUN), h.deps)
      const message = h.calls.find((c) => c.startsWith('resume plan-1'))!
      expect(message).toContain('abc123')
      expect(message).toContain('def456')
      expect(message).toContain('3 commits')
      expect(message).toContain('a.ts\nb.ts')
      expect(message.endsWith('\n\nSplit step 2.')).toBe(true)
      expect(readFileSync(file(h, 'plan-base.txt'), 'utf8')).toBe('def456')
    })

    it('AC13: with the base unmoved the message is exactly the incoming one', async () => {
      const h = withPlan(harness({}))
      seed(h, { 'plan-base.txt': 'abc123' })
      await carryOut(claim('Split step 2.', RUN), h.deps)
      expect(h.calls[0]).toBe('resume plan-1: Split step 2.')
    })

    it.each<[string, Record<string, string>]>([
      ['with plan-base.txt naming A', { 'plan-base.txt': 'abc123' }],
      ['with no plan-base.txt', {}],
    ])(
      'AC14: a refresh that moved HEAD and blocked still gives the note next time, %s',
      async (_n, files) => {
        const h = withPlan(harness({ setupCommand: SETUP, setupExits: [1, 0], moveTo: MOVE }))
        seed(h, files)
        expect(await carryOut(claim('Split step 2.'), h.deps)).toBe('released')
        expect(h.order).not.toContain('phase')
        expect(await carryOut(claim('Split step 2.'), h.deps)).toBe('review')
        const message = NOTE_FOR_B(h)
        expect(message).toContain('abc123')
        expect(message).toContain('def456')
        expect(message.endsWith('\n\nSplit step 2.')).toBe(true)
      },
    )

    it('AC15: Approve plan with a moved base refreshes, then starts Build with no planner resume', async () => {
      const h = withPlan(harness({ moveTo: MOVE }))
      await carryOut(claim(null, RUN), h.deps)
      expect(h.order[0]).toBe('fetch')
      expect(h.calls.some((c) => c.startsWith('resume'))).toBe(false)
      expect(h.handoffs['build-1']).toContain('<plan>')
    })
  })

  describe('the saved answer', () => {
    const SAVED_WORDS = JSON.stringify({ kind: 'words', text: 'Split step 2.' })
    const WORDS_TARGET = "delivered the owner's answer kept from before the block"
    const APPROVAL_TARGET = 'went on to Build on the Approve plan kept from before the block'

    it('AC16: the planner gets the saved words in place of the nudge, announced, and the file goes', async () => {
      const h = withPlan(harness({}))
      seed(h, { 'pending-answer.json': SAVED_WORDS })
      await carryOut(claim(INTERRUPTED, RUN), h.deps)
      expect(h.calls[0]).toBe('resume plan-1: Split step 2.')
      expect(answerEvents(h)).toHaveLength(1)
      expect(answerEvents(h)[0]).toMatchObject({
        target: WORDS_TARGET,
        status: 'ok',
        agent: 'runner',
      })
      expect(existsSync(file(h, 'pending-answer.json'))).toBe(false)
    })

    it('AC17: saved approval goes to Build; the file goes once the build checkpoint is sent', async () => {
      const h = withPlan(harness({}))
      seed(h, { 'pending-answer.json': JSON.stringify({ kind: 'approved' }) })
      let atBuildCheckpoint: boolean | undefined
      const send = h.deps.sink.send.bind(h.deps.sink)
      h.deps.sink.send = async (events) => {
        const result = await send(events)
        if (
          atBuildCheckpoint === undefined &&
          events.some(
            (e) => e.type === 'checkpoint' && (e.payload as { stage?: string }).stage === 'build',
          )
        )
          atBuildCheckpoint = existsSync(file(h, 'pending-answer.json'))
        return result
      }
      await carryOut(claim(INTERRUPTED, RUN), h.deps)
      expect(h.calls.some((c) => c.startsWith('resume'))).toBe(false)
      expect(h.calls.slice(0, 2)).toEqual(['end plan-1 ok', 'start build-1'])
      expect(answerEvents(h)[0]).toMatchObject({ target: APPROVAL_TARGET })
      // The file was still there when the checkpoint was sent, and gone afterwards.
      expect(atBuildCheckpoint).toBe(true)
      expect(existsSync(file(h, 'pending-answer.json'))).toBe(false)
    })

    it('AC18: words are cleared after a normal return, and a shutdown-stopped process gives a plain nudge next', async () => {
      const done = withPlan(harness({}))
      await carryOut(claim('Split step 2.', RUN), done.deps)
      expect(existsSync(file(done, 'pending-answer.json'))).toBe(false)

      const h = withPlan(harness({ acts: { 'plan-1': ['shutdown'] } }))
      expect(await carryOut(claim('Split step 2.', RUN), h.deps)).toBe('released')
      expect(existsSync(file(h, 'pending-answer.json'))).toBe(false)
      const again = withPlan(harness({}))
      seed(again, {})
      await carryOut(claim(INTERRUPTED, RUN), again.deps)
      expect(again.calls[0]).toBe(`resume plan-1: ${INTERRUPTED}`)
      expect(answerEvents(again)).toEqual([])
    })

    it('AC19: a process that fails to start leaves the answer in the file', async () => {
      const h = withPlan(harness({ phaseThrows: true }))
      await carryOut(claim('Split step 2.', RUN), h.deps)
      expect(JSON.parse(readFileSync(file(h, 'pending-answer.json'), 'utf8'))).toEqual({
        kind: 'words',
        text: 'Split step 2.',
      })
    })

    it('AC14: a process that fails to start with the typed error leaves the answer too', async () => {
      const h = withPlan(harness({ phaseThrows: START_FAILURE }))
      await carryOut(claim('Split step 2.', RUN), h.deps)
      expect(JSON.parse(readFileSync(file(h, 'pending-answer.json'), 'utf8'))).toEqual({
        kind: 'words',
        text: 'Split step 2.',
      })
    })

    it('AC16: a blocked refresh keeps the answer, and the next Resume delivers it', async () => {
      const h = withPlan(harness({ setupCommand: SETUP, setupExits: [1, 0] }))
      await carryOut(claim('Split step 2.'), h.deps)
      expect(existsSync(file(h, 'pending-answer.json'))).toBe(true)
      await carryOut(claim(INTERRUPTED), h.deps)
      expect(h.calls[0]).toBe('resume plan-1: Split step 2.')
    })

    it('AC20: a message other than the nudge is delivered, not the saved one', async () => {
      const h = withPlan(harness({ fails: 'ff' }))
      seed(h, { 'pending-answer.json': SAVED_WORDS })
      await carryOut(claim('Something else.', RUN), h.deps)
      expect(JSON.parse(readFileSync(file(h, 'pending-answer.json'), 'utf8'))).toEqual({
        kind: 'words',
        text: 'Something else.',
      })
      const ok = withPlan(harness({}))
      seed(ok, { 'pending-answer.json': SAVED_WORDS })
      await carryOut(claim('Something else.', RUN), ok.deps)
      expect(ok.calls[0]).toBe('resume plan-1: Something else.')
      expect(answerEvents(ok)).toEqual([])
    })

    it('AC21: a nudge with nothing saved reaches the planner as the nudge, after any note', async () => {
      const h = withPlan(harness({ moveTo: MOVE }))
      seed(h, { 'plan-base.txt': 'abc123' })
      await carryOut(claim(INTERRUPTED, RUN), h.deps)
      expect(h.calls[0]!.endsWith(`\n\n${INTERRUPTED}`)).toBe(true)
      expect(answerEvents(h)).toEqual([])
    })
  })
})

// The tests stage runs on the base as it stands (AIDP-54).
describe('the tests stage on the current base', () => {
  const SETUP = 'npm ci'
  const WITH_SETUP: RunWork = { ...RUN, project: { ...RUN.project, setup_command: SETUP } }
  const dir = (h: ReturnType<typeof harness>) => RUN_DIR(h.home)
  const seed = (h: ReturnType<typeof harness>, files: Record<string, string>) => {
    mkdirSync(dir(h), { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir(h), name), text)
  }
  const text = (h: ReturnType<typeof harness>, name: string) =>
    readFileSync(join(dir(h), name), 'utf8')
  const has = (h: ReturnType<typeof harness>, name: string) => existsSync(join(dir(h), name))
  const at = (
    stage: Checkpoint['stage'],
    attempt: number,
    run: RunWork = RUN,
    phase?: string,
  ): Extract<Work, { kind: 'resume' }> =>
    ({ ...resume(checkpoint(stage, attempt, phase), INTERRUPTED), run }) as Extract<
      Work,
      { kind: 'resume' }
    >
  /** What happened before the first phase call of the tests stage's own round. */
  const beforePhase = (h: ReturnType<typeof harness>) => h.order.slice(0, h.order.indexOf('phase'))
  const events = (h: ReturnType<typeof harness>, tool: string) =>
    h.of('tool_call').filter((e) => e.tool === tool)
  const MOVED = { fetchTo: [ORIGIN] }

  interface SetupRow {
    name: string
    seed: string | null
    script: Script
    withSetup: boolean
    order: string[]
  }
  const SETUP_ROWS: SetupRow[] = [
    {
      name: 'equal to the merge-base, base not moved',
      seed: FORK,
      script: {},
      withSetup: true,
      order: ['fetch', 'gate'],
    },
    {
      name: 'different from it (the builder rebased), base not moved',
      seed: 'other',
      script: {},
      withSetup: true,
      order: ['fetch', 'undo', 'setup', 'gate'],
    },
    {
      name: 'missing, base not moved',
      seed: null,
      script: {},
      withSetup: true,
      order: ['fetch', 'undo', 'setup', 'gate'],
    },
    {
      name: 'different from it, base moved since the builder’s rebase',
      seed: 'other',
      script: MOVED,
      withSetup: true,
      order: ['fetch', 'undo', 'gate', 'undo', 'rebase', 'setup'],
    },
    {
      name: 'missing, and the project has no setup command',
      seed: null,
      script: {},
      withSetup: false,
      order: ['fetch', 'gate'],
    },
  ]
  it.each(SETUP_ROWS)('AC2: setup-base.txt $name', async (row) => {
    const h = withPlan(harness({ setupCommand: SETUP, ...row.script }))
    if (row.seed !== null) seed(h, { 'setup-base.txt': row.seed })
    await carryOut(at('tests', 1, row.withSetup ? WITH_SETUP : RUN), h.deps)
    expect(beforePhase(h)).toEqual(row.order)
    expect(h.testRuns).toHaveLength(1)
  })

  it('AC8, AC14: rebases a base that gained commits, sets up on it, and records what it tested', async () => {
    const h = withPlan(
      harness({ setupCommand: SETUP, afterSetup: ['package-lock.json'], ...MOVED }),
    )
    seed(h, { 'setup-base.txt': FORK })
    await carryOut(at('tests', 1, WITH_SETUP), h.deps)
    expect(beforePhase(h)).toEqual(['fetch', 'gate', 'undo', 'rebase', 'setup'])
    expect(text(h, 'gate-head.txt')).toBe('rebased-1')
    expect(text(h, 'tested-base.txt')).toBe(ORIGIN)
    expect(text(h, 'setup-base.txt')).toBe(ORIGIN)
    expect(JSON.parse(text(h, 'excluded-paths.json'))).toEqual(['package-lock.json'])
    expect(events(h, 'base_rebase')).toHaveLength(1)
    expect(events(h, 'base_rebase')[0]).toMatchObject({
      agent: 'runner',
      status: 'ok',
      target: `rebased onto ${ORIGIN}, 3 commits later`,
      payload: { from: FORK, to: ORIGIN, commits: 3, paths: ['a.ts'] },
    })
    expect(h.testRuns).toEqual(['npm test'])
  })

  it('AC9: an unmoved base is fetched and nothing else is done', async () => {
    const h = withPlan(harness({ setupCommand: SETUP }))
    seed(h, { 'setup-base.txt': FORK })
    await carryOut(at('tests', 1, WITH_SETUP), h.deps)
    expect(beforePhase(h)).toEqual(['fetch', 'gate'])
    expect(events(h, 'base_rebase')).toEqual([])
    expect(text(h, 'tested-base.txt')).toBe(FORK)
  })

  it('AC3: a branch the owner rebased by hand after the attempt-3 block is set up before the gate', async () => {
    const h = withPlan(harness({ setupCommand: SETUP, afterSetup: ['package-lock.json'] }))
    seed(h, { 'excluded-paths.json': '[]' })
    await carryOut(at('tests', 3, WITH_SETUP), h.deps)
    expect(beforePhase(h)).toEqual(['fetch', 'undo', 'setup', 'gate'])
    expect(JSON.parse(text(h, 'excluded-paths.json'))).toEqual(['package-lock.json'])
    expect(h.testRuns).toHaveLength(1)
  })

  it('AC4: a setup that fails after the rebase blocks at tests, and Resume undoes its leftovers first', async () => {
    const h = withPlan(
      harness({ setupCommand: SETUP, setupExits: [1, 0], afterSetup: ['lock.json'], ...MOVED }),
    )
    seed(h, { 'setup-base.txt': FORK })
    expect(await carryOut(at('tests', 1, WITH_SETUP), h.deps)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'tests',
      command: SETUP,
    })
    expect(text(h, 'setup-base.txt')).toBe(FORK)
    expect(h.testRuns).toEqual([])

    h.order.length = 0
    await carryOut(at('tests', 1, WITH_SETUP), h.deps)
    expect(beforePhase(h)).toEqual(['fetch', 'undo', 'setup', 'gate'])
    expect(events(h, 'files_gate').at(-1)).toMatchObject({
      status: 'ok',
      payload: { violations: [] },
    })
    expect(h.testRuns).toEqual(['npm test'])
    expect(text(h, 'setup-base.txt')).toBe(ORIGIN)
  })

  it('AC7: only the builder’s uncommitted paths are named when the runner rebases', async () => {
    const h = withPlan(
      harness({
        ...MOVED,
        initial: { uncommitted: ['src/retry.ts', 'lock.json'] },
      }),
    )
    seed(h, { 'excluded-paths.json': '["lock.json"]' })
    await carryOut(at('tests', 1), h.deps)
    expect(events(h, 'undo_uncommitted')).toHaveLength(1)
    expect(events(h, 'undo_uncommitted')[0]).toMatchObject({
      target: 'undid 1 paths the build left uncommitted',
      payload: { paths: ['src/retry.ts'] },
    })
  })

  it('AC7: no undo_uncommitted event when only the runner’s own paths are uncommitted', async () => {
    const h = withPlan(harness({ ...MOVED, initial: { uncommitted: ['lock.json'] } }))
    seed(h, { 'excluded-paths.json': '["lock.json"]' })
    await carryOut(at('tests', 1), h.deps)
    expect(h.order).toContain('undo')
    expect(events(h, 'undo_uncommitted')).toEqual([])
  })

  interface UndoRow {
    name: string
    uncommitted: string[]
    excluded: string[]
    undone: string[]
  }
  const UNDO_ROWS: UndoRow[] = [
    {
      name: 'an allowed edit and an excluded path',
      uncommitted: ['src/retry.ts', 'lock.json'],
      excluded: ['lock.json'],
      undone: ['src/retry.ts'],
    },
    {
      name: 'only excluded paths',
      uncommitted: ['lock.json'],
      excluded: ['lock.json'],
      undone: [],
    },
    { name: 'nothing uncommitted', uncommitted: [], excluded: [], undone: [] },
  ]
  it.each(UNDO_ROWS)('AC2, AC3: undoes only the builder’s paths first: $name', async (row) => {
    const h = withPlan(
      harness({ initial: { uncommitted: row.uncommitted }, testWrites: [['made.txt']] }),
    )
    seed(h, { 'excluded-paths.json': JSON.stringify(row.excluded), 'undone-paths.json': '["old"]' })
    await carryOut(at('tests', 1), h.deps)
    expect(h.testSaw[0]).toEqual(row.uncommitted.filter((p) => row.excluded.includes(p)))
    expect(events(h, 'undo_uncommitted')).toHaveLength(row.undone.length === 0 ? 0 : 1)
    if (row.undone.length > 0)
      expect(events(h, 'undo_uncommitted')[0]).toMatchObject({
        status: 'ok',
        target: `undid ${row.undone.length} paths the build left uncommitted`,
        payload: { paths: row.undone },
      })
    // The record is emptied when Build ends, not here: the earlier path stays (R6).
    expect(JSON.parse(text(h, 'undone-paths.json'))).toEqual(['old', ...row.undone].sort())
    expect(h.order).not.toContain('setup')
    expect(JSON.parse(text(h, 'excluded-paths.json'))).toEqual([...row.excluded, 'made.txt'])
  })

  it('AC4: a Verify resumed with no test output undoes the builder’s edit before the tests', async () => {
    const h = withPlan(harness({ initial: { uncommitted: ['src/retry.ts'] } }))
    await carryOut(at('verify', 1), h.deps)
    expect(h.testSaw[0]).toEqual([])
    expect(events(h, 'undo_uncommitted')).toHaveLength(1)
    expect(JSON.parse(text(h, 'undone-paths.json'))).toEqual(['src/retry.ts'])
    expect(h.handoffs['verify-1']).toContain('Before the test command ran')
    expect(h.handoffs['verify-1']).toContain('src/retry.ts')
  })

  // AIDP-265 AC9: the Verify handoff's own test run is never judged once the daemon stops.
  it('AC9: blocks a Verify resumed with no test output, ending nothing, when the daemon stops during its tests', async () => {
    const h = withPlan(harness({ testResults: [{ exitCode: 1 }], stopDuringTests: true }))
    expect(await carryOut(at('verify', 1), h.deps)).toBe('released')
    const blocking = h.of('error').filter((e) => (e.payload as { blocks?: boolean }).blocks)
    expect(blocking.map((e) => e.payload)).toEqual([
      expect.objectContaining({ cause: 'runner_stopped' }),
    ])
    expect(h.calls.filter((c) => c.startsWith('end verify'))).toEqual([])
    expect(h.calls.filter((c) => c.startsWith('start build-2'))).toEqual([])
  })

  interface NoCommitRow {
    name: string
    seed: string
    script: Script
  }
  const NO_COMMIT_ROWS: NoCommitRow[] = [
    { name: 'setup owed', seed: 'other', script: {} },
    { name: 'a rebase owed', seed: FORK, script: MOVED },
    { name: 'neither owed', seed: FORK, script: {} },
  ]
  it.each(NO_COMMIT_ROWS)('AC6: no commit leaves the worktree alone: $name', async (row) => {
    const h = withPlan(
      harness({
        setupCommand: SETUP,
        commits: [0],
        initial: { uncommitted: ['src/retry.ts'] },
        acts: { 'build-2': ['paused'] },
        ...row.script,
      }),
    )
    seed(h, { 'setup-base.txt': row.seed })
    await carryOut({ ...at('tests', 1, WITH_SETUP), checkpoint: checkpoint('tests', 1) }, h.deps)
    expect(h.order).not.toContain('undo')
    expect(h.order).not.toContain('setup')
    expect(h.order).not.toContain('rebase')
    expect(h.testRuns).toEqual([])
    expect(events(h, 'undo_uncommitted')).toEqual([])
    expect(has(h, 'gate-head.txt')).toBe(false)
    expect(has(h, 'tested-base.txt')).toBe(false)
    expect(h.handoffs['build-2']).toContain('made no commit')
  })

  it('AC7: a no-commit stage still reports a path the run does not allow', async () => {
    const h = withPlan(
      harness({
        commits: [0],
        initial: { uncommitted: ['secret.txt'] },
        acts: { 'build-2': ['paused'] },
      }),
    )
    await carryOut(at('tests', 1), h.deps)
    expect(h.handoffs['build-2']).toContain('secret.txt')
    expect(h.handoffs['build-2']).not.toContain('made no commit')
  })

  it('AC10: with commits, setup and a rebase owed, the setup-owed undo records the edit and the R2 undo does nothing', async () => {
    const h = withPlan(
      harness({ setupCommand: SETUP, initial: { uncommitted: ['src/retry.ts'] }, ...MOVED }),
    )
    seed(h, { 'setup-base.txt': 'other' })
    await carryOut(at('tests', 1, WITH_SETUP), h.deps)
    expect(h.order.slice(0, h.order.indexOf('phase'))).toEqual([
      'fetch',
      'undo',
      'gate',
      'undo',
      'rebase',
      'setup',
    ])
    expect(events(h, 'undo_uncommitted')).toHaveLength(1)
    expect(JSON.parse(text(h, 'undone-paths.json'))).toEqual(['src/retry.ts'])
  })

  interface StaleRow {
    name: string
    script: Script
    uncommitted: string[]
    expected: string[]
  }
  const STALE_ROWS: StaleRow[] = [
    {
      name: 'a rebase in progress and a builder edit',
      script: { rebasing: { onto: ORIGIN, paths: ['x.ts'] } },
      uncommitted: ['src/retry.ts'],
      expected: ['src/retry.ts', 'stale'],
    },
    { name: 'nothing undone', script: {}, uncommitted: [], expected: ['stale'] },
  ]
  it.each(STALE_ROWS)(
    'AC11, R6: undone-paths.json keeps the paths an earlier pass undid and adds this one’s: $name',
    async (row) => {
      const h = withPlan(
        harness({
          ...row.script,
          initial: { uncommitted: row.uncommitted },
          acts: { 'build-2': ['paused'] },
        }),
      )
      seed(h, { 'undone-paths.json': '["stale"]' })
      await carryOut(at('tests', 1), h.deps)
      expect(JSON.parse(text(h, 'undone-paths.json'))).toEqual(row.expected)
    },
  )

  const sha = (t: string) => createHash('sha256').update(t).digest('hex')
  const wt = (h: ReturnType<typeof harness>, files: Record<string, string>) => {
    mkdirSync(h.worktree, { recursive: true })
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(h.worktree, name), content)
  }

  const undone = (h: ReturnType<typeof harness>): string[] =>
    has(h, 'undone-paths.json') ? JSON.parse(text(h, 'undone-paths.json')) : []

  interface FailedSetupRow {
    name: string
    script: Script
    mark: string
  }
  const FAILED_SETUP_ROWS: FailedSetupRow[] = [
    { name: 'setup owed', script: {}, mark: 'other' },
    { name: 'a rebase owed', script: MOVED, mark: FORK },
  ]
  it.each(FAILED_SETUP_ROWS)(
    'AC1: a failed setup’s files are excluded before it blocks, so a resumed no-commit gate lets them be: $name',
    async (row) => {
      const script: Script = {
        setupCommand: SETUP,
        setupExits: [1, 0],
        afterSetup: ['lock.json'],
        acts: { 'build-2': ['paused'] },
        ...row.script,
      }
      const h = withPlan(harness(script))
      seed(h, { 'setup-base.txt': row.mark })
      expect(await carryOut(at('tests', 1, WITH_SETUP), h.deps)).toBe('released')
      expect(JSON.parse(text(h, 'excluded-paths.json'))).toEqual(['lock.json'])
      script.commits = [0]
      await carryOut(at('tests', 1, WITH_SETUP), h.deps)
      expect(events(h, 'files_gate').at(-1)).toMatchObject({ payload: { violations: [] } })
      expect(h.handoffs['build-2']).toContain('made no commit')
      expect(h.handoffs['build-2']).not.toContain('lock.json')
    },
  )

  it('AC2: prepare fingerprints each excluded path, a missing one with the marker', async () => {
    const h = harness({
      setupCommand: SETUP,
      afterSetup: ['a.txt', 'gone.txt'],
      worktreeFiles: { 'a.txt': 'x' },
      ignored: ['pre/'],
    })
    await carryOut({ ...START, run: WITH_SETUP } as Extract<Work, { kind: 'start' }>, h.deps)
    expect(JSON.parse(text(h, 'excluded-fingerprints.json'))).toEqual({
      'a.txt': sha('x'),
      'gone.txt': 'absent',
    })
    // R4: the record starts as the listing taken once the worktree is prepared.
    expect(JSON.parse(text(h, 'ignored-paths.json'))).toEqual(['pre/'])
  })

  it('AC2: a path the test command rewrites has the new content’s fingerprint', async () => {
    const h = withPlan(harness({ initial: { uncommitted: ['a.txt'] }, testWrites: [['a.txt']] }))
    wt(h, { 'a.txt': 'old' })
    seed(h, {
      'excluded-paths.json': '["a.txt"]',
      'excluded-fingerprints.json': JSON.stringify({ 'a.txt': sha('old') }),
    })
    const inner = h.deps.runTests
    h.deps.runTests = async (...args) => {
      writeFileSync(join(h.worktree, 'a.txt'), 'new')
      return inner(...args)
    }
    await carryOut(at('tests', 1), h.deps)
    expect(events(h, 'undo_uncommitted')).toEqual([])
    expect(JSON.parse(text(h, 'excluded-fingerprints.json'))).toEqual({ 'a.txt': sha('new') })
  })

  interface ExcludedRow {
    name: string
    fingerprints: Record<string, string> | null
    content: string
    untracked: boolean
    undone: boolean
  }
  const EXCLUDED_ROWS: ExcludedRow[] = [
    {
      name: 'a tracked path that differs',
      fingerprints: { 'lock.json': sha('old') },
      content: 'new',
      untracked: false,
      undone: true,
    },
    {
      name: 'a path equal to its fingerprint',
      fingerprints: { 'lock.json': sha('same') },
      content: 'same',
      untracked: false,
      undone: false,
    },
    {
      name: 'no fingerprint file',
      fingerprints: null,
      content: 'new',
      untracked: false,
      undone: false,
    },
    {
      name: 'an untracked path that differs',
      fingerprints: { 'lock.json': sha('old') },
      content: 'new',
      untracked: true,
      undone: true,
    },
  ]
  it.each(EXCLUDED_ROWS)('AC3: before the test command, $name', async (row) => {
    const h = withPlan(
      harness({
        initial: { uncommitted: ['lock.json'] },
        ...(row.untracked ? { untracked: ['lock.json'] } : {}),
      }),
    )
    wt(h, { 'lock.json': row.content })
    seed(h, {
      'excluded-paths.json': '["lock.json"]',
      ...(row.fingerprints === null
        ? {}
        : { 'excluded-fingerprints.json': JSON.stringify(row.fingerprints) }),
    })
    await carryOut(at('tests', 1), h.deps)
    expect(h.testSaw[0]).toEqual(row.undone ? [] : ['lock.json'])
    expect(events(h, 'undo_uncommitted')).toHaveLength(row.undone ? 1 : 0)
    if (row.undone)
      expect(events(h, 'undo_uncommitted')[0]).toMatchObject({
        payload: { paths: ['lock.json'] },
      })
    expect(undone(h)).toEqual(row.undone ? ['lock.json'] : [])
    expect(h.deleted).toEqual(row.undone && row.untracked ? ['lock.json'] : [])
  })

  interface IgnoredRow {
    name: string
    record: string[] | null
    ignored: string[]
    removed: string[]
  }
  const IGNORED_ROWS: IgnoredRow[] = [
    { name: 'a path the record lacks', record: [], ignored: ['cache/'], removed: ['cache/'] },
    {
      name: 'setup’s output in the record survives',
      record: ['node_modules/'],
      ignored: ['node_modules/', 'cache/', 'a.log'],
      removed: ['a.log', 'cache/'],
    },
    { name: 'no record', record: null, ignored: ['cache/'], removed: [] },
  ]
  it.each(IGNORED_ROWS)('AC5: before the test command, $name', async (row) => {
    const h = withPlan(harness({ ignored: row.ignored }))
    seed(h, {
      'excluded-paths.json': '[]',
      ...(row.record === null ? {} : { 'ignored-paths.json': JSON.stringify(row.record) }),
    })
    await carryOut(at('tests', 1), h.deps)
    expect(h.removedIgnored).toEqual(row.removed)
    expect(undone(h)).toEqual(row.removed)
    if (row.removed.length > 0)
      expect(events(h, 'undo_uncommitted')[0]).toMatchObject({
        target: `undid ${row.removed.length} paths the build left uncommitted`,
        payload: { paths: row.removed },
      })
    else expect(events(h, 'undo_uncommitted')).toEqual([])
  })

  it('AC6: an ignored path the test command writes joins the record and the next run keeps it', async () => {
    const h = withPlan(
      harness({ testIgnores: [['built/']], acts: { 'verify-1': ['paused', 'paused'] } }),
    )
    seed(h, { 'excluded-paths.json': '[]', 'ignored-paths.json': '[]' })
    await carryOut(at('tests', 1), h.deps)
    expect(JSON.parse(text(h, 'ignored-paths.json'))).toEqual(['built/'])
    await carryOut(at('tests', 1), h.deps)
    expect(h.removedIgnored).toEqual([])
    expect(h.ignoredNow()).toEqual(['built/'])
  })

  it('AC6: an ignored path the builder left before the setup-owed run is not recorded, and goes', async () => {
    const h = withPlan(
      harness({
        setupCommand: SETUP,
        ignored: ['builder/'],
        setupIgnores: [['node_modules/']],
      }),
    )
    seed(h, { 'setup-base.txt': 'other', 'ignored-paths.json': '[]' })
    await carryOut(at('tests', 1, WITH_SETUP), h.deps)
    expect(JSON.parse(text(h, 'ignored-paths.json'))).toEqual(['node_modules/'])
    expect(h.removedIgnored).toEqual(['builder/'])
    expect(h.ignoredNow()).toEqual(['node_modules/'])
  })

  it('AC6: a failed setup’s new ignored paths are recorded before it blocks', async () => {
    const h = withPlan(
      harness({ setupCommand: SETUP, setupExits: [1], setupIgnores: [['partial/']] }),
    )
    seed(h, { 'setup-base.txt': 'other', 'ignored-paths.json': '[]' })
    expect(await carryOut(at('tests', 1, WITH_SETUP), h.deps)).toBe('released')
    expect(JSON.parse(text(h, 'ignored-paths.json'))).toEqual(['partial/'])
  })

  it('AC11, R9: with no ignored-paths.json, a test run’s ignored path survives a second tests stage', async () => {
    const h = withPlan(
      harness({
        ignored: ['x/'],
        testIgnores: [['made/']],
        acts: { 'verify-1': ['paused', 'paused'] },
      }),
    )
    seed(h, { 'excluded-paths.json': '[]' })
    await carryOut(at('tests', 1), h.deps)
    await carryOut(at('tests', 1), h.deps)
    expect(has(h, 'ignored-paths.json')).toBe(false)
    expect(h.removedIgnored).toEqual([])
    expect(h.ignoredNow().sort()).toEqual(['made/', 'x/'])
  })

  it('AC7: the record survives the start of the tests stage', async () => {
    const h = withPlan(harness({ acts: { 'verify-1': ['paused'] } }))
    seed(h, { 'undone-paths.json': '["a.ts"]' })
    await carryOut(at('tests', 1), h.deps)
    expect(undone(h)).toEqual(['a.ts'])
  })

  it('AC7: the record is emptied when Build ends ok, before the stage becomes tests', async () => {
    const h = withPlan(harness({ acts: { 'verify-1': ['paused'] } }))
    seed(h, { 'undone-paths.json': '["a.ts"]' })
    await carryOut(at('build', 1, RUN, 'p'), h.deps)
    expect(undone(h)).toEqual([])
  })

  it('AC8: a restarted tests stage keeps what its first pass undid, and Verify and the next Build say so', async () => {
    const h = withPlan(harness({ verdicts: ['fail'], acts: { 'build-2': ['paused'] } }))
    h.artifacts.length = 0
    withPlan(h)
    seed(h, { 'undone-paths.json': '["src/retry.ts"]' })
    await carryOut(at('tests', 1), h.deps)
    expect(h.handoffs['verify-1']).toContain('src/retry.ts')
    const paragraph =
      'The runner undid these paths the build left uncommitted:\nsrc/retry.ts\nOnly committed work is tested, shown in the diff and pushed.'
    expect(h.handoffs['build-2']).toContain(paragraph)
    expect(h.handoffs['build-2']).toContain(`${paragraph}\n</verify_report>`)
  })

  interface VerifierRow {
    name: string
    verdicts: Verdict[]
    acts?: Script['acts']
    leaves: boolean
  }
  const LEFT = {
    uncommitted: ['stray.txt', 'lock.json'],
    ignored: ['cache/'],
    files: { 'lock.json': 'verifier wrote' },
  }
  const VERIFIER_ROWS: VerifierRow[] = [
    { name: 'the verifier ends ok', verdicts: ['pass'], leaves: true },
    {
      name: 'the verifier ends not ok',
      verdicts: ['pass'],
      acts: { 'verify-1': ['fails'] },
      leaves: true,
    },
    { name: 'the report is missing', verdicts: ['no-report'], leaves: true },
    { name: 'nothing is left', verdicts: ['pass'], leaves: false },
  ]
  it.each(VERIFIER_ROWS)('AC9: the verifier’s files are undone when $name', async (row) => {
    const h = withPlan(
      harness({
        verdicts: row.verdicts,
        acts: { ...row.acts },
        ...(row.leaves ? { verifierLeaves: LEFT } : {}),
        ignored: [],
      }),
    )
    seed(h, { 'excluded-paths.json': '["lock.json"]', 'ignored-paths.json': '[]' })
    await carryOut(at('tests', 1), h.deps)
    const sent = events(h, 'undo_verifier_files')
    if (!row.leaves) {
      expect(sent).toEqual([])
      return
    }
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      status: 'ok',
      target: 'undid 3 paths the verifier left',
      payload: { paths: ['cache/', 'lock.json', 'stray.txt'] },
    })
    expect(h.removedIgnored).toEqual(['cache/'])
    expect(undone(h)).toEqual([])
    expect(events(h, 'undo_uncommitted')).toEqual([])
  })

  it('AC10: what the verifier left is not the builder’s in the next tests stage or Build', async () => {
    const h = withPlan(
      harness({
        verdicts: ['fail', 'pass'],
        buildHeads: ['h2'],
        verifierLeaves: LEFT,
        ignored: [],
      }),
    )
    seed(h, { 'excluded-paths.json': '["lock.json"]', 'ignored-paths.json': '[]' })
    await carryOut(at('tests', 1), h.deps)
    expect(events(h, 'undo_verifier_files')).toHaveLength(2)
    expect(events(h, 'undo_uncommitted')).toEqual([])
    for (const gate of events(h, 'files_gate'))
      expect(gate.payload).toMatchObject({ violations: [] })
    expect(h.handoffs['build-2']).not.toContain('stray.txt')
    expect(h.handoffs['build-2']).not.toContain('cache/')
    expect(h.handoffs['verify-2']).not.toContain('stray.txt')
  })

  it('AC11, R8: undoing never moves HEAD', async () => {
    const h = withPlan(harness({ verifierLeaves: LEFT, ignored: ['cache/'] }))
    seed(h, { 'excluded-paths.json': '["lock.json"]', 'ignored-paths.json': '[]' })
    await carryOut(at('tests', 1), h.deps)
    expect(h.order).not.toContain('rebase')
    expect(h.gitCalls.filter((c) => c.startsWith('push'))).toEqual([`push ${BRANCH}`])
  })

  const PARAGRAPH = (paths: string[]) =>
    `The runner undid these paths the build left uncommitted:\n${paths.join('\n')}\nOnly committed work is tested, shown in the diff and pushed.`
  interface ReportRow {
    name: string
    failing: string
    undone: string[]
    base: (h: ReturnType<typeof harness>) => string
  }
  const VERIFY_BODY = 'the verify report body'
  const REPORT_ROWS: ReportRow[] = []
  for (const [failing, base] of [
    ['report-x', () => VERIFY_BODY],
    ['files_gate', (h: ReturnType<typeof harness>) => text(h, 'files-gate-report.md')],
    ['base_conflict', (h: ReturnType<typeof harness>) => text(h, 'base-conflict-report.md')],
  ] as const)
    for (const undone of [['a.ts', 'b.ts'], []])
      REPORT_ROWS.push({
        name: `${failing}, ${undone.length === 0 ? 'file empty' : 'paths undone'}`,
        failing,
        undone,
        base,
      })
  REPORT_ROWS.push({
    name: 'no_commit, file empty',
    failing: 'no_commit',
    undone: [],
    base: () => 'The build made no commit, so there was nothing to verify. Commit your work.',
  })
  it.each(REPORT_ROWS)('AC14: Build report paragraph: $name', async (row) => {
    const h = withPlan(harness({ acts: { 'build-2': ['paused'] } }))
    h.artifacts.push({
      id: 'report-x',
      kind: 'verify_report',
      phase_id: 'v',
      body_md: VERIFY_BODY,
      uri: null,
      data: { summary: 's', criteria: [] },
    } as never)
    seed(h, {
      'undone-paths.json': JSON.stringify(row.undone),
      'files-gate-report.md': 'the gate report',
      'base-conflict-report.md': 'the conflict report',
    })
    const work = {
      ...at('build', 2),
      checkpoint: { ...checkpoint('build', 2), failing_report_id: row.failing },
    } as Extract<Work, { kind: 'resume' }>
    await carryOut(work, h.deps)
    const handoff = h.handoffs['build-2'] ?? ''
    expect(handoff).not.toContain('Before the test command ran')
    const body = row.base(h)
    if (row.undone.length > 0) expect(handoff).toContain(`${body}\n\n${PARAGRAPH(row.undone)}`)
    else {
      expect(handoff).toContain(body)
      expect(handoff).not.toContain('The runner undid these paths')
    }
  })

  interface VerifyNoteRow {
    name: string
    uncommitted: string[]
    moved: boolean
  }
  const VERIFY_NOTE_ROWS: VerifyNoteRow[] = [
    { name: 'undone paths, no base move', uncommitted: ['src/retry.ts'], moved: false },
    { name: 'undone paths and a base move', uncommitted: ['src/retry.ts'], moved: true },
    { name: 'a base move only', uncommitted: [], moved: true },
    { name: 'neither', uncommitted: [], moved: false },
  ]
  it.each(VERIFY_NOTE_ROWS)('AC13: Verify note: $name', async (row) => {
    const h = withPlan(
      harness({
        initial: { uncommitted: row.uncommitted },
        moveTo: { head: 'abc123', commits: 4, paths: ['x.ts'] },
      }),
    )
    seed(h, row.moved ? { 'build-base.txt': 'B', 'tested-base.txt': 'T' } : {})
    await carryOut(at('verify', 1), h.deps)
    const handoff = h.handoffs['verify-1'] ?? ''
    const moved =
      'The base branch moved since Build began. It was at B; the branch is now tested on T, 4 commits later.\nPaths changed between them:\nx.ts\nCheck that the change still meets the spec with these changes to the base in place.'
    const undone = `Before the test command ran, the runner undid these paths the build left uncommitted:\nsrc/retry.ts\nOnly committed work is tested, shown in the diff and pushed.`
    const expected = [
      row.moved ? moved : undefined,
      row.uncommitted.length > 0 ? undone : undefined,
    ]
      .filter((n) => n !== undefined)
      .join('\n\n')
    if (expected === '') expect(handoff).not.toContain('<note>')
    else expect(handoff).toContain(expected)
    if (!row.moved) expect(handoff).not.toContain('The base branch moved')
    if (row.uncommitted.length === 0) expect(handoff).not.toContain('Before the test command ran')
  })

  interface GateHeadRow {
    name: string
    script: Script
    head: string | null
  }
  const GATE_HEAD_ROWS: GateHeadRow[] = [
    { name: 'nothing owed', script: {}, head: 'abc123' },
    { name: 'a rebase owed', script: MOVED, head: 'rebased-1' },
    {
      name: 'a passing gate, then a rebase conflict',
      script: { ...MOVED, conflicts: [['src/a.ts']], acts: { 'build-2': ['paused'] } },
      head: null,
    },
  ]
  it.each(GATE_HEAD_ROWS)('AC9: gate-head.txt is written once, at the end: $name', async (row) => {
    const h = withPlan(harness(row.script))
    await carryOut(at('tests', 1), h.deps)
    expect(h.order).toContain('gate')
    if (row.head === null) expect(has(h, 'gate-head.txt')).toBe(false)
    else expect(text(h, 'gate-head.txt')).toBe(row.head)
  })

  describe('a conflict with the base', () => {
    const CONFLICTS = ['src/a.ts', 'src/b.ts']
    const start = (script: Script) => {
      const h = withPlan(harness({ setupCommand: SETUP, fetchTo: [ORIGIN], ...script }))
      return { h, work: { ...START, run: WITH_SETUP } as Extract<Work, { kind: 'start' }> }
    }

    it('AC11: goes back to Build with the report, and does not run the tests', async () => {
      const { h, work } = start({
        conflicts: [CONFLICTS],
        acts: { 'build-2': ['paused'] },
        afterSetup: ['package-lock.json'],
      })
      expect(await carryOut(work, h.deps)).toBe('released')
      expect(h.testRuns).toEqual([])
      expect(h.order).toContain('abort')
      expect(JSON.parse(text(h, 'excluded-paths.json'))).toEqual([])
      expect(has(h, 'setup-base.txt')).toBe(false)
      expect(h.checkpoints().at(-1)).toMatchObject({
        stage: 'build',
        attempt: 2,
        failing_report_id: 'base_conflict',
      })
      const report = text(h, 'base-conflict-report.md')
      expect(report).toContain(ORIGIN)
      for (const path of CONFLICTS) expect(report).toContain(path)
      expect(report).toContain('git rebase origin/main')
      expect(h.handoffs['build-2']).toContain(`<verify_report>\n${report}`)
      expect(events(h, 'base_rebase')[0]).toMatchObject({
        status: 'error',
        target: '2 paths conflict with the base',
        payload: { to: ORIGIN, conflicts: CONFLICTS },
      })
    })

    it('AC11: the second Build round tests the rebased branch', async () => {
      const { h, work } = start({ conflicts: [CONFLICTS] })
      expect(await carryOut(work, h.deps)).toBe('review')
      expect(h.testRuns).toEqual(['npm test'])
      expect(events(h, 'base_rebase').map((e) => e.status)).toEqual(['error', 'ok'])
    })

    it('AC11: uses a fixed text when the report file is gone', async () => {
      const h = withPlan(harness({ acts: { 'build-2': ['paused'] } }))
      const work = {
        ...resume({ ...checkpoint('build', 2), failing_report_id: 'base_conflict' }, null),
        run: WITH_SETUP,
      } as Extract<Work, { kind: 'resume' }>
      await carryOut(work, h.deps)
      expect(h.handoffs['build-2']).toContain(
        '<verify_report>\nThe branch conflicts with the base branch. Run `git rebase origin/main`',
      )
    })

    it('AC12: a rebase found at the start of the stage is aborted before the fetch and the gate', async () => {
      const h = withPlan(
        harness({
          rebasing: { onto: ORIGIN, paths: CONFLICTS },
          acts: { 'build-2': ['paused'] },
        }),
      )
      expect(await carryOut(at('tests', 1), h.deps)).toBe('released')
      expect(h.order[0]).toBe('abort')
      expect(h.order).not.toContain('fetch')
      expect(h.order).not.toContain('gate')
      expect(h.testRuns).toEqual([])
      expect(h.checkpoints().at(-1)).toMatchObject({
        attempt: 2,
        failing_report_id: 'base_conflict',
      })
      expect(events(h, 'base_rebase')[0]).toMatchObject({
        status: 'error',
        payload: { to: ORIGIN, conflicts: CONFLICTS },
      })
    })

    it('AC13: on attempt 3 the run is blocked at tests, not failed', async () => {
      const h = withPlan(harness({ ...MOVED, conflicts: [CONFLICTS], setupCommand: SETUP }))
      seed(h, { 'setup-base.txt': FORK })
      expect(await carryOut(at('tests', 3, WITH_SETUP), h.deps)).toBe('released')
      expect(h.runEnd()).toBeUndefined()
      const blocked = h.of('error').at(-1)?.payload as Record<string, string>
      expect(blocked).toMatchObject({
        blocks: true,
        cause: 'step_failed',
        stage: 'tests',
        command: 'git rebase origin/main',
      })
      for (const path of CONFLICTS) expect(blocked.output).toContain(path)
      expect(blocked.output).toContain('git rebase --continue')
      expect(blocked.output).toContain('then Resume.')
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 3 })
      expect(JSON.parse(text(h, 'excluded-paths.json'))).toEqual([])
      expect(has(h, 'setup-base.txt')).toBe(false)
      expect(h.testRuns).toEqual([])
    })
  })

  interface ResumeRow {
    stage: Checkpoint['stage']
    phase?: string
    rebasing: boolean
    expected: 'resumes build' | 'base_conflict' | 'blocks' | 'checkout' | 'gone'
    throws?: boolean
  }
  const RESUMES: ResumeRow[] = [
    { stage: 'build', phase: 'build-phase', rebasing: true, expected: 'resumes build' },
    { stage: 'tests', rebasing: true, expected: 'base_conflict' },
    { stage: 'plan', phase: 'plan-phase', rebasing: true, expected: 'blocks' },
    { stage: 'verify', phase: 'verify-phase', rebasing: true, expected: 'blocks' },
    { stage: 'push', rebasing: true, expected: 'blocks' },
    { stage: 'pr', rebasing: true, expected: 'blocks' },
    { stage: 'build', phase: 'build-phase', rebasing: false, expected: 'checkout' },
    { stage: 'verify', phase: 'verify-phase', rebasing: false, expected: 'checkout' },
    { stage: 'push', rebasing: false, expected: 'checkout' },
    { stage: 'pr', rebasing: false, expected: 'checkout' },
    { stage: 'push', rebasing: false, throws: true, expected: 'gone' },
  ]
  it.each(RESUMES)(
    'AC5: a worktree off the branch at $stage, rebase in progress: $rebasing, $expected',
    async (row) => {
      const h = withPlan(
        harness({
          ...(row.rebasing
            ? { rebasing: { onto: ORIGIN, paths: ['a.ts'] } }
            : row.throws === true
              ? { currentBranchFails: true }
              : { branchNow: 'HEAD' }),
          acts: { 'build-1': ['paused'], 'build-2': ['paused'] },
        }),
      )
      const outcome = await carryOut(at(row.stage, 1, RUN, row.phase), h.deps)
      if (row.expected === 'gone') {
        expect(outcome).toBe('failed')
        expect(h.runEnd()?.payload).toMatchObject({ reason: "the run's worktree is gone" })
      } else if (row.expected === 'checkout') {
        expect(outcome).toBe('released')
        const blocked = h.of('error').at(-1)?.payload as Record<string, string>
        expect(blocked).toMatchObject({
          blocks: true,
          cause: 'step_failed',
          stage: row.stage,
          command: 'git checkout',
        })
        expect(blocked.output).toContain(`git checkout -B ${BRANCH}`)
        expect(h.runEnd()).toBeUndefined()
      } else if (row.expected === 'blocks') {
        expect(outcome).toBe('released')
        const blocked = h.of('error').at(-1)?.payload as Record<string, string>
        expect(blocked).toMatchObject({
          blocks: true,
          cause: 'step_failed',
          stage: row.stage,
          command: 'git rebase',
        })
        expect(blocked.output).toContain('`git rebase --abort`')
        expect(blocked.output).not.toContain('--continue')
        expect(h.calls).toEqual([])
      } else if (row.expected === 'resumes build') {
        expect(h.calls[0]).toMatch(/^resume build-1/)
      } else {
        expect(h.checkpoints().at(-1)).toMatchObject({
          attempt: 2,
          failing_report_id: 'base_conflict',
        })
      }
    },
  )

  describe("a worktree off the run's branch", () => {
    interface OffRow {
      name: string
      branch: string
      mentions: string
    }
    const OFF: OffRow[] = [
      { name: 'on another branch', branch: 'fix/other', mentions: 'fix/other' },
      { name: 'on a detached head', branch: 'HEAD', mentions: 'HEAD is detached' },
    ]
    it.each(OFF)('AC1-3: the tests stage blocks, $name', async (row) => {
      const h = harness({ branchNow: row.branch })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
      const blocked = h.of('error').at(-1)?.payload as Record<string, string>
      expect(blocked).toMatchObject({
        blocks: true,
        cause: 'step_failed',
        stage: 'tests',
        command: 'git checkout',
      })
      expect(blocked.output).toContain(BRANCH)
      expect(blocked.output).toContain(row.mentions)
      expect(blocked.output).toContain(`git checkout -B ${BRANCH}`)
      expect(blocked.output).toContain('worktrees')
      expect(blocked.output).toContain('Resume')
      expect(h.testRuns).toEqual([])
      expect(h.calls.some((c) => c.startsWith('start verify'))).toBe(false)
      expect(h.gitCalls.some((c) => c.startsWith('push'))).toBe(false)
      expect(h.runEnd()).toBeUndefined()
    })

    it("AC9: resumed at tests on the run's branch, the run counts, tests and verifies", async () => {
      const h = withPlan(harness({}))
      expect(await carryOut(at('tests', 1), h.deps)).toBe('review')
      expect(h.testRuns.length).toBeGreaterThan(0)
      expect(h.calls.some((c) => c.startsWith('start verify'))).toBe(true)
    })

    it('AC4: the push stage blocks for a first run', async () => {
      const h = harness({ branchAfterVerify: 'fix/other' })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
      expect(h.of('error').at(-1)?.payload).toMatchObject({
        blocks: true,
        cause: 'step_failed',
        stage: 'push',
        command: 'git checkout',
      })
      expect(h.gitCalls.some((c) => c.startsWith('push'))).toBe(false)
    })
  })

  it('AC6: a rebase the owner finished before Resume at push ends as Verify changing the branch', async () => {
    const h = withPlan(harness({}))
    seed(h, { 'gate-head.txt': 'before-the-rebase' })
    expect(await carryOut(at('push', 1), h.deps)).toBe('failed')
    expect(h.runEnd()?.payload).toMatchObject({
      reason: expect.stringContaining('Verify changed the branch'),
    })
  })

  it('R11: Build’s first attempt records the base it began on, once', async () => {
    const h = withPlan(harness({ acts: { 'build-1': ['paused'] } }))
    await carryOut(at('build', 1), h.deps)
    expect(text(h, 'build-base.txt')).toBe(FORK)
    writeFileSync(join(dir(h), 'build-base.txt'), 'earlier')
    await carryOut(at('build', 1), h.deps)
    expect(text(h, 'build-base.txt')).toBe('earlier')
  })

  interface NoteRow {
    name: string
    marks: { build?: string; verify?: string; tested?: string }
    note: 'Build began' | 'the last Verify' | null
    from?: string
    verifyBase: string | null
  }
  const NOTE_ROWS: NoteRow[] = [
    {
      name: 'unchanged since Build',
      marks: { build: 'B', tested: 'B' },
      note: null,
      verifyBase: 'B',
    },
    {
      name: 'moved since Build, no Verify yet',
      marks: { build: 'B', tested: 'T' },
      note: 'Build began',
      from: 'B',
      verifyBase: 'T',
    },
    {
      name: 'moved since the last Verify',
      marks: { build: 'B', verify: 'V', tested: 'T' },
      note: 'the last Verify',
      from: 'V',
      verifyBase: 'T',
    },
    {
      name: 'moved since Build but not since the last Verify',
      marks: { build: 'B', verify: 'T', tested: 'T' },
      note: null,
      verifyBase: 'T',
    },
    { name: 'no tested base', marks: { build: 'B' }, note: null, verifyBase: null },
    { name: 'no reference at all', marks: { tested: 'T' }, note: null, verifyBase: null },
  ]
  it.each(NOTE_ROWS)('AC15: $name', async (row) => {
    const h = withPlan(harness({ moveTo: { head: 'abc123', commits: 4, paths: ['x.ts', 'y.ts'] } }))
    seed(
      h,
      Object.fromEntries(
        Object.entries(row.marks).map(([mark, commit]) => [`${mark}-base.txt`, commit]),
      ),
    )
    await carryOut(at('verify', 1), h.deps)
    const handoff = h.handoffs['verify-1'] ?? ''
    if (row.note === null) expect(handoff).not.toContain('<note>')
    else {
      expect(handoff).toContain(
        `The base branch moved since ${row.note}. It was at ${row.from}; the branch is now tested on T, 4 commits later.\nPaths changed between them:\nx.ts\ny.ts\nCheck that the change still meets the spec with these changes to the base in place.`,
      )
    }
    if (row.verifyBase === null) expect(has(h, 'verify-base.txt')).toBe(false)
    else expect(text(h, 'verify-base.txt')).toBe(row.verifyBase)
  })

  it('R11: lists the first 100 paths and how many more', async () => {
    const paths = Array.from({ length: 103 }, (_, i) => `p${String(i).padStart(3, '0')}.ts`)
    const h = withPlan(harness({ moveTo: { head: 'abc123', paths } }))
    seed(h, { 'build-base.txt': 'B', 'tested-base.txt': 'T' })
    await carryOut(at('verify', 1), h.deps)
    expect(h.handoffs['verify-1']).toContain(`${paths[99]}\nand 3 more\nCheck that`)
    expect(h.handoffs['verify-1']).not.toContain(paths[100]!)
  })

  describe('the Verify handoff’s cuts', () => {
    const section = (path: string, chars: number) => {
      const head = `diff --git a/${path} b/${path}\n`
      return `${head}${'y'.repeat(chars - head.length - 1)}\n`
    }
    const LONG = `${section('a.ts', 40_000)}${section('b.ts', 30_000)}`
    const SHORT = section('a.ts', 100)
    const verified = async (script: Script) => {
      const h = withPlan(harness(script))
      seed(h, { 'gate-head.txt': 'abc123' })
      await carryOut(at('verify', 1), h.deps)
      return h
    }
    const LINE = `The diff was 70000 characters. The Verify handoff held its first 60000 and told the verifier to read the rest in verify.diff`

    it('AC3: writes the whole diff and the test output into the run directory', async () => {
      const h = withPlan(harness({ diffs: [LONG, SHORT], testResults: [{ output: 'tests ok\n' }] }))
      seed(h, { 'gate-head.txt': 'abc123' })
      await carryOut(at('verify', 1), h.deps)
      expect(text(h, 'verify.diff')).toBe(LONG)
      expect(text(h, 'test-output.txt')).toBe('exit code: 0\ntests ok\n')
      expect(h.handoffs['verify-1']).toContain(join(dir(h), 'verify.diff'))
      await carryOut(at('verify', 1), h.deps)
      expect(text(h, 'verify.diff')).toBe(SHORT)
    })

    const OUTPUT_ROWS: { name: string; output: string; truncated: boolean; head: string }[] = [
      {
        name: 'AC1: a long truncated output',
        output: `${'a'.repeat(5_000)}${'b'.repeat(4_096)}`,
        truncated: true,
        head: 'exit code: 0\n[output cut to its end]\n',
      },
      {
        name: 'AC2: a short output',
        output: 'tests ok\n',
        truncated: false,
        head: 'exit code: 0\n',
      },
      {
        name: 'AC3: 300,000 characters, not cut',
        output: `${'x'.repeat(299_999)}\n`,
        truncated: false,
        head: 'exit code: 0\n',
      },
    ]
    it.each(OUTPUT_ROWS)('$name: the event carries the text of test-output.txt', async (row) => {
      const h = withPlan(
        harness({
          diffs: [SHORT],
          testResults: [{ output: row.output, truncated: row.truncated }],
        }),
      )
      seed(h, { 'gate-head.txt': 'abc123' })
      await carryOut(at('verify', 1), h.deps)
      const event = h.of('tool_call').find((e) => e.tool === 'test_command')
      const payload = event?.payload as { output?: string; output_tail?: string }
      expect(payload.output).toBe(text(h, 'test-output.txt'))
      expect(payload.output?.startsWith(row.head)).toBe(true)
      expect(payload.output_tail).toBe(row.output.slice(-4_096))
      expect(payload.output).toBe(`${row.head}${row.output}`)
    })

    it('AC11: puts the diff line between the tested line and the report', async () => {
      const h = await verified({ diffs: [LONG] })
      expect(has(h, 'verify-cuts.md')).toBe(true)
      const body = h.prBodies[0]!
      expect(body).toContain(
        `${LINE}. Files not wholly in the handoff: \`b.ts\`.\n\n## Verify report`,
      )
      expect(body.indexOf('Tested on')).toBeLessThan(body.indexOf(LINE))
    })

    it('AC11: a listing one path short goes on and gives the line to read from', async () => {
      const h = await verified({ diffs: [LONG], diffPaths: ['a.ts'] })
      expect(h.prBodies[0]).toContain(`${LINE}, from line 4.`)
    })

    it('AC11: a short diff and output leave no file and the body as before', async () => {
      const h = await verified({ diffs: [SHORT] })
      expect(has(h, 'verify-cuts.md')).toBe(false)
      expect(h.prBodies[0]).not.toContain('The diff was')
    })

    it('AC11: a later short diff removes the earlier note', async () => {
      const h = withPlan(harness({ diffs: [LONG, SHORT] }))
      seed(h, { 'gate-head.txt': 'abc123' })
      await carryOut(at('verify', 1), h.deps)
      expect(has(h, 'verify-cuts.md')).toBe(true)
      await carryOut(at('verify', 1), h.deps)
      expect(has(h, 'verify-cuts.md')).toBe(false)
      expect(h.prBodies[1]).not.toContain('The diff was')
    })
  })

  describe('the push stage and the pull request', () => {
    const LATE = [{ sha: 'abc1234', subject: 'fix: late' }]
    const pushed = async (script: Script, files: Record<string, string>) => {
      const h = withPlan(harness({ ...script }))
      seed(h, { 'gate-head.txt': 'abc123', ...files })
      const outcome = await carryOut(at('push', 1), h.deps)
      return { h, outcome }
    }

    it('AC16: records the commits that reached the base after the tests, and pushes anyway', async () => {
      const { h, outcome } = await pushed({ ...MOVED, untested: LATE }, { 'tested-base.txt': FORK })
      expect(outcome).toBe('review')
      expect(JSON.parse(text(h, 'untested-commits.json'))).toEqual(LATE)
      expect(events(h, 'base_check')).toHaveLength(1)
      expect(events(h, 'base_check')[0]).toMatchObject({
        status: 'error',
        target: '1 commits reached main after the tests',
        payload: { tested: FORK, now: ORIGIN, commits: LATE },
      })
      expect(h.gitCalls).toContain(`push ${BRANCH}`)
      const body = h.prBodies[0]!
      expect(body).toContain(`Tested on \`main\` at \`${FORK}\`.`)
      expect(body).toContain('## Not tested with this change\n\nabc1234 fix: late')
      expect(body.indexOf('## Not tested')).toBeLessThan(body.indexOf('## Verify report'))
      expect(body.indexOf('Tested on')).toBeGreaterThan(body.indexOf('PAY-1, run 2'))
    })

    it('AC16: lists the first 20 commits and how many more', async () => {
      const many = Array.from({ length: 22 }, (_, i) => ({ sha: `s${i}`, subject: `c${i}` }))
      const { h } = await pushed({ ...MOVED, untested: many }, { 'tested-base.txt': FORK })
      const body = h.prBodies[0]!
      expect(body).toContain('s19 c19\nand 2 more\n\n## Verify report')
      expect(body).not.toContain('s20 c20')
    })

    it('AC17: an unmoved base sends no base_check, drops a stale list, and keeps no section', async () => {
      const { h } = await pushed(
        {},
        { 'tested-base.txt': FORK, 'untested-commits.json': JSON.stringify(LATE) },
      )
      expect(events(h, 'base_check')).toEqual([])
      expect(has(h, 'untested-commits.json')).toBe(false)
      expect(h.prBodies[0]).toContain(`Tested on \`main\` at \`${FORK}\`.`)
      expect(h.prBodies[0]).not.toContain('## Not tested')
    })

    it('AC17: a run without tested-base.txt fetches nothing and writes the body as before', async () => {
      const { h } = await pushed({}, {})
      expect(h.order).not.toContain('fetch')
      expect(events(h, 'base_check')).toEqual([])
      expect(h.prBodies[0]).toBe('PAY-1, run 2, spec v1.\n\n## Verify report\n\n\n')
    })

    it.each([
      { name: 'no tested mark', files: {}, begins: '## Verify report' },
      { name: 'a tested mark', files: { 'tested-base.txt': FORK }, begins: 'Tested on' },
    ])(
      'AC9: a managed project’s pull request names no board fact: $name',
      async ({ files, begins }) => {
        const { h } = await pushed({ boardProjectKey: 'AIDP' }, files)
        expect(h.prTitles[0]).toBe(RUN.task.title)
        const body = h.prBodies[0]!
        expect(body.startsWith(begins)).toBe(true)
        for (const fact of ['PAY-1', 'run 2', 'spec v1']) {
          expect(h.prTitles[0]).not.toContain(fact)
          expect(body).not.toContain(fact)
        }
        expect(BRANCH).toBe('board/PAY-1-r2')
      },
    )

    it('AC10: the board’s own project keeps the key in the title and the body', async () => {
      const { h } = await pushed({}, {})
      expect(h.prTitles[0]).toBe(`PAY-1: ${RUN.task.title}`)
      expect(h.prBodies[0]).toBe('PAY-1, run 2, spec v1.\n\n## Verify report\n\n\n')
    })

    it('R12: a failed fetch blocks the run at push', async () => {
      const { h, outcome } = await pushed({ fails: 'fetch' }, { 'tested-base.txt': FORK })
      expect(outcome).toBe('released')
      expect(h.of('error').at(-1)?.payload).toMatchObject({ cause: 'step_failed', stage: 'push' })
      expect(h.gitCalls).not.toContain(`push ${BRANCH}`)
    })
  })

  it('R7: a whole run writes the base it tested', async () => {
    const h = harness({})
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(text(h, 'tested-base.txt')).toBe(FORK)
    expect(text(h, 'gate-head.txt')).toBe('abc123')
    expect(h.prBodies[0]).toContain(`Tested on \`main\` at \`${FORK}\`.`)
  })
})

describe('the handoff', () => {
  it('carries no summary of a Help phase', async () => {
    const { buildHandoff } = await import('../../src/phases/handoff.js')
    const text = buildHandoff({
      taskKey: 'PAY-1',
      title: 'T',
      phase: 'build',
      attempt: 1,
      budgetUsd: null,
      summaries: [
        { phase: 'plan', attempt: 1, text: 'Planned' },
        { phase: 'help', attempt: 1, text: 'Suggested option b' },
      ],
    })
    expect(text).toContain('Planned')
    expect(text).not.toContain('Suggested option b')
    expect(text).not.toContain('phase="help"')
  })
})

describe('the help prompt', () => {
  it('escapes the task title and key, so a title cannot close the tag', async () => {
    const { helpPrompt } = await import('../../src/help.js')
    const text = helpPrompt({
      id: 'h',
      mode: 'suggest',
      approval_id: 'a',
      question_index: null,
      phase_id: 'p',
      attempt: 1,
      run: {
        id: 'r',
        number: 1,
        worktree_path: null,
        task: { id: 't', key: 'PAY"-1', title: 'Fix <b> & </task> more', budget_usd: null },
      },
    })
    expect(text).toContain('<task key="PAY&quot;-1">Fix &lt;b&gt; &amp; &lt;/task&gt; more</task>')
    expect(text.match(/<\/task>/g)).toHaveLength(1)
  })
})

describe('the test command’s result', () => {
  const dir = (h: ReturnType<typeof harness>) => RUN_DIR(h.home)
  const worktreeOf = (h: ReturnType<typeof harness>) => join(h.home, 'worktrees', RUN.id)
  const starts = (h: ReturnType<typeof harness>) =>
    h.calls.filter((c) => c.startsWith('start ')).map((c) => c.slice('start '.length))
  const blocks = (h: ReturnType<typeof harness>) =>
    h
      .of('error')
      .map(
        (e) =>
          e.payload as {
            blocks?: boolean
            cause?: string
            stage?: string
            command?: string
            output?: string
          },
      )
      .filter((p) => p.blocks === true)
  const instruction = (h: ReturnType<typeof harness>) =>
    `In ${worktreeOf(h)}, make \`npm test\` pass and commit the fix, then Resume. A failing file outside the plan that this branch breaks is first allowed with Allow files on this card, then fixed and committed in the worktree, then Resume. Only a failure that also happens on the base is fixed on the base branch: push the fix to \`origin/main\`, then Resume, and the tests stage rebases the branch onto it before the command runs. Only committed work is tested: Resume undoes uncommitted changes first, and a committed path the run does not allow blocks the run at the files gate.`
  const OUTSIDE =
    'If the cause was outside the code, for example the machine slept or the disk was full, Resume runs the command again as it is.'
  const resumed = (cp: Checkpoint, message: string | null = null) =>
    resume(cp, message) as Extract<Work, { kind: 'resume' }>
  const TEST_FAILED: Checkpoint['failing_report_id'] = 'test_command'

  interface Result {
    exitCode: number | null
    timedOut?: boolean
    output?: string
    truncated?: boolean
  }
  interface Row {
    name: string
    results: Result[]
    buildHeads: (string | undefined)[]
    starts: string[]
    testRuns: number
    outcome: 'review' | 'released'
    /** The block's first line, its attempt, and whether R7's line belongs to it. */
    block?: { first: string; attempt: number; outside: boolean }
    /** The failing report id on the checkpoint that opens build-2. */
    failing?: string
  }
  const PASS: Result = { exitCode: 0 }
  const FAIL: Result = { exitCode: 1 }
  const KILLED: Result = { exitCode: null, timedOut: true }
  const HEADS = [undefined, 'head-2', 'head-3']
  const ROWS: Row[] = [
    {
      name: 'exit 0',
      results: [PASS],
      buildHeads: [],
      starts: ['plan-1', 'build-1', 'verify-1'],
      testRuns: 1,
      outcome: 'review',
    },
    {
      name: 'exit 1, then exit 0',
      results: [FAIL, PASS],
      buildHeads: HEADS,
      starts: ['plan-1', 'build-1', 'build-2', 'verify-2'],
      testRuns: 2,
      outcome: 'review',
      failing: 'test_command',
    },
    {
      name: 'exit 137, then exit 0',
      results: [{ exitCode: 137 }, PASS],
      buildHeads: HEADS,
      starts: ['plan-1', 'build-1', 'build-2', 'verify-2'],
      testRuns: 2,
      outcome: 'review',
      failing: 'test_command',
    },
    {
      name: 'a timeout on attempt 1',
      results: [KILLED],
      buildHeads: [],
      starts: ['plan-1', 'build-1'],
      testRuns: 1,
      outcome: 'released',
      block: { first: 'the test command was killed after its timeout', attempt: 1, outside: true },
    },
    {
      name: 'not run or killed on attempt 1',
      results: [{ exitCode: null, timedOut: false }],
      buildHeads: [],
      starts: ['plan-1', 'build-1'],
      testRuns: 1,
      outcome: 'released',
      block: { first: 'the test command did not run or was killed', attempt: 1, outside: true },
    },
    {
      name: 'exit 1 on all three attempts',
      results: [FAIL, FAIL, FAIL],
      buildHeads: HEADS,
      starts: ['plan-1', 'build-1', 'build-2', 'build-3'],
      testRuns: 3,
      outcome: 'released',
      block: { first: 'the test command failed on attempt 3', attempt: 3, outside: false },
    },
    {
      name: 'exit 1 twice, then a timeout on attempt 3',
      results: [FAIL, FAIL, KILLED],
      buildHeads: HEADS,
      starts: ['plan-1', 'build-1', 'build-2', 'build-3'],
      testRuns: 3,
      outcome: 'released',
      block: { first: 'the test command was killed after its timeout', attempt: 3, outside: true },
    },
    {
      name: 'exit 1, then a Build that commits nothing',
      results: [FAIL],
      buildHeads: [],
      starts: ['plan-1', 'build-1', 'build-2'],
      testRuns: 1,
      outcome: 'released',
      block: {
        first: 'the build changed nothing after the test command failed',
        attempt: 2,
        outside: false,
      },
    },
  ]

  it.each(ROWS)('AC1–AC3, AC7, AC9, AC10, AC15, AC19: $name', async (row) => {
    const h = harness({ testResults: row.results, buildHeads: row.buildHeads })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe(row.outcome)
    expect(starts(h)).toEqual(row.starts)
    expect(h.testRuns).toHaveLength(row.testRuns)
    expect(JSON.stringify(h.runEnd()?.payload ?? {})).not.toContain('Verify run')
    if (row.outcome === 'review')
      expect(h.runEnd()).toMatchObject({ payload: { outcome: 'review' } })
    else expect(h.runEnd()).toBeUndefined()

    const events = h.of('tool_call').filter((e) => e.tool === 'test_command')
    expect(events).toHaveLength(row.testRuns)
    events.forEach((e, i) => {
      const result = row.results[i] ?? PASS
      expect(e.status).toBe(result.exitCode === 0 ? 'ok' : 'error')
      expect(e.payload).toMatchObject({
        exit_code: result.exitCode,
        timed_out: result.timedOut ?? false,
      })
    })

    if (row.failing !== undefined) {
      const second = h.checkpoints().find((c) => c.stage === 'build' && c.attempt === 2)
      expect(second?.failing_report_id).toBe(row.failing)
    }
    if (row.block === undefined) {
      expect(blocks(h)).toEqual([])
      return
    }
    const [block, ...more] = blocks(h)
    expect(more).toEqual([])
    expect(block).toMatchObject({ cause: 'step_failed', stage: 'tests', command: 'npm test' })
    const output = block?.output ?? ''
    expect(output.startsWith(row.block.first)).toBe(true)
    expect(output.endsWith(instruction(h))).toBe(true)
    if (row.block.outside) expect(output).toContain(`${OUTSIDE}\n${instruction(h)}`)
    else expect(output).not.toContain('If the cause was outside the code')
    expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: row.block.attempt })
    if (row.block.attempt === 3 && row.block.first.includes('failed'))
      expect(output).toContain('exit code: 1')
    const phaseEnds = h.calls.filter((c) => c.startsWith('end build-2'))
    if (row.block.first.includes('changed nothing')) expect(phaseEnds).toEqual(['end build-2 ok'])
  })

  const SLEPT = 954_000
  const slept = (result: Result) => ({ ...result, sleptMs: SLEPT })
  const failedWith = (exit_code: number | null, timed_out: boolean) => ({
    exit_code,
    timed_out,
    timeout_seconds: 1800,
    slept_ms: SLEPT,
  })

  it('AC5: the test command’s event carries the slept time', async () => {
    const h = harness({ testResults: [slept(PASS)] })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    const event = h.of('tool_call').find((e) => e.tool === 'test_command')
    expect(event?.payload).toMatchObject({ slept_ms: SLEPT })
  })

  it.each([
    { name: 'a timeout', results: [slept(KILLED)], says: failedWith(null, true) },
    {
      name: 'a failure on the last attempt',
      results: [slept(FAIL), slept(FAIL), slept(FAIL)],
      says: failedWith(1, false),
    },
    {
      name: 'a Build that committed nothing',
      results: [slept(FAIL)],
      buildHeads: [],
      says: failedWith(1, false),
    },
    {
      name: 'a missing prerequisite',
      results: [slept({ exitCode: 1, output: 'Docker is not installed.\n' })],
      says: { cause: 'cannot_run', slept_ms: SLEPT },
    },
    {
      name: 'a refusal line',
      results: [slept({ exitCode: 1, output: "You've hit your session limit\n" })],
      says: { cause: 'refused', slept_ms: SLEPT },
    },
  ])('AC7: the block after $name says how long the machine slept', async (row) => {
    const h = harness({ testResults: row.results, buildHeads: row.buildHeads ?? HEADS })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(blocks(h)).toMatchObject([row.says])
  })

  it('AC8: the facts of the failed command outlive a release and a Resume', async () => {
    const h = harness({ testResults: [slept(FAIL)], acts: { 'build-2': ['paused', 'ok'] } })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(blocks(h)).toEqual([])
    const project = { ...RUN.project, test_timeout_seconds: 60 }
    const work = { ...resumed(h.checkpoints().at(-1)!), run: { ...RUN, project } }
    expect(await carryOut(work, h.deps)).toBe('released')
    expect(blocks(h)).toMatchObject([failedWith(1, false)])
  })

  it('AC10: a failure after a sleep goes back to Build like any other', async () => {
    const h = harness({
      testResults: [slept(FAIL)],
      acts: { 'build-2': ['paused'] },
      buildHeads: HEADS,
    })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.testRuns).toHaveLength(1)
    expect(blocks(h)).toEqual([])
    expect(starts(h)).toEqual(['plan-1', 'build-1', 'build-2'])
    expect(h.handoffs['build-2']).toContain('The machine slept for 15 min 54 s')
  })

  const LONG = 'FIRST-LINE\n' + 'x'.repeat(30_000) + '\nLAST-LINE'
  it('AC4: the report keeps the end of a long output and names the rules', async () => {
    const h = withPlan(
      harness({
        testResults: [{ exitCode: 1, output: LONG, truncated: false }],
        acts: { 'build-2': ['paused'] },
        buildHeads: HEADS,
      }),
    )
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    const report = h.handoffs['build-2'] ?? ''
    expect(report).toContain('`npm test`')
    expect(report).toContain('exit code: 1')
    expect(report).toContain('[output cut to its end]')
    expect(report).toContain('LAST-LINE')
    expect(report).not.toContain('FIRST-LINE')
    expect(report).toContain("changing only the plan's files")
    expect(report).toContain('say so in your summary')
    expect(existsSync(join(dir(h), 'test-command-report.md'))).toBe(true)
  })

  it.each([
    { truncated: true, cut: true },
    { truncated: false, cut: false },
  ])('AC5: a short output with truncated $truncated', async ({ truncated, cut }) => {
    const h = harness({
      testResults: [{ exitCode: 1, output: 'short', truncated }],
      acts: { 'build-2': ['paused'] },
      buildHeads: HEADS,
    })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    const report = h.handoffs['build-2'] ?? ''
    expect(report.includes('[output cut to its end]')).toBe(cut)
  })

  it('AC6: a missing report file gives the fixed text', async () => {
    const h = withPlan(harness({ acts: { 'build-2': ['paused'] } }))
    const cp = { ...checkpoint('build', 2), failing_report_id: TEST_FAILED }
    await carryOut(resumed(cp), h.deps)
    expect(h.handoffs['build-2']).toContain('The test command `npm test` failed')
  })

  it('AC8: a run blocked on attempt 3 tests again on Resume, and opens the pull request', async () => {
    const h = withPlan(harness({}))
    const cp = { ...checkpoint('tests', 3), failing_report_id: TEST_FAILED }
    expect(await carryOut(resumed(cp), h.deps)).toBe('review')
    expect(h.testRuns).toHaveLength(1)
    expect(starts(h)).toEqual(['verify-3'])
  })

  it('AC20 and AC21: a Resume at tests with HEAD unchanged runs the test command', async () => {
    const h = withPlan(harness({}))
    mkdirSync(dir(h), { recursive: true })
    writeFileSync(join(dir(h), 'gate-head.txt'), 'abc123')
    const cp = { ...checkpoint('tests', 2), failing_report_id: TEST_FAILED }
    expect(await carryOut(resumed(cp), h.deps)).toBe('review')
    expect(h.testRuns).toHaveLength(1)
    expect(blocks(h)).toEqual([])
    expect(starts(h)).toEqual(['verify-2'])
  })

  it('R14: a Build that leaves only uncommitted changes, HEAD unchanged, blocks', async () => {
    const h = harness({ testResults: [FAIL], trees: [{}, { uncommitted: ['src/retry.ts'] }] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.testRuns).toHaveLength(1)
    const [block] = blocks(h)
    expect(
      block?.output?.startsWith('the build changed nothing after the test command failed\n'),
    ).toBe(true)
  })

  it('R14: with no gate-head.txt a Build is not checked', async () => {
    const h = withPlan(harness({}))
    const cp = { ...checkpoint('build', 2), failing_report_id: TEST_FAILED }
    expect(await carryOut(resumed(cp), h.deps)).toBe('review')
    expect(blocks(h)).toEqual([])
    expect(h.testRuns).toHaveLength(1)
  })

  describe('a Build that a failed Verify started and that changed nothing', () => {
    type H = ReturnType<typeof harness>
    interface Row {
      name: string
      script: Script
      /** Run on the end of Build 2, to change what the runner then finds. */
      onBuild2?: (h: H, record: PhaseRecord) => void
      stops: boolean
    }
    const ROWS: Row[] = [
      { name: 'nothing changed', script: {}, stops: true },
      {
        name: 'the only uncommitted path is listed in excluded-paths.json',
        script: { trees: [{}, { uncommitted: ['setup.out'] }] },
        onBuild2: (h) => seed(h, { 'excluded-paths.json': '["setup.out"]' }),
        stops: true,
      },
      {
        name: 'the Build saves a build_report entry',
        script: {},
        onBuild2: (h, record) =>
          h.artifacts.push({
            id: 'br-2',
            kind: 'build_report',
            phase_id: record.phaseId,
            body_md: '-',
            uri: null,
            data: { tests: [], base_runs: [] },
          }),
        stops: false,
      },
      {
        name: 'the Build leaves an uncommitted path outside excluded-paths.json',
        script: { trees: [{}, { uncommitted: ['src/retry.ts'] }] },
        stops: false,
      },
      {
        name: 'the Build makes a new commit',
        script: { buildHeads: [undefined, 'head-2'] },
        stops: false,
      },
      {
        name: 'the base moved after the tested mark',
        script: { fetchTo: [undefined, ORIGIN] },
        stops: false,
      },
      {
        name: 'no gate-head.txt',
        script: {},
        onBuild2: (h) => rmSync(file(h, 'gate-head.txt'), { force: true }),
        stops: false,
      },
      {
        name: 'no tested mark',
        script: {},
        onBuild2: (h) => {
          for (const name of readdirSync(dir(h)))
            if (name.includes('tested')) rmSync(file(h, name), { force: true })
        },
        stops: false,
      },
    ]
    const file = (h: H, name: string) => join(dir(h), name)
    const seed = (h: H, files: Record<string, string>) => {
      mkdirSync(dir(h), { recursive: true })
      for (const [name, text] of Object.entries(files)) writeFileSync(file(h, name), text)
    }

    const run = async (row: Row) => {
      const h = harness({ verdicts: ['fail', 'pass'], ...row.script })
      const end = h.deps.phases.end
      h.deps.phases.end = async (record, ok, ...rest) => {
        if (record.phase === 'build' && record.attempt === 2) row.onBuild2?.(h, record)
        return end(record, ok, ...rest)
      }
      const outcome = await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
      return { h, outcome }
    }

    it.each(ROWS)('AC1, AC4, AC5: $name', async (row) => {
      const { h, outcome } = await run(row)
      if (row.stops) {
        expect(outcome).toBe('failed')
        expect(h.testRuns).toHaveLength(1)
        expect(starts(h).filter((c) => c.startsWith('verify'))).toEqual(['verify-1'])
      } else {
        expect(outcome).toBe('review')
        expect(h.testRuns).toHaveLength(2)
        expect(starts(h).filter((c) => c.startsWith('verify'))).toEqual(['verify-1', 'verify-2'])
      }
    })

    it('AC3, AC7: the run ends with the reason, and Build 2 is recorded succeeded', async () => {
      const { h } = await run(ROWS[0] as Row)
      expect(h.runEnd()).toMatchObject({
        payload: {
          outcome: 'failed',
          reason: unchangedBuildReason(2, 1, [{ id: 'AC1', status: 'fail' }], 'build-2 done'),
        },
      })
      expect(h.calls).toContain('end build-2 ok')
      expect(starts(h)).not.toContain('build-3')
    })
  })

  describe('a Verify that finds the test command not passing', () => {
    const verifyAt = (attempt: number, phase?: string) =>
      resumed(checkpoint('verify', attempt, phase))

    it('AC11: a failure sends Build round without a verify phase', async () => {
      const h = withPlan(harness({ testResults: [FAIL], buildHeads: [undefined, 'head-2'] }))
      await carryOut(verifyAt(1), h.deps)
      expect(starts(h)).toEqual(['build-2', 'verify-2'])
      expect(h.checkpoints().filter((c) => c.stage === 'verify' && c.attempt === 1)).toEqual([])
      expect(h.handoffs['build-2']).toContain('exit code: 1')
      expect(h.checkpoints().find((c) => c.stage === 'build')?.failing_report_id).toBe(
        'test_command',
      )
    })

    it('AC12: a timeout blocks at tests, naming no phase', async () => {
      const h = withPlan(harness({ testResults: [KILLED] }))
      expect(await carryOut(verifyAt(1), h.deps)).toBe('released')
      expect(starts(h)).toEqual([])
      expect(blocks(h)).toMatchObject([{ cause: 'step_failed', stage: 'tests' }])
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 1, phase_id: null })
    })

    it('AC13: a recorded phase whose session is gone ends failed, and is not restarted', async () => {
      const h = withPlan(
        harness({
          acts: { 'verify-1': ['gone'] },
          testResults: [FAIL],
          buildHeads: [undefined, 'head-2'],
        }),
      )
      await carryOut(verifyAt(1, 'ph'), h.deps)
      expect(h.calls).toContain('end verify-1 failed')
      expect(h.restarts).toEqual([])
      expect(starts(h)[0]).toBe('build-2')
      // Written before anything else: a runner that dies now resumes at Build, not at the ended phase.
      expect(h.checkpoints()[0]).toMatchObject({
        stage: 'build',
        attempt: 2,
        phase_id: null,
        failing_report_id: 'test_command',
      })
    })

    it('AC14: on attempt 3 the same ends the phase and blocks', async () => {
      const h = withPlan(harness({ acts: { 'verify-3': ['gone'] }, testResults: [FAIL] }))
      expect(await carryOut(verifyAt(3, 'ph'), h.deps)).toBe('released')
      expect(h.calls).toContain('end verify-3 failed')
      expect(h.restarts).toEqual([])
      expect(blocks(h)).toMatchObject([{ cause: 'step_failed', stage: 'tests' }])
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 3, phase_id: null })
    })
  })

  describe('a test command that cannot run', () => {
    const PREREQUISITE_INSTRUCTION =
      'Fix this machine as the output says, for example start Docker or install Chromium, then Resume. Resume runs the command again as it is.'
    const CHANGE_INSTRUCTION =
      "Change this task's test command on its card, or the project's in Settings, then Resume. Resume takes the task's chosen command, else the project's default, and checks it again."
    const DOCKER: Result = { exitCode: 1, output: '✗ Docker is installed but not running.\n' }
    const CHROMIUM: Result = { exitCode: 1, output: 'ok\n✗ Chromium cannot start.\n' }
    const withBlocks = (h: ReturnType<typeof harness>) => blocks(h) as Record<string, unknown>[]

    it('AC4: the Docker line blocks at tests, with no report and no Build', async () => {
      const h = harness({ testResults: [DOCKER], buildHeads: HEADS })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
      expect(starts(h)).toEqual(['plan-1', 'build-1'])
      expect(h.testRuns).toHaveLength(1)
      const [block, ...more] = withBlocks(h)
      expect(more).toEqual([])
      expect(block).toMatchObject({
        cause: 'cannot_run',
        stage: 'tests',
        missing: 'prerequisite',
        command: 'npm test',
        message: 'Docker is installed but not running.',
      })
      const output = String(block?.output)
      expect(
        output.startsWith(
          'the test command could not run: this machine lacks something it needs\n',
        ),
      ).toBe(true)
      expect(output.endsWith(PREREQUISITE_INSTRUCTION)).toBe(true)
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 1 })
      expect(existsSync(join(dir(h), 'test-command-report.md'))).toBe(false)
    })

    it('AC5: a Chromium line on attempt 2 blocks there, and build-3 never starts', async () => {
      const h = harness({ testResults: [FAIL, CHROMIUM], buildHeads: HEADS })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
      expect(starts(h)).not.toContain('build-3')
      expect(withBlocks(h)).toMatchObject([{ cause: 'cannot_run', stage: 'tests' }])
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 2 })
    })

    it('AC6: a refusal line beside the Docker line still blocks as refused', async () => {
      const h = harness({
        testResults: [
          { exitCode: 1, output: "You've hit your session limit\n✗ Docker is not installed.\n" },
        ],
        buildHeads: HEADS,
      })
      await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
      expect(withBlocks(h)).toMatchObject([{ cause: 'refused' }])
    })

    it('AC7: a Verify started afresh does not start when the command lacks Chromium', async () => {
      const h = withPlan(harness({ testResults: [CHROMIUM] }))
      expect(await carryOut(resumed(checkpoint('verify', 1)), h.deps)).toBe('released')
      expect(starts(h)).toEqual([])
      expect(withBlocks(h)).toMatchObject([{ cause: 'cannot_run', stage: 'tests' }])
    })

    it('AC9: a missing script blocks in prepare, with no phase and no test run', async () => {
      const h = harness({
        commandCheck: 'real',
        worktreeFiles: { 'package.json': JSON.stringify({ scripts: { build: 'x' } }) },
      })
      expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
      expect(starts(h)).toEqual([])
      expect(h.testRuns).toEqual([])
      const [block, ...more] = withBlocks(h)
      expect(more).toEqual([])
      expect(block).toMatchObject({
        cause: 'cannot_run',
        stage: 'prepare',
        missing: 'command',
        command: 'npm test',
        message: 'package.json has no script `test`.',
      })
      expect(String(block?.output).endsWith(CHANGE_INSTRUCTION)).toBe(true)
      expect(String(block?.output).startsWith('package.json has no script `test`.\n')).toBe(true)
    })

    it('AC9: the check runs once, with the run’s command', async () => {
      const h = harness({ testResults: [PASS] })
      await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
      expect(h.checks).toEqual(['npm test'])
    })

    it('AC10: a command that passes the check and then misses its script goes to Build', async () => {
      const h = harness({
        testResults: [{ exitCode: 1, output: 'npm error Missing script: "test"\n' }],
        buildHeads: HEADS,
      })
      await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
      const second = h.checkpoints().find((c) => c.stage === 'build' && c.attempt === 2)
      expect(second?.failing_report_id).toBe(TEST_FAILED)
      expect(withBlocks(h).filter((b) => b.cause === 'cannot_run')).toEqual([])
    })
  })
})

describe('the fourth attempt, and the reasons a run ends with', () => {
  const go = (script: Script) => {
    const h = harness(script)
    return { h, done: carryOut(START as Extract<Work, { kind: 'start' }>, h.deps) }
  }
  const startsOf = (h: ReturnType<typeof harness>) =>
    h.calls.filter((c) => c.startsWith('start ')).map((c) => c.slice('start '.length))
  const F = { exitCode: 1 }
  const P = { exitCode: 0 }
  const HEADS = [undefined, 'head-2', 'head-3', 'head-4', 'head-5']
  const reason = (h: ReturnType<typeof harness>) =>
    (h.runEnd()?.payload as { reason?: string } | undefined)?.reason

  it('AC1: a failed Verify on attempt 3 after runner retries starts attempt 4', async () => {
    const { h, done } = go({
      testResults: [F, F, P, P],
      verdicts: ['fail', 'pass'],
      buildHeads: HEADS,
    })
    expect(await done).toBe('review')
    expect(startsOf(h)).toEqual([
      'plan-1',
      'build-1',
      'build-2',
      'build-3',
      'verify-3',
      'build-4',
      'verify-4',
    ])
    expect(h.handoffs['build-4']).toContain('<verify_report>')
    expect(h.handoffs['build-4']).toContain('| AC1 | fail |')
  })

  it('AC2: three failed Verify runs end the run on attempt 3', async () => {
    const { h, done } = go({
      buildHeads: [undefined, 'head-2', 'head-3'],
      verdicts: ['fail', 'fail', 'fail'],
    })
    expect(await done).toBe('failed')
    expect(startsOf(h)).not.toContain('build-4')
    expect(reason(h)).toBe('verify failed on attempt 3, after 3 Verify runs: AC1')
  })

  it('AC3: a failed Verify on attempt 4 ends the run', async () => {
    const { h, done } = go({
      testResults: [F, F, P, P],
      verdicts: ['fail', 'fail'],
      buildHeads: HEADS,
    })
    expect(await done).toBe('failed')
    expect(startsOf(h).at(-1)).toBe('verify-4')
    expect(startsOf(h)).not.toContain('build-5')
    expect(reason(h)).toBe('verify failed on attempt 4, after 2 Verify runs: AC1')
  })

  it('AC4: a Build the test command started is judged, and a failure starts attempt 4', async () => {
    const { h, done } = go({
      testResults: [P, F, P, P],
      verdicts: ['fail', 'fail', 'pass'],
      buildHeads: HEADS,
    })
    expect(await done).toBe('review')
    expect(startsOf(h)).toContain('build-4')
  })

  it('AC9: a Verify that saves two reports counts once', async () => {
    const { h, done } = go({
      testResults: [F, F, P, P],
      verdicts: ['fail-twice', 'fail'],
      buildHeads: HEADS,
    })
    expect(await done).toBe('failed')
    expect(reason(h)).toBe('verify failed on attempt 4, after 2 Verify runs: AC1')
  })

  it('AC6: three Builds with no commit end the run with their own reason', async () => {
    const { h, done } = go({ commits: [0, 0, 0] })
    expect(await done).toBe('failed')
    expect(reason(h)).toBe('the build made no commit on attempt 3')
  })

  interface Row {
    name: string
    script: Script
    reason?: string
    blocked?: { first: string }
  }
  // Attempt 3 is a Build the test command started, whose Verify failed, so attempt 4 follows.
  const TO_4 = { verdicts: ['fail' as const], buildHeads: HEADS }
  const ROWS: Row[] = [
    {
      name: 'the test command fails on attempt 4',
      script: { ...TO_4, testResults: [F, F, P, F] },
      blocked: { first: 'the test command failed on attempt 4' },
    },
    {
      name: 'Build 4 makes no commit',
      script: { ...TO_4, testResults: [F, F, P], commits: [1, 1, 1, 0] },
      reason: 'the build made no commit on attempt 4',
    },
    {
      name: 'Build 4 changes a file the run does not allow',
      script: {
        ...TO_4,
        testResults: [F, F, P],
        trees: [{}, {}, {}, { committed: ['src/extra.ts'] }],
      },
      blocked: { first: 'the build changed files the run does not allow, on attempt 4' },
    },
    {
      name: 'the rebase conflicts on attempt 4',
      script: {
        ...TO_4,
        testResults: [F, F, P],
        fetchTo: [undefined, undefined, undefined, ORIGIN],
        conflicts: [['src/a.ts']],
      },
    },
  ]
  it.each(ROWS)('AC5: $name', async (row) => {
    const { h, done } = go(row.script)
    const out = await done
    expect(startsOf(h)).toContain('build-4')
    expect(startsOf(h)).not.toContain('build-5')
    if (row.reason !== undefined) {
      expect(out).toBe('failed')
      expect(reason(h)).toBe(row.reason)
    } else {
      expect(out).toBe('released')
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 4 })
    }
    if (row.blocked !== undefined) {
      const block = h
        .of('error')
        .map((e) => e.payload as { output?: string })
        .find((p) => p.output !== undefined)
      expect(block?.output?.startsWith(row.blocked.first)).toBe(true)
    }
  })

  it('AC7: every block of three failing attempts says attempt 3 and the files gate', async () => {
    const { h, done } = go({ testResults: [F, F, F], buildHeads: HEADS })
    expect(await done).toBe('released')
    const out = h.of('error').map((e) => (e.payload as { output?: string }).output ?? '')
    expect(out.length).toBeGreaterThan(0)
    for (const o of out) {
      expect(o.startsWith('the test command failed on attempt 3')).toBe(true)
      expect(o.endsWith('blocks the run at the files gate.')).toBe(true)
    }
  })

  const REMINDER = REMINDER_TEXT
  interface HandoffRow {
    name: string
    script: Script
  }
  const RUNNER_ROWS: HandoffRow[] = [
    { name: 'test_command', script: { testResults: [F, P], buildHeads: HEADS } },
    { name: 'files_gate', script: { trees: [{ committed: ['src/extra.ts'] }, {}] } },
    { name: 'base_conflict', script: { fetchTo: [ORIGIN], conflicts: [['src/a.ts']] } },
    { name: 'no_commit', script: { commits: [0, 1] } },
  ]
  it.each(RUNNER_ROWS)('AC10: a build started by $name ends with the reminder', async (row) => {
    const { h, done } = go(row.script)
    await done
    const handoff = h.handoffs['build-2'] ?? ''
    const body = handoff.slice(
      handoff.indexOf('<verify_report>'),
      handoff.indexOf('</verify_report>'),
    )
    expect(body.trimEnd().endsWith(REMINDER)).toBe(true)
  })

  it('AC10: the reminder follows the undone paths', async () => {
    const h = withPlan(harness({ acts: { 'build-2': ['paused'] } }))
    mkdirSync(RUN_DIR(h.home), { recursive: true })
    writeFileSync(join(RUN_DIR(h.home), 'undone-paths.json'), '["a.ts"]')
    const work = {
      ...resume({ ...checkpoint('build', 2), failing_report_id: 'test_command' }, INTERRUPTED),
      run: RUN,
    } as Extract<Work, { kind: 'resume' }>
    await carryOut(work, h.deps)
    const paragraph =
      'The runner undid these paths the build left uncommitted:\na.ts\nOnly committed work is tested, shown in the diff and pushed.'
    expect(h.handoffs['build-2']).toContain(`${paragraph}\n\n${REMINDER}`)
  })

  it('AC9: a Verify 1 handoff holds the entry Build 1 saved under attempt 1', async () => {
    const h = harness({})
    const end = h.deps.phases.end
    h.deps.phases.end = async (record, ok, ...rest) => {
      if (record.phase === 'build')
        h.artifacts.push({
          id: 'br-1',
          kind: 'build_report',
          phase_id: record.phaseId,
          body_md: '-',
          uri: null,
          data: {
            tests: [
              { name: 'a > b', reason: 'refactor', why: 'only moved', changed_assertions: false },
            ],
            base_runs: [],
          },
        })
      return end(record, ok, ...rest)
    }
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['verify-1']).toContain(
      '<build_reports>\n<build_report attempt="1">\n<test name="a &gt; b" reason="refactor" why="only moved" changed_assertions="no"/>\n</build_report>\n</build_reports>',
    )
    expect(h.handoffs['plan-1']).not.toContain('<build_reports>')
    expect(h.handoffs['build-1']).not.toContain('<build_reports>')
  })

  it('a Verify 1 handoff holds the base run Build 1 saved under attempt 1', async () => {
    const h = harness({})
    const end = h.deps.phases.end
    const baseRun = {
      criterion: 'AC1',
      command: 'sh tally.sh',
      base_commit: 'abc1234',
      runs: 3,
      passed: 3,
      failed: 0,
      quoted_lines: ['runs 3 passed 3 failed 0'],
    }
    h.deps.phases.end = async (record, ok, ...rest) => {
      if (record.phase === 'build')
        h.artifacts.push({
          id: 'br-1',
          kind: 'build_report',
          phase_id: record.phaseId,
          body_md: '-',
          uri: null,
          data: { tests: [], base_runs: [baseRun] },
        })
      return end(record, ok, ...rest)
    }
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['verify-1']).toContain(
      '<build_reports>\n<build_report attempt="1">\n<base_run criterion="AC1" command="sh tally.sh" base_commit="abc1234" runs="3" passed="3" failed="0">\n<line>runs 3 passed 3 failed 0</line>\n</base_run>\n</build_report>\n</build_reports>',
    )
  })

  it('a Verify 1 handoff marks a report Build 1 saved before base runs existed legacy', async () => {
    const h = harness({})
    const end = h.deps.phases.end
    h.deps.phases.end = async (record, ok, ...rest) => {
      if (record.phase === 'build')
        h.artifacts.push({
          id: 'br-1',
          kind: 'build_report',
          phase_id: record.phaseId,
          body_md: '-',
          uri: null,
          data: { tests: [{ name: 'n', reason: 'refactor', why: 'w' }] },
        })
      return end(record, ok, ...rest)
    }
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['verify-1']).toContain('<build_report attempt="1" legacy="yes">\n<test ')
  })

  it('AC14: the reminder asks for the proof through the tool', () => {
    expect(REMINDER).not.toContain('closing paragraph')
    expect(REMINDER).not.toMatch(/[<>]/)
    expect(REMINDER).toBe(
      'This round was started by the runner, not by Verify, so no Verify has checked the latest Build’s proof that each test the branch adds or changes was seen failing. Besides fixing what this report names, save that proof with save_build_report for every such test that no entry in the build reports proves, running it against the base’s code as your instructions say.',
    )
  })

  it('AC11: a Build after a failed Verify, and the first Build, carry no reminder', async () => {
    const { h, done } = go({ verdicts: ['fail', 'pass'] })
    await done
    expect(h.handoffs['build-2']).toContain('<verify_report>')
    expect(h.handoffs['build-2']).not.toContain(REMINDER)
    expect(h.handoffs['build-1']).not.toContain(REMINDER)
  })
})

describe('a continuing run (AIDP-59)', () => {
  const S = 's'.repeat(40)
  const NEW = 'n'.repeat(40)
  const PR_URL = 'https://github.com/owner/pay/pull/7'
  const CONT: RunWork = {
    ...RUN,
    number: 2,
    note: 'fix the <comment>',
    kept_plan: { artifact_id: 'plan-1', from_run: 1 },
    continues: {
      run: 1,
      branch: 'board/PAY-1-r1',
      pr_number: 7,
      pr_url: PR_URL,
      chain: [{ id: 'run-1', number: 1 }],
    },
  }
  const START_CONT: Extract<Work, { kind: 'start' }> = {
    kind: 'start',
    run: CONT,
    allowed_files: ['src/retry.ts', 'src/old.ts'],
    approved_migrations: [],
  }
  const LEASE = `--force-with-lease=refs/heads/board/PAY-1-r1:${S} -u origin board/PAY-1-r1`

  /** The harness with the git calls of a continuing run added to its fakes. */
  function continuing(
    script: Script,
    options: { states?: string[]; leaseFails?: boolean; viewFails?: boolean } = {},
  ) {
    const h = harness({ branch: 'board/PAY-1-r1', ...script })
    withPlan(h)
    const seen: string[] = []
    const bodies: string[] = []
    let views = 0
    Object.assign(h.deps.git, {
      prepareContinuingWorktree: async (_repo: string, branch: string, dir: string) => {
        mkdirSync(dir, { recursive: true })
        seen.push(`continue ${branch}`)
        return S
      },
      pushLeased: async (_dir: string, branch: string, expected: string) => {
        seen.push(`lease ${branch} ${expected}`)
        if (options.leaseFails === true)
          throw new GitError(
            `git push --force-with-lease=refs/heads/${branch}:${expected}`,
            'stale info',
          )
      },
      prState: async () => {
        if (options.viewFails === true) throw new GitError('gh pr view 7', 'gh: not logged in')
        seen.push('pr view')
        return options.states?.[views++] ?? 'OPEN'
      },
      editPrBody: async (
        _dir: string,
        pr: { number: number; githubRepo: string; body: string },
      ) => {
        seen.push(`pr edit ${pr.number} --repo ${pr.githubRepo} --body-file -`)
        bodies.push(pr.body)
      },
    })
    return { h, seen, bodies }
  }
  it('AC11 (taken names): a continuing run asks origin for no name and pushes with its lease', async () => {
    const { h, seen } = continuing({ commits: [0], buildHeads: [NEW], taken: ['board/PAY-1-r1'] })
    expect(await carryOut(START_CONT, h.deps)).toBe('review')
    expect(h.order).not.toContain('origin names')
    expect(h.order).not.toContain('origin check')
    expect(h.sent.filter((e) => e.tool === 'branch_named')).toHaveLength(0)
    expect(seen).toContain(`lease board/PAY-1-r1 ${S}`)
    expect(h.runEnd()).toMatchObject({ payload: { branch: 'board/PAY-1-r1' } })
  })

  const NOTE_TAG = '<changes_note>\nfix the &lt;comment&gt;\n</changes_note>'

  it('AC4: the push stage blocks for a continuing run, nothing leased', async () => {
    const { h, seen } = continuing({ buildHeads: [NEW], branchAfterVerify: 'fix/other' })
    expect(await carryOut(START_CONT, h.deps)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'push',
      command: 'git checkout',
    })
    expect(seen.some((c) => c.startsWith('lease'))).toBe(false)
  })

  it('AC3: the first tests round of a continuing run is given no commit', async () => {
    const { h } = continuing({ commits: [0], buildHeads: [NEW] })
    await carryOut(START_CONT, h.deps)
    expect(h.testOptions).toHaveLength(1)
    expect(JSON.stringify(h.testOptions[0])).not.toContain('BOARD_TESTS_PASSED_AT')
  })

  it('AC6/AC10: works on the branch at S, sends with the lease, and edits the body', async () => {
    const { h, seen, bodies } = continuing({ commits: [0], buildHeads: [NEW] })
    expect(await carryOut(START_CONT, h.deps)).toBe('review')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start build-1',
      'start verify-1',
    ])
    expect(seen).toEqual([
      'pr view',
      'continue board/PAY-1-r1',
      'pr view',
      `lease board/PAY-1-r1 ${S}`,
      'pr edit 7 --repo owner/pay --body-file -',
    ])
    expect(h.gitCalls.some((c) => c.startsWith('worktree '))).toBe(false)
    expect(h.gitCalls).not.toContain('create pr')
    expect(h.gitCalls).not.toContain('find pr')
    expect(bodies[0]).toMatch(
      /^PAY-1, run 2, spec v1\.\n\n.*## Verify report\n\n\| AC1 \| pass \|\n$/s,
    )
    expect(h.runEnd()).toMatchObject({
      payload: { outcome: 'review', pr_number: 7, pr_url: PR_URL, branch: 'board/PAY-1-r1' },
    })
    expect(readFileSync(join(h.home, 'runs', RUN.id, 'allowed-files.json'), 'utf8')).toBe(
      '["src/retry.ts","src/old.ts"]',
    )
    expect(LEASE).toContain(S)
  })

  it('AC9: a managed project’s send-back rewrites the body without a board fact', async () => {
    const { h, bodies } = continuing({ commits: [0], buildHeads: [NEW], boardProjectKey: 'AIDP' })
    expect(await carryOut(START_CONT, h.deps)).toBe('review')
    expect(bodies[0]).toMatch(/^[^]*## Verify report\n\n\| AC1 \| pass \|\n$/)
    for (const fact of ['PAY-1', 'run 2', 'spec v1']) expect(bodies[0]).not.toContain(fact)
    expect(h.runEnd()).toMatchObject({ payload: { branch: 'board/PAY-1-r1' } })
  })

  it('AC6: a first run in the same suite sends with no lease', async () => {
    const h = harness({})
    await carryOut(START, h.deps)
    expect(h.gitCalls).toContain(`push ${BRANCH}`)
  })

  it('AC7: a refused leased send blocks the run as step_failed at the push stage', async () => {
    const { h } = continuing({ buildHeads: [NEW] }, { leaseFails: true })
    expect(await carryOut(START_CONT, h.deps)).toBe('released')
    const block = h.of('error').at(-1)
    expect(block?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'push',
      output: 'stale info',
    })
    expect(JSON.stringify(block?.payload)).toContain('force-with-lease')
  })

  it('AC8: a Build that leaves HEAD at S goes round with no_commit, then ends', async () => {
    const { h } = continuing({ buildHeads: [S, S, S], commits: [5, 5, 5] })
    expect(await carryOut(START_CONT, h.deps)).toBe('failed')
    expect(h.calls.filter((c) => c.startsWith('start'))).toEqual([
      'start build-1',
      'start build-2',
      'start build-3',
    ])
    expect(h.handoffs['build-2']).toContain('made no commit')
    expect(h.runEnd()).toMatchObject({
      payload: { outcome: 'failed', reason: 'the build made no commit on attempt 3' },
    })
  })

  it('AC9: a merged pull request at prepare starts no Build and sends nothing', async () => {
    const { h, seen } = continuing({}, { states: ['MERGED'] })
    expect(await carryOut(START_CONT, h.deps)).toBe('failed')
    expect(h.calls).toEqual([])
    expect(seen).toEqual(['pr view'])
    expect(h.runEnd()).toMatchObject({
      payload: {
        outcome: 'failed',
        reason:
          'pull request #7 was merged on GitHub while the changes were being made; nothing was pushed',
        pr_state: 'MERGED',
        failure: { cause: 'pr_closed', stage: 'pr', phase: null, attempt: null },
      },
    })
  })

  it('AC9: a closed pull request at the push stage sends nothing and keeps the branch', async () => {
    const { h, seen } = continuing({ buildHeads: [NEW] }, { states: ['OPEN', 'CLOSED'] })
    expect(await carryOut(START_CONT, h.deps)).toBe('failed')
    expect(seen.filter((c) => c.startsWith('lease'))).toEqual([])
    expect(h.gitCalls).not.toContain('delete branch')
    expect(h.runEnd()).toMatchObject({
      payload: {
        outcome: 'failed',
        reason:
          'pull request #7 was closed on GitHub while the changes were being made; nothing was pushed',
        pr_state: 'CLOSED',
      },
    })
  })

  it('R10: a gh that fails on the check blocks the run as step_failed', async () => {
    const { h } = continuing({}, { viewFails: true })
    expect(await carryOut(START_CONT, h.deps)).toBe('released')
    expect(h.calls).toEqual([])
  })

  // A continuing run needs the pull request it continues; a runner without the GitHub CLI blocks
  // it, saying how to go on (AIDP-298).
  const NO_GH =
    'this runner has no GitHub token and no gh, and a continuing run needs one to check its pull request: give git a github.com credential or set BOARD_GITHUB_TOKEN, or install gh, then Resume; or Cancel, which returns the card to Review'

  it('without gh, blocks at prepare naming gh, and starts and sends nothing', async () => {
    const { h, seen } = continuing({ noGh: true, buildHeads: [NEW] })
    expect(await carryOut(START_CONT, h.deps)).toBe('released')
    expect(h.calls).toEqual([])
    expect(seen).toEqual([])
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'prepare',
      command: 'gh pr view',
      output: NO_GH,
    })
    expect(h.runEnd()).toBeUndefined()
  })

  it('without gh, a continuing run resumed at its pr stage blocks naming gh', async () => {
    // The worktree the resume finds is on the branch the run continues.
    const { h, seen } = continuing({ noGh: true, branchNow: 'board/PAY-1-r1' })
    const work = { ...resume(checkpoint('pr', 1), INTERRUPTED), run: CONT }
    expect(await carryOut(work as Extract<Work, { kind: 'resume' }>, h.deps)).toBe('released')
    expect(seen.filter((c) => c.startsWith('pr edit'))).toEqual([])
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'pr',
      command: 'gh pr edit',
      output: NO_GH,
    })
    expect(h.runEnd()).toBeUndefined()
  })

  it('AC11/AC12: Build and Verify carry the note and the reports and summaries of run 1', async () => {
    const { h } = continuing({ buildHeads: [NEW] })
    const own = h.deps.api.getRun.bind(h.deps.api)
    h.deps.api.getRun = async (id: string) =>
      id === 'run-1'
        ? ({
            id,
            status: 'succeeded',
            phases: [
              {
                id: 'p1',
                name: 'build',
                attempt: 2,
                status: 'succeeded',
                summary_md: 'base run: 3 of 3 passed',
              },
              { id: 'p0', name: 'plan', attempt: 1, status: 'succeeded', summary_md: 'planned' },
            ],
            artifacts: [
              {
                id: 'br',
                kind: 'build_report',
                phase_id: 'p1',
                body_md: '',
                uri: null,
                data: {
                  tests: [
                    {
                      name: 'tests/unit/t.test.ts > T',
                      command: 'npx vitest run t',
                      way: 'before_code',
                      failing_line: 'AssertionError',
                    },
                  ],
                },
              },
            ],
          } as never)
        : own(id)
    await carryOut(START_CONT, h.deps)
    for (const key of ['build-1', 'verify-1']) {
      expect(h.handoffs[key]).toContain(NOTE_TAG)
      expect(h.handoffs[key]).not.toContain('<rerun_note>')
      expect(h.handoffs[key]).toContain('<build_report run="1" attempt="2">')
      expect(h.handoffs[key]).toContain('tests/unit/t.test.ts &gt; T')
      expect(h.handoffs[key]).toContain(
        '<summary run="1" phase="build" attempt="2">base run: 3 of 3 passed</summary>',
      )
      expect(h.handoffs[key]).not.toContain('planned</summary>')
    }
  })

  it('Build and Verify carry run 1’s tests but none of its base runs', async () => {
    const { h } = continuing({ buildHeads: [NEW] })
    const own = h.deps.api.getRun.bind(h.deps.api)
    h.deps.api.getRun = async (id: string) =>
      id === 'run-1'
        ? ({
            id,
            status: 'succeeded',
            phases: [{ id: 'p1', name: 'build', attempt: 3, status: 'succeeded', summary_md: 's' }],
            artifacts: [
              {
                id: 'br',
                kind: 'build_report',
                phase_id: 'p1',
                body_md: '',
                uri: null,
                data: {
                  tests: [
                    {
                      name: 'tests/unit/t.test.ts > T',
                      command: 'npx vitest run t',
                      way: 'before_code',
                      failing_line: 'AssertionError',
                    },
                  ],
                  base_runs: [
                    {
                      criterion: 'AC1',
                      command: 'sh tally.sh',
                      base_commit: 'abc1234',
                      runs: 3,
                      passed: 3,
                      failed: 0,
                      quoted_lines: ['runs 3 passed 3 failed 0'],
                    },
                  ],
                },
              },
            ],
          } as never)
        : own(id)
    await carryOut(START_CONT, h.deps)
    for (const key of ['build-1', 'verify-1']) {
      expect(h.handoffs[key]).toContain('<build_report run="1" attempt="3">\n<test ')
      expect(h.handoffs[key]).not.toContain('<base_run ')
    }
  })

  it('a run 1 report saved before base runs existed is not marked legacy', async () => {
    const { h } = continuing({ buildHeads: [NEW] })
    const own = h.deps.api.getRun.bind(h.deps.api)
    h.deps.api.getRun = async (id: string) =>
      id === 'run-1'
        ? ({
            id,
            status: 'succeeded',
            phases: [{ id: 'p1', name: 'build', attempt: 2, status: 'succeeded', summary_md: 's' }],
            artifacts: [
              {
                id: 'br',
                kind: 'build_report',
                phase_id: 'p1',
                body_md: '',
                uri: null,
                data: { tests: [{ name: 'n', reason: 'refactor', why: 'w' }] },
              },
            ],
          } as never)
        : own(id)
    await carryOut(START_CONT, h.deps)
    expect(h.handoffs['verify-1']).toContain('<build_report run="1" attempt="2">\n')
    expect(h.handoffs['verify-1']).not.toContain('legacy=')
  })
})

// Sources: AIDP-14's description (CLI 2.1.287, recorded 2026-10-28 to 2026-11-06); rows marked
// "constructed" were not recorded.
const refused = (kind: Refusal['kind'], rest: Partial<Refusal> = {}): Refusal => ({
  kind,
  message: `${kind} message`,
  api_status: null,
  window: null,
  resets_at: null,
  ...rest,
})
const LIMIT = refused('usage_limit', {
  api_status: 429,
  window: 'five_hour',
  resets_at: '2026-10-31T01:30:00.000Z',
})
const START_RUN = START as Extract<Work, { kind: 'start' }>

describe('a refused phase (AIDP-14)', () => {
  it('AC2: blocks the Build with the refusal, keeps the session, and resumes it', async () => {
    const h = harness({ refusals: { 'build-1': [LIMIT] } })
    expect(await carryOut(START_RUN, h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: {
        blocks: true,
        cause: 'refused',
        stage: 'build',
        refusal: 'usage_limit',
        message: 'usage_limit message',
        api_status: 429,
        window: 'five_hour',
        resets_at: '2026-10-31T01:30:00.000Z',
      },
    })
    expect(h.calls).not.toContain('end build-1 failed')
    expect(h.runEnd()).toBeUndefined()
    const last = h.checkpoints().at(-1)
    expect(last).toMatchObject({ stage: 'build', attempt: 1 })
    expect(last?.phase_id).not.toBeNull()
    expect(last?.session?.id).toBeDefined()

    const again = withPlan(harness({}))
    await carryOut(
      resume(checkpoint('build', 1, 'ph'), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
      again.deps,
    )
    expect(again.calls[0]).toBe(
      'resume build-1: You were interrupted. Continue from where you stopped.',
    )
  })

  const PHASES_AND_KINDS = [
    { phase: 'plan', stage: 'plan', kind: 'sign_in' },
    { phase: 'plan', stage: 'plan', kind: 'billing' },
    { phase: 'build', stage: 'build', kind: 'sign_in' },
    { phase: 'build', stage: 'build', kind: 'billing' },
    { phase: 'verify', stage: 'verify', kind: 'sign_in' },
    { phase: 'verify', stage: 'verify', kind: 'billing' },
  ] as const
  it.each(PHASES_AND_KINDS)(
    'AC3: a $kind refusal blocks $phase',
    async ({ phase, stage, kind }) => {
      const h = harness({ refusals: { [`${phase}-1`]: [refused(kind)] } })
      expect(await carryOut(START_RUN, h.deps)).toBe('released')
      expect(h.of('error').at(-1)).toMatchObject({
        payload: { blocks: true, cause: 'refused', stage, refusal: kind },
      })
      expect(h.runEnd()).toBeUndefined()
      expect(h.sleeps).toEqual([])
    },
  )

  it('AC4: retries an api_error three times, waiting 1, 5 and 15 minutes, then blocks', async () => {
    const api = refused('api_error', { api_status: 529 })
    const h = harness({ refusals: { 'build-1': [api, api, api, api] } })
    expect(await carryOut(START_RUN, h.deps)).toBe('released')
    expect(h.sleeps).toEqual([60_000, 300_000, 900_000])
    const retries = h.of('tool_call').filter((e) => e.tool === 'refusal_retry')
    expect(retries.map((e) => e.target)).toEqual([
      'retry 1 of 3 after 1 min: api_error',
      'retry 2 of 3 after 5 min: api_error',
      'retry 3 of 3 after 15 min: api_error',
    ])
    expect(retries[0]?.payload).toMatchObject({ refusal: 'api_error', api_status: 529 })
    expect(h.calls.filter((c) => c.startsWith('resume build-1'))).toHaveLength(3)
    expect(h.of('error').at(-1)).toMatchObject({
      payload: { blocks: true, cause: 'refused', refusal: 'api_error' },
    })
  })

  it('AC4: a no_result followed by an ok step carries on to the tests, with one retry', async () => {
    const h = harness({ refusals: { 'build-1': [refused('no_result')] } })
    expect(await carryOut(START_RUN, h.deps)).toBe('review')
    expect(h.sleeps).toEqual([60_000])
    expect(h.of('tool_call').filter((e) => e.tool === 'refusal_retry')).toHaveLength(1)
    expect(h.of('error')).toEqual([])
  })

  it('retries once for each configured wait, then blocks', async () => {
    const api = refused('api_error')
    const h = harness({ retryWaitsMs: [10, 20], refusals: { 'build-1': [api, api, api] } })
    expect(await carryOut(START_RUN, h.deps)).toBe('released')
    expect(h.sleeps).toEqual([10, 20])
    expect(h.of('tool_call').filter((e) => e.tool === 'refusal_retry')).toHaveLength(2)
    expect(h.of('error').at(-1)).toMatchObject({
      payload: { blocks: true, cause: 'refused', refusal: 'api_error' },
    })
  })

  it('retries more than three times when more waits are configured', async () => {
    const none = refused('no_result')
    const h = harness({
      retryWaitsMs: [1, 2, 3, 4],
      refusals: { 'build-1': [none, none, none, none] },
    })
    expect(await carryOut(START_RUN, h.deps)).toBe('review')
    expect(h.sleeps).toEqual([1, 2, 3, 4])
    expect(h.of('error')).toEqual([])
  })

  it.each<[string, number[] | undefined, string[]]>([
    [
      'waits under a minute or not whole minutes',
      [200, 90_000, 120_000],
      ['1 of 3 after 200 ms', '2 of 3 after 90000 ms', '3 of 3 after 2 min'],
    ],
    [
      'the default waits',
      undefined,
      ['1 of 3 after 1 min', '2 of 3 after 5 min', '3 of 3 after 15 min'],
    ],
  ])('words each retry’s wait: %s', async (_name, retryWaitsMs, expected) => {
    const api = refused('api_error')
    const h = harness({
      ...(retryWaitsMs === undefined ? {} : { retryWaitsMs }),
      refusals: { 'build-1': [api, api, api] },
    })
    await carryOut(START_RUN, h.deps)
    const retries = h.of('tool_call').filter((e) => e.tool === 'refusal_retry')
    expect(retries.map((e) => e.target)).toEqual(
      expected.map((words) => `retry ${words}: api_error`),
    )
  })

  it('a retry refused with a usage limit blocks at once', async () => {
    const h = harness({ refusals: { 'build-1': [refused('api_error'), LIMIT] } })
    expect(await carryOut(START_RUN, h.deps)).toBe('released')
    expect(h.sleeps).toEqual([60_000])
    expect(h.of('error').at(-1)).toMatchObject({ payload: { refusal: 'usage_limit' } })
  })

  it('a retry that finds its session gone fails the run when the phase held messages', async () => {
    const h = harness({
      refusals: { 'build-1': [refused('api_error')] },
      acts: { 'build-1': ['ok', 'gone'] },
      hasMessages: true,
    })
    expect(await carryOut(START_RUN, h.deps)).toBe('failed')
    expect(h.calls).not.toContain('restart build-1')
    expect(h.runEnd()).toMatchObject({
      payload: { reason: "the run's Claude Code session is gone; Re-run starts again from Plan" },
    })
  })

  it('a retry that finds its session gone with no message starts the phase again', async () => {
    const h = harness({
      refusals: { 'build-1': [refused('api_error')] },
      acts: { 'build-1': ['ok', 'gone', 'ok'] },
      hasMessages: false,
    })
    expect(await carryOut(START_RUN, h.deps)).toBe('review')
    expect(h.calls).toContain('restart build-1')
  })

  it('AC5: a cancel during the wait ends the run cancelled', async () => {
    const h = harness({
      refusals: { 'build-1': [refused('api_error')] },
      onSleep: (_n, { cancel }) => cancel.abort(),
    })
    expect(await carryOut(START_RUN, h.deps)).toBe('cancelled')
    expect(h.runEnd()).toMatchObject({ payload: { outcome: 'cancelled' } })
  })

  it('AC5: a daemon stop during the wait blocks the run as runner_stopped', async () => {
    const h = harness({
      refusals: { 'build-1': [refused('api_error')] },
      onSleep: (_n, { shutdown }) => shutdown.abort(),
    })
    expect(await carryOut(START_RUN, h.deps)).toBe('released')
    expect(h.of('error').at(-1)).toMatchObject({
      payload: { blocks: true, cause: 'runner_stopped', stage: 'build' },
    })
    expect(h.runEnd()).toBeUndefined()
  })
})

describe('a refusal in the test command’s output (AIDP-14, R8)', () => {
  interface Row {
    name: string
    output: string
    /** The refusal the run blocks with; null when the failure goes back to Build as today. */
    kind: 'usage_limit' | 'sign_in' | null
    message?: string
  }
  const LINE = "You've hit your session limit · resets 4:10am (Europe/Minsk)"
  // Rows follow the lines quoted in AIDP-14's description.
  const ROWS: Row[] = [
    { name: 'session limit', output: `ok\n${LINE}\n`, kind: 'usage_limit', message: LINE },
    {
      name: 'weekly limit, indented',
      output: "  \tYou've hit your weekly limit · resets Fri\n",
      kind: 'usage_limit',
      message: "You've hit your weekly limit · resets Fri",
    },
    {
      name: 'failed to authenticate',
      output: 'Failed to authenticate: OAuth session expired\n',
      kind: 'sign_in',
      message: 'Failed to authenticate: OAuth session expired',
    },
    {
      name: 'the text quoted by a test',
      output: `expected: "You've hit your session limit"\n`,
      kind: null,
    },
    {
      name: 'the text in the middle of a line',
      output: 'Error: Failed to authenticate\n',
      kind: null,
    },
    {
      name: 'an application’s own sign-in failure',
      output: 'Failed to authenticate user: invalid token\n',
      kind: null,
    },
  ]
  const noReport = (h: ReturnType<typeof harness>) =>
    existsSync(join(RUN_DIR(h.home), 'test-command-report.md'))
  const starts = (h: ReturnType<typeof harness>) =>
    h.calls.filter((c) => c.startsWith('start ')).map((c) => c.slice(6))

  const stages = [
    { stage: 'the tests stage', work: () => START_RUN, wants: 'plan-1' },
    {
      stage: 'the Verify handoff',
      work: () => resume(checkpoint('verify', 1), INTERRUPTED) as Extract<Work, { kind: 'resume' }>,
    },
  ]
  describe.each(stages)('in $stage', ({ work }) => {
    it.each(ROWS)('$name', async ({ output, kind, message }) => {
      const h = withPlan(
        harness({ testResults: [{ exitCode: 1, output }], buildHeads: [undefined, 'head-2'] }),
      )
      const outcome = await carryOut(work(), h.deps)
      if (kind === null) {
        expect(outcome).toBe('review')
        expect(starts(h)).toContain('build-2')
        expect(noReport(h)).toBe(true)
        return
      }
      expect(outcome).toBe('released')
      expect(h.of('error').at(-1)?.payload).toEqual({
        blocks: true,
        cause: 'refused',
        stage: 'tests',
        refusal: kind,
        message,
        api_status: null,
        window: null,
        resets_at: null,
        slept_ms: 0,
      })
      expect(h.checkpoints().at(-1)).toMatchObject({ stage: 'tests', attempt: 1 })
      expect(starts(h).filter((s) => s.startsWith('build') && s !== 'build-1')).toEqual([])
      expect(noReport(h)).toBe(false)
    })
  })
})

describe('a Build resumed from a refusal after the base moved (AIDP-14, R9)', () => {
  const blockedThenResumed = async (script: Script) => {
    // The resumed process is refused again, so the run stops where the resume left the worktree.
    const h = harness({ refusals: { 'build-1': [LIMIT, LIMIT] }, ...script })
    await carryOut(START_RUN, h.deps)
    const cp = h.checkpoints().at(-1)
    if (cp === undefined) throw new Error('no checkpoint')
    const before = await h.deps.git.head('wt')
    await carryOut(resume(cp, INTERRUPTED) as Extract<Work, { kind: 'resume' }>, h.deps)
    return { h, before }
  }
  const mark = 'resume build-1: '

  it('AC12: starts the message with a note naming both commits, the count and the paths', async () => {
    const { h, before } = await blockedThenResumed({
      fetchTo: [ORIGIN],
      moveTo: { head: 'abc123', commits: 2, paths: ['src/a.ts', 'src/b.ts'] },
    })
    const message = h.calls.find((c) => c.startsWith(mark))?.slice(mark.length) ?? ''
    // Any resume, not only one from a block, so the note does not say why the run stopped.
    expect(message.startsWith('The base branch moved since your last process began.')).toBe(true)
    expect(message).not.toContain('blocked')
    expect(message).toContain(FORK)
    expect(message).toContain(ORIGIN)
    expect(message).toContain('2 commits')
    expect(message).toContain('src/a.ts\nsrc/b.ts')
    expect(message).toContain('was not moved')
    expect(message.endsWith(INTERRUPTED)).toBe(true)
    expect(await h.deps.git.head('wt')).toBe(before)
    expect(h.order).not.toContain('ff')
    expect(h.order).not.toContain('rebase')
  })

  it('lists at most 100 paths, then says how many more', async () => {
    const paths = Array.from({ length: 103 }, (_, i) => `p${i}.ts`)
    const { h } = await blockedThenResumed({
      fetchTo: [ORIGIN],
      moveTo: { head: 'x', commits: 1, paths },
    })
    const message = h.calls.find((c) => c.startsWith(mark)) ?? ''
    expect(message).toContain('1 commit later')
    expect(message).toContain('p99.ts')
    expect(message).not.toContain('p100.ts')
    expect(message).toContain('and 3 more')
  })

  it('AC12: sends the interrupted message alone when the base has not moved', async () => {
    const { h } = await blockedThenResumed({})
    expect(h.calls.find((c) => c.startsWith(mark))).toBe(`${mark}${INTERRUPTED}`)
  })

  it('a failed fetch blocks the run as step_failed', async () => {
    const { h } = await blockedThenResumed({ fails: 'fetch' })
    expect(h.of('error').at(-1)?.payload).toMatchObject({ blocks: true, cause: 'step_failed' })
    expect(h.calls.some((c) => c.startsWith(mark))).toBe(false)
  })
})

describe('the commit a passing test command marks (AIDP-192)', () => {
  const VAR = 'BOARD_TESTS_PASSED_AT'
  const dir = (h: ReturnType<typeof harness>) => RUN_DIR(h.home)
  const mark = (h: ReturnType<typeof harness>) => {
    const file = join(dir(h), 'tests-passed.txt')
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }
  const givenOf = (h: ReturnType<typeof harness>) =>
    h.testOptions.map((o) => (o.env as Record<string, string> | undefined)?.[VAR] ?? null)
  const passedAt = (h: ReturnType<typeof harness>) =>
    h
      .of('tool_call')
      .filter((e) => e.tool === 'test_command')
      .map((e) => (e.payload as { passed_at?: string | null }).passed_at)
  const PASS = { exitCode: 0 }
  const FAIL = { exitCode: 1 }
  const KILLED = { exitCode: null, timedOut: true }

  interface Row {
    name: string
    results: { exitCode: number | null; timedOut?: boolean }[]
    verdicts: Script['verdicts']
    /** The commit each round's command was given, or null. */
    given: (string | null)[]
    /** The commit the event of each round names. */
    events: (string | null)[]
    /** The commit the file holds at the end, or null when absent. */
    marked: string | null
  }
  const ROWS: Row[] = [
    {
      name: 'a pass, a failed Verify, then a second round (AC1, AC6)',
      results: [PASS, PASS],
      verdicts: ['fail', 'pass'],
      given: [null, 'abc123'],
      events: [null, 'abc123'],
      marked: 'head-2',
    },
    {
      name: 'a failure on every round leaves no file (AC2)',
      results: [FAIL, FAIL, FAIL],
      verdicts: undefined,
      given: [null, null, null],
      events: [null, null, null],
      marked: null,
    },
    {
      name: 'a pass, then a timeout keeps the earlier commit (AC2)',
      results: [PASS, KILLED],
      verdicts: ['fail'],
      given: [null, 'abc123'],
      events: [null, 'abc123'],
      marked: 'abc123',
    },
  ]
  it.each(ROWS)('$name', async (row) => {
    const h = harness({
      testResults: row.results,
      ...(row.verdicts === undefined ? {} : { verdicts: row.verdicts }),
      buildHeads: [undefined, 'head-2', 'head-3'],
    })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(givenOf(h)).toEqual(row.given)
    expect(passedAt(h)).toEqual(row.events)
    expect(mark(h)).toBe(row.marked)
  })

  it('AC12: the Verify handoff names the commit its test run was given, only then', async () => {
    const h = harness({
      verdicts: ['fail', 'pass'],
      buildHeads: [undefined, 'head-2'],
    })
    await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)
    expect(h.handoffs['verify-1']).not.toContain('<tests_since')
    expect(h.handoffs['verify-2']).toContain('<tests_since commit="abc123"/>\n<test_output>')
  })

  it('AC5: the setup command never receives the variable', async () => {
    const setup = 'npm ci'
    const h = withPlan(harness({ setupCommand: setup, afterSetup: ['package-lock.json'] }))
    mkdirSync(dir(h), { recursive: true })
    writeFileSync(join(dir(h), 'tests-passed.txt'), 'older')
    const run = { ...RUN, project: { ...RUN.project, setup_command: setup } }
    const work = { ...resume(checkpoint('tests', 1), INTERRUPTED), run } as Extract<
      Work,
      { kind: 'resume' }
    >
    await carryOut(work, h.deps)
    expect(h.setupOptions.length).toBeGreaterThan(0)
    for (const o of h.setupOptions) expect(JSON.stringify(o)).not.toContain(VAR)
    expect(givenOf(h)).toEqual(['older'])
  })
})

describe('a Build that stops at its spec’s gate (AIDP-299)', () => {
  type H = ReturnType<typeof harness>
  const STOP = { check: 'the gate', result: 'the gate failed', why: 'the spec says stop' }
  const PREFIX = 'the Build stopped at its spec’s gate:'
  const blocks = (h: H) =>
    h
      .of('error')
      .map(
        (e) =>
          e.payload as {
            blocks?: boolean
            cause?: string
            stage?: string
            command?: string
            output?: string
          },
      )
      .filter((p) => p.blocks === true)
  const starts = (h: H) =>
    h.calls.filter((c) => c.startsWith('start ')).map((c) => c.slice('start '.length))
  /** Makes the Build phases whose 1-based number is listed save a stop artifact as they end. */
  const stopping = (h: H, numbers: number[], onEnd?: (h: H) => void) => {
    const end = h.deps.phases.end
    let n = 0
    h.deps.phases.end = async (record, ok, ...rest) => {
      if (record.phase === 'build') {
        n += 1
        if (numbers.includes(n)) {
          h.artifacts.push({
            id: `stop-${n}`,
            kind: 'build_report',
            phase_id: record.phaseId,
            body_md: '-',
            uri: null,
            data: { stop: STOP },
          })
          onEnd?.(h)
        }
      }
      return end(record, ok, ...rest)
    }
    return h
  }
  const go = (h: H) => carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)

  it('AC6: a stop with no commit and a clean tree blocks at stage build', async () => {
    const h = stopping(harness({ commits: [0] }), [1])
    expect(await go(h)).toBe('released')
    const [block, ...more] = blocks(h)
    expect(more).toEqual([])
    expect(block).toMatchObject({ cause: 'step_failed', stage: 'build' })
    expect(block?.command?.startsWith(PREFIX)).toBe(true)
    expect(block?.output).toContain(STOP.result)
    expect(block?.output).toContain(STOP.why)
    expect(h.calls).toContain('end build-1 ok')
    expect(h.testRuns).toHaveLength(0)
    expect(starts(h)).toEqual(['plan-1', 'build-1'])
  })

  interface Row {
    name: string
    script: Script
    seedExcluded?: boolean
    verdicts?: ('fail' | 'pass')[]
    stands: boolean
    /** Every Build whose number is listed saves a stop. */
    builds: number[]
  }
  const ROWS: Row[] = [
    { name: 'the branch has a new commit', script: { commits: [1] }, stands: false, builds: [1] },
    {
      name: 'an uncommitted path outside excluded-paths.json',
      script: { commits: [0], trees: [{ uncommitted: ['src/x.ts'] }] },
      stands: false,
      builds: [1],
    },
    {
      name: 'the only uncommitted path is in excluded-paths.json',
      script: { commits: [0], trees: [{ uncommitted: ['setup.out'] }] },
      seedExcluded: true,
      stands: true,
      builds: [1],
    },
    {
      name: 'a Build after a failed Verify moves HEAD from the recorded head',
      script: { buildHeads: [undefined, 'head-2'] },
      verdicts: ['fail', 'pass'],
      stands: false,
      builds: [2],
    },
  ]
  it.each(ROWS)('AC8: $name', async (row) => {
    const h = stopping(
      harness({ ...row.script, ...(row.verdicts === undefined ? {} : { verdicts: row.verdicts }) }),
      row.builds,
      (h) => {
        if (row.seedExcluded === true) {
          mkdirSync(RUN_DIR(h.home), { recursive: true })
          writeFileSync(join(RUN_DIR(h.home), 'excluded-paths.json'), '["setup.out"]')
        }
      },
    )
    const outcome = await go(h)
    if (row.stands) {
      expect(outcome).toBe('released')
      expect(blocks(h).filter((b) => b.command?.startsWith(PREFIX))).toHaveLength(1)
      expect(h.testRuns).toHaveLength(0)
    } else {
      expect(blocks(h).filter((b) => b.command?.startsWith(PREFIX))).toEqual([])
      if (row.verdicts !== undefined) {
        expect(outcome).toBe('review')
        expect(h.testRuns.length).toBeGreaterThan(0)
      }
    }
  })

  it('AC9: the checkpoint names stage build, and a resume starts a Build first', async () => {
    const h = stopping(harness({ commits: [0, 0, 0] }), [1])
    await go(h)
    const cp = h.checkpoints().at(-1)
    expect(cp).toMatchObject({ stage: 'build', attempt: 1 })
    if (cp === undefined) throw new Error('no checkpoint')
    const before = starts(h).length
    await carryOut(resume(cp, null) as Extract<Work, { kind: 'resume' }>, h.deps)
    expect(starts(h)[before]).toBe('build-1')
  })

  it('AC11: a Build after a failed Verify stops, and the run does not end failed', async () => {
    const h = stopping(harness({ verdicts: ['fail', 'pass'] }), [2])
    expect(await go(h)).toBe('released')
    const [block, ...more] = blocks(h)
    expect(more).toEqual([])
    expect(block).toMatchObject({ cause: 'step_failed', stage: 'build' })
    expect(block?.command?.startsWith(PREFIX)).toBe(true)
    expect(h.runEnd()).toBeUndefined()
  })

  it('AC12: the second Build is judged by its own phase, not the earlier stop', async () => {
    const h = stopping(harness({ commits: [0, 0, 0, 0] }), [1])
    await go(h)
    const cp = h.checkpoints().at(-1)
    if (cp === undefined) throw new Error('no checkpoint')
    const outcome = await carryOut(resume(cp, null) as Extract<Work, { kind: 'resume' }>, h.deps)
    expect(blocks(h).filter((b) => b.command?.startsWith(PREFIX))).toHaveLength(1)
    expect(outcome).toBe('failed')
  })

  it('AC4: a stop artifact never shows in a handoff’s build_reports', async () => {
    const h = harness({})
    const end = h.deps.phases.end
    h.deps.phases.end = async (record, ok, ...rest) => {
      if (record.phase === 'build') {
        h.artifacts.push(
          {
            id: 'stop-x',
            kind: 'build_report',
            phase_id: record.phaseId,
            body_md: '-',
            uri: null,
            data: { stop: STOP },
          },
          {
            id: 'br-x',
            kind: 'build_report',
            phase_id: record.phaseId,
            body_md: '-',
            uri: null,
            data: {
              tests: [
                { name: 'a > b', reason: 'refactor', why: 'only moved', changed_assertions: false },
              ],
              base_runs: [],
            },
          },
        )
      }
      return end(record, ok, ...rest)
    }
    await go(h)
    const handoff = h.handoffs['verify-1'] ?? ''
    expect(handoff).toContain('<test name="a &gt; b"')
    expect(handoff).not.toContain(STOP.result)
    expect(handoff.match(/<build_report /g)).toHaveLength(1)
  })
})

describe('a Build resumed for tests Verify found no entry for', () => {
  const start = START as Extract<Work, { kind: 'start' }>
  const none = (...tests: string[]): ProofRow[] =>
    tests.map((test) => ({ criterion: 'AC1', test, proof: 'none' as const }))
  const BASE = { buildHeads: [undefined, 'head-2', 'head-3', 'head-4'] }
  const resumes = (h: ReturnType<typeof harness>, key: string) =>
    h.calls.filter((c) => c.startsWith(`resume ${key}`))
  const lines = (call: string) => call.split('\n')

  it('AC3: names every unsaved test in one resume of the Build, before the tests stage and Verify', async () => {
    const h = harness({ ...BASE, verdicts: ['fail', 'pass'], proofs: [none('T1', 'T2')] })
    expect(await carryOut(start, h.deps)).toBe('review')
    const at = h.calls.filter((c) => /^(start|end) build-2|^start verify-2|^resume build-2/.test(c))
    expect(at).toHaveLength(4)
    expect(at[0]).toBe('start build-2')
    expect(at[1]).toMatch(/^resume build-2: /)
    expect(at.slice(2)).toEqual(['end build-2 ok', 'start verify-2'])
    const message = resumes(h, 'build-2')[0] ?? ''
    expect(message).toContain(RESUME_INTRO)
    expect(lines(message)).toEqual(expect.arrayContaining(['T1', 'T2']))
    expect(resumes(h, 'build-2')).toHaveLength(1)
  })

  it('AC4: names only the tests the attempt has no entry for, and none when all are saved', async () => {
    const part = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1', 'T2')],
      buildSaves: { 'build-2': [['T1']] },
    })
    await carryOut(start, part.deps)
    const lined = lines(resumes(part, 'build-2')[0] ?? '')
    expect(lined).toContain('T2')
    expect(lined).not.toContain('T1')
    const all = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1', 'T2')],
      buildSaves: { 'build-2': [['T1', 'T2']] },
    })
    expect(await carryOut(start, all.deps)).toBe('review')
    expect(resumes(all, 'build-2')).toHaveLength(0)
    expect(all.of('tool_call').filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(0)
  })

  it('AC5: one resume, one unsaved_proofs event when a test stays unsaved, and Verify follows', async () => {
    const h = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1', 'T2')],
      buildSaves: { 'build-2': [[], ['T1']] },
    })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(resumes(h, 'build-2')).toHaveLength(1)
    const events = h.sent.filter((e) => e.tool === 'unsaved_proofs')
    expect(events).toHaveLength(1)
    expect(JSON.stringify(events[0]?.payload)).toContain('T2')
    expect(JSON.stringify(events[0]?.payload)).not.toContain('T1')
    expect(h.calls).toContain('start verify-2')
  })

  it('AC5: no event when the resumed Build saves the test', async () => {
    const h = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1', 'T2')],
      buildSaves: { 'build-2': [[], ['T1', 'T2']] },
    })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(h.sent.filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(0)
  })

  it('AC6: a run restarted after the mark was written sends no message, and records the event', async () => {
    const h = withPlan(harness({ ...BASE }))
    h.artifacts.push({
      id: 'report-1',
      kind: 'verify_report',
      phase_id: 'verify-phase',
      body_md: '| AC1 | fail |',
      uri: null,
      data: {
        summary: 's',
        criteria: [{ id: 'AC1', status: 'fail', evidence: 'e' }],
        proofs: none('T1'),
      },
    })
    mkdirSync(RUN_DIR(h.home), { recursive: true })
    writeFileSync(join(RUN_DIR(h.home), 'resumed-proofs-2.txt'), '')
    const cp = { ...checkpoint('build', 2, 'build-phase'), failing_report_id: 'report-1' }
    expect(
      await carryOut(resume(cp, INTERRUPTED) as Extract<Work, { kind: 'resume' }>, h.deps),
    ).toBe('review')
    expect(h.calls.some((c) => c.includes(RESUME_INTRO))).toBe(false)
    expect(h.sent.filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(1)
  })

  it("AC7: builds 2 and 3 each get one resume naming that report's tests", async () => {
    const h = harness({
      ...BASE,
      verdicts: ['fail', 'fail', 'fail'],
      proofs: [none('T0'), none('T1', 'T2'), none('T1', 'T3')],
      buildSaves: { 'build-2': [['T1']] },
    })
    await carryOut(start, h.deps)
    const text = (n: number) => lines(resumes(h, `build-${n}`)[0] ?? '')
    for (const n of [2, 3]) expect(resumes(h, `build-${n}`)).toHaveLength(1)
    expect(text(2)).toContain('T0')
    expect(text(3)).toEqual(expect.arrayContaining(['T1', 'T2']))
    expect(resumes(h, 'build-4')).toHaveLength(0)
  })

  const report = (proofs: ProofRow[] | undefined) => ({
    id: 'report-1',
    kind: 'verify_report',
    phase_id: 'verify-phase',
    body_md: '| AC1 | fail |',
    uri: null,
    data: {
      summary: 's',
      criteria: [{ id: 'AC1', status: 'fail', evidence: 'e' }],
      ...(proofs === undefined ? {} : { proofs }),
    },
  })
  interface NoResume {
    name: string
    failing: string
    proofs: ProofRow[] | undefined
    attempt?: number
    stops?: boolean
  }
  const NO_RESUME: NoResume[] = [
    { name: 'test_command', failing: 'test_command', proofs: none('T1') },
    { name: 'files_gate', failing: 'files_gate', proofs: none('T1') },
    { name: 'base_conflict', failing: 'base_conflict', proofs: none('T1') },
    { name: 'no_commit', failing: 'no_commit', proofs: none('T1') },
    { name: 'a failing report with no proofs', failing: 'report-1', proofs: undefined },
    {
      name: 'a failing report with only entry proofs',
      failing: 'report-1',
      proofs: [{ criterion: 'AC1', test: 'T1', proof: 'entry' }],
    },
    { name: 'a Build that saved a stop', failing: 'report-1', proofs: none('T1'), stops: true },
  ]
  it.each(NO_RESUME)('AC8: a Build 2 round $name is not resumed', async (row) => {
    const h = withPlan(
      harness({ ...BASE, ...(row.stops === true ? { buildStops: ['build-2'] } : {}) }),
    )
    h.artifacts.push(report(row.proofs) as ArtifactView)
    const cp = { ...checkpoint('build', 2), failing_report_id: row.failing }
    await carryOut(resume(cp, INTERRUPTED) as Extract<Work, { kind: 'resume' }>, h.deps)
    expect(h.calls).toContain('start build-2')
    expect(resumes(h, 'build-2')).toHaveLength(0)
    expect(h.sent.filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(0)
  })

  it('AC8: a Build 1 is not resumed whatever report is scripted', async () => {
    const h = harness({ ...BASE, proofs: [none('T1')] })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(resumes(h, 'build-1')).toHaveLength(0)
  })

  it('a first process that ends not ok still fails the run, with no resume', async () => {
    const h = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1')],
      acts: { 'build-2': ['fails'] },
    })
    expect(await carryOut(start, h.deps)).toBe('failed')
    expect(resumes(h, 'build-2')).toHaveLength(0)
  })

  it('a resumed process that ends not ok goes on to Verify, with the event', async () => {
    const h = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1')],
      acts: { 'build-2': ['ok', 'fails'] },
    })
    expect(await carryOut(start, h.deps)).toBe('review')
    expect(h.calls).toContain('start verify-2')
    expect(h.sent.filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(1)
  })

  it('a pause during the resumed process releases, and the continued process records the event', async () => {
    const h = harness({
      ...BASE,
      verdicts: ['fail', 'pass'],
      proofs: [none('T1')],
      acts: { 'build-2': ['ok', 'paused'] },
    })
    expect(await carryOut(start, h.deps)).toBe('released')
    expect(h.sent.filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(0)
    const cp = h.checkpoints().at(-1) as Checkpoint
    expect(
      await carryOut(resume(cp, INTERRUPTED) as Extract<Work, { kind: 'resume' }>, h.deps),
    ).toBe('review')
    expect(resumes(h, 'build-2').filter((c) => c.includes(RESUME_INTRO))).toHaveLength(1)
    expect(h.sent.filter((e) => e.tool === 'unsaved_proofs')).toHaveLength(1)
  })
})

describe('the record of each failure (AIDP-181)', () => {
  type H = ReturnType<typeof harness>
  interface Expected {
    final: boolean
    cause: string
    stage: string | null
    phase: string | null
    attempt: number | null
  }
  interface FailureRow {
    name: string
    make: () => { h: H; done: Promise<string> }
    expected: Expected
  }
  const start = START as Extract<Work, { kind: 'start' }>
  const go = (script: Script) => () => {
    const h = harness(script)
    return { h, done: carryOut(start, h.deps) }
  }
  const resumed =
    (script: Script, at: Checkpoint, work: Partial<RunWork> = {}) =>
    () => {
      const h = withPlan(harness(script))
      return {
        h,
        done: carryOut(
          { ...resume(at, INTERRUPTED), run: { ...RUN, ...work } } as Extract<
            Work,
            { kind: 'resume' }
          >,
          h.deps,
        ),
      }
    }
  const F = { exitCode: 1 }
  const P = { exitCode: 0 }
  const HEADS = [undefined, 'head-2', 'head-3', 'head-4', 'head-5']
  const GATE = { committed: ['src/extra.ts'] }
  const API_BODY = { error: 'validation_error', message: 'bad' }
  const STOP = { check: 'the gate', result: 'the gate failed', why: 'the spec says stop' }

  /** Every record the run sent: its rounds and blocks, then the one that ended it. */
  const recordsOf = (h: H): (Expected & { reason: string; detail: unknown })[] => [
    ...h
      .of('tool_call')
      .filter((e) => e.tool === 'run_failure')
      .map((e) => ({ final: false, ...e.payload }) as never),
    ...(h.runEnd()?.payload.failure === undefined
      ? []
      : [{ final: true, ...(h.runEnd()?.payload.failure as object) } as never]),
  ]

  const ROWS: FailureRow[] = [
    {
      name: 'a Build with no commit that goes to another round',
      make: go({ commits: [0, 1] }),
      expected: { final: false, cause: 'no_commit', stage: 'tests', phase: 'build', attempt: 1 },
    },
    {
      name: 'a third Build with no commit',
      make: go({ commits: [0, 0, 0] }),
      expected: { final: true, cause: 'no_commit', stage: 'tests', phase: 'build', attempt: 3 },
    },
    {
      name: 'a failing test command that goes to another round',
      make: go({ testResults: [F, P], buildHeads: HEADS }),
      expected: { final: false, cause: 'test_command', stage: 'tests', phase: 'build', attempt: 1 },
    },
    {
      name: 'the files gate that goes to another round',
      make: go({ trees: [GATE, {}] }),
      expected: { final: false, cause: 'files_gate', stage: 'tests', phase: 'build', attempt: 1 },
    },
    {
      name: 'a base conflict that goes to another round',
      make: go({ fetchTo: [ORIGIN], conflicts: [['src/a.ts']] }),
      expected: {
        final: false,
        cause: 'base_conflict',
        stage: 'tests',
        phase: 'build',
        attempt: 1,
      },
    },
    {
      name: 'the test command at the last attempt',
      make: go({ testResults: [F, F, F], buildHeads: HEADS }),
      expected: { final: false, cause: 'test_command', stage: 'tests', phase: 'build', attempt: 3 },
    },
    {
      name: 'the files gate at the last attempt',
      make: go({ trees: [GATE, GATE, GATE] }),
      expected: { final: false, cause: 'files_gate', stage: 'tests', phase: 'build', attempt: 3 },
    },
    {
      name: 'a base conflict at the last attempt',
      make: go({
        commits: [0, 0, 1],
        fetchTo: [undefined, undefined, ORIGIN],
        conflicts: [['src/a.ts']],
      }),
      expected: {
        final: false,
        cause: 'base_conflict',
        stage: 'tests',
        phase: 'build',
        attempt: 3,
      },
    },
    {
      name: 'a failed Verify that goes to another round',
      make: go({ verdicts: ['fail', 'pass'], buildHeads: HEADS }),
      expected: {
        final: false,
        cause: 'verify_failed',
        stage: 'verify',
        phase: 'verify',
        attempt: 1,
      },
    },
    {
      name: 'a failed Verify on the last attempt',
      make: go({ verdicts: ['fail', 'fail', 'fail'], buildHeads: HEADS }),
      expected: {
        final: true,
        cause: 'attempt_limit',
        stage: 'verify',
        phase: 'verify',
        attempt: 3,
      },
    },
    {
      name: 'a Build started by a failed Verify that changed nothing',
      make: go({ verdicts: ['fail', 'pass'] }),
      expected: { final: true, cause: 'no_change', stage: 'build', phase: 'build', attempt: 2 },
    },
    {
      name: 'a planner that saved no plan',
      make: go({ savesPlan: false }),
      expected: { final: true, cause: 'phase_failed', stage: 'plan', phase: 'plan', attempt: 1 },
    },
    {
      name: 'a verifier that saved no report',
      make: go({ verdicts: ['no-report'] }),
      expected: {
        final: true,
        cause: 'phase_failed',
        stage: 'verify',
        phase: 'verify',
        attempt: 1,
      },
    },
    {
      name: 'a phase that ended failed',
      make: go({ acts: { 'plan-1': ['fails'] } }),
      expected: { final: true, cause: 'phase_failed', stage: 'plan', phase: 'plan', attempt: 1 },
    },
    {
      name: 'a run with no plan',
      make: () => {
        const h = harness({})
        return {
          h,
          done: carryOut(
            resume(checkpoint('build', 1, 'build-phase'), INTERRUPTED) as Extract<
              Work,
              { kind: 'resume' }
            >,
            h.deps,
          ),
        }
      },
      expected: {
        final: true,
        cause: 'phase_failed',
        stage: 'verify',
        phase: 'verify',
        attempt: 1,
      },
    },
    {
      name: 'a run with no approved spec',
      make: () => {
        const h = harness({})
        return { h, done: carryOut({ ...start, run: { ...RUN, spec: null } }, h.deps) }
      },
      expected: {
        final: true,
        cause: 'phase_failed',
        stage: 'plan',
        phase: null,
        attempt: null,
      },
    },
    {
      name: 'a git step that blocks the run',
      make: go({ changedFails: [1] }),
      expected: { final: false, cause: 'git_step', stage: 'tests', phase: null, attempt: null },
    },
    {
      name: 'a process that did not start',
      make: () => {
        const h = harness({ startThrows: new StartFailure('/missing/claude', 'spawn ENOENT') })
        return { h, done: carryOut(start, h.deps) }
      },
      expected: { final: false, cause: 'start_failed', stage: 'plan', phase: null, attempt: null },
    },
    {
      name: 'a worktree and branch that are gone',
      make: resumed({ worktreeGone: true, branchGone: true }, checkpoint('build', 1, 'p')),
      expected: { final: true, cause: 'worktree_gone', stage: 'build', phase: null, attempt: null },
    },
    {
      name: 'a Cancel during a process',
      make: go({ acts: { 'build-1': ['cancelled'] } }),
      expected: { final: true, cause: 'cancelled', stage: 'build', phase: null, attempt: null },
    },
    {
      name: 'a Cancel between processes',
      make: go({ acts: { 'build-1': ['ceiling'] }, afterCeiling: 'cancel' }),
      expected: { final: true, cause: 'cancelled', stage: 'build', phase: null, attempt: null },
    },
    {
      name: 'the plan gate’s refusal',
      make: go({
        confidence: ['medium'],
        refuse: new ApiError(400, 'POST /api/runner/events answered 400: {}', {
          error: 'validation_error',
          details: { findings: [{ field: 'context_md', code: 'too_long' }] },
        }),
      }),
      expected: { final: true, cause: 'board_refused', stage: 'plan', phase: null, attempt: null },
    },
    {
      name: 'a request the board refused',
      make: () => {
        const h = harness({
          startThrows: new ApiError(
            400,
            `POST /api/runner/events answered 400: ${JSON.stringify(API_BODY)}`,
            API_BODY,
          ),
        })
        return { h, done: carryOut(start, h.deps) }
      },
      expected: { final: true, cause: 'board_refused', stage: 'plan', phase: null, attempt: null },
    },
    {
      name: 'a Verify that changed the branch',
      make: go({ verifyHeads: ['moved-head'] }),
      expected: { final: true, cause: 'other', stage: 'push', phase: null, attempt: null },
    },
    {
      name: 'any other error',
      make: () => {
        const h = harness({ startThrows: new Error('boom') })
        return { h, done: carryOut(start, h.deps) }
      },
      expected: { final: true, cause: 'other', stage: 'plan', phase: null, attempt: null },
    },
  ]

  it.each(ROWS)('AC6: $name is recorded', async (row) => {
    const { h, done } = row.make()
    await done
    const records = recordsOf(h)
    expect(records.at(row.expected.final ? -1 : -1)).toMatchObject(row.expected)
    expect(records.filter((r) => r.final)).toHaveLength(row.expected.final ? 1 : 0)
    for (const record of records) {
      expect(record.reason).not.toBe('')
      expect(record.reason).not.toContain('verify failed three times')
    }
  })

  it('AC6: a record points at a phase id the run sent', async () => {
    const h = harness({ testResults: [F, P], buildHeads: HEADS })
    await carryOut(start, h.deps)
    const phaseIds = h.checkpoints().map((c) => c.phase_id)
    const [record] = recordsOf(h)
    expect(record).toMatchObject({ cause: 'test_command' })
    expect(phaseIds).toContain((record as unknown as { phase_id: string }).phase_id)
  })

  it('AC7: three Builds with no commit end the run as no_commit, with no Verify', async () => {
    const h = harness({ commits: [0, 0, 0] })
    expect(await carryOut(start, h.deps)).toBe('failed')
    expect(h.calls.some((c) => c.startsWith('start verify'))).toBe(false)
    const end = h.runEnd()?.payload as { outcome: string; reason: string; failure: Expected }
    expect(end).toMatchObject({
      outcome: 'failed',
      reason: 'the build made no commit on attempt 3',
      failure: { cause: 'no_commit', reason: 'the build made no commit on attempt 3' },
    })
    const rounds = recordsOf(h).filter((r) => !r.final)
    expect(rounds.map((r) => [r.cause, r.attempt])).toEqual([
      ['no_commit', 1],
      ['no_commit', 2],
    ])
    const sentAt = (type: string) => h.sent.findIndex((e) => e.type === type)
    expect(h.sent.findIndex((e) => e.tool === 'run_failure')).toBeLessThan(sentAt('run_end'))
    for (const record of recordsOf(h)) {
      expect(record.reason).not.toContain('verify failed three times')
      expect(record.reason).not.toContain('Verify')
    }
  })

  it('AC8: a Build that stops at its spec’s gate records build_stopped and starts no second Build', async () => {
    const h = harness({ commits: [0] })
    const end = h.deps.phases.end
    h.deps.phases.end = async (record, ok, ...rest) => {
      if (record.phase === 'build')
        h.artifacts.push({
          id: 'stop-1',
          kind: 'build_report',
          phase_id: record.phaseId,
          body_md: '-',
          uri: null,
          data: { stop: STOP },
        })
      return end(record, ok, ...rest)
    }
    expect(await carryOut(start, h.deps)).toBe('released')
    expect(recordsOf(h)).toEqual([
      expect.objectContaining({
        final: false,
        cause: 'build_stopped',
        stage: 'build',
        phase: 'build',
        attempt: 1,
        detail: { check: STOP.check, result: STOP.result, why: STOP.why },
      }),
    ])
    expect(h.calls.filter((c) => c.startsWith('start build'))).toEqual(['start build-1'])
    expect(h.runEnd()).toBeUndefined()
  })

  it('AC9: a refused request ends the run as board_refused, in a sentence', async () => {
    const error = new ApiError(
      400,
      `POST /api/runner/events answered 400: ${JSON.stringify(API_BODY)}`,
      API_BODY,
    )
    const h = harness({ startThrows: error })
    await carryOut(start, h.deps)
    const failure = h.runEnd()?.payload.failure as {
      reason: string
      detail: unknown
      cause: string
    }
    expect(failure.cause).toBe('board_refused')
    expect(failure.reason).toContain('POST /api/runner/events')
    expect(failure.reason).toContain('400')
    expect(failure.reason).toContain('validation_error')
    expect(failure.reason).not.toContain('{')
    expect(failure.detail).toEqual({
      method: 'POST',
      path: '/api/runner/events',
      status: 400,
      body: API_BODY,
    })
  })
})

describe('a run whose spec has a prototype', () => {
  const PAGE = '<main><h1>SECRET-PAGE-TEXT</h1></main>'
  const WITH: RunWork = {
    ...RUN,
    spec: {
      ...RUN.spec!,
      prototype: { html: PAGE, states: ['default', 'empty'], kit_gaps: ['Tabs'] },
    },
  }

  it('writes the page to the run directory and names it in plan, build and verify', async () => {
    const h = harness({})
    await carryOut({ kind: 'start', run: WITH } as Extract<Work, { kind: 'start' }>, h.deps)
    const path = join(h.home, 'runs', RUN.id, 'prototype.html')
    expect(readFileSync(path, 'utf8')).toBe(PAGE)
    for (const name of ['plan-1', 'build-1', 'verify-1']) {
      const text = h.handoffs[name] ?? ''
      expect(text).toContain(
        `<prototype spec_version="${RUN.spec!.version}" characters="${PAGE.length}" path="${path}">`,
      )
      expect(text).toContain('<state>empty</state>')
      expect(text).toContain('<kit_gap>Tabs</kit_gap>')
      expect(text).not.toContain('SECRET-PAGE-TEXT')
    }
  })

  it.each([
    ['a null prototype', { ...RUN, spec: { ...RUN.spec!, prototype: null } }],
    ['no prototype field', RUN],
  ])('hands no element for %s', async (_name, run) => {
    const h = harness({})
    await carryOut({ kind: 'start', run } as Extract<Work, { kind: 'start' }>, h.deps)
    for (const text of Object.values(h.handoffs)) expect(text).not.toContain('<prototype')
  })
})

describe('a branch name taken on origin', () => {
  const TAKEN = `${BRANCH}-2`
  const named = (h: ReturnType<typeof harness>) =>
    h.sent.filter((e) => e.type === 'tool_call' && e.tool === 'branch_named')
  const resumedAt = (
    stage: 'push' | 'pr',
    remote: string | null,
  ): Extract<Work, { kind: 'resume' }> => ({
    ...(resume(checkpoint(stage, 1), INTERRUPTED) as Extract<Work, { kind: 'resume' }>),
    run: { ...RUN, remote_branch: remote },
  })

  it('AC2/AC3: asks origin before the worktree and any phase, and says so once', async () => {
    const h = harness({ taken: [BRANCH] })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    const at = (name: string) => h.order.indexOf(name)
    expect(at('origin names')).toBeGreaterThanOrEqual(0)
    expect(at('origin names')).toBeLessThan(at('branch_named'))
    expect(at('branch_named')).toBeLessThan(at('worktree'))
    expect(at('worktree')).toBeLessThan(at('phase'))
    expect(h.gitCalls[0]).toBe(`worktree ${BRANCH}`)
    expect(named(h)).toHaveLength(1)
    expect(named(h)[0]).toMatchObject({
      status: 'ok',
      target: `${TAKEN}: ${BRANCH} is taken on origin`,
      payload: { remote: TAKEN, default: BRANCH, reason: expect.stringContaining('origin') },
    })
    expect(h.gitCalls).toContain(`push ${BRANCH}:${TAKEN}`)
    expect(h.prBranches).toEqual([`find ${TAKEN}`, `create ${TAKEN}`])
    expect(h.runEnd()).toMatchObject({ payload: { branch: TAKEN } })
    expect(h.prBodies[0]).toContain('already taken on origin')
  })

  it('AC3: says nothing when origin lacks the default', async () => {
    const h = harness({})
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('review')
    expect(named(h)).toHaveLength(0)
    expect(h.runEnd()).toMatchObject({ payload: { branch: BRANCH } })
    expect(h.prBodies[0]).not.toContain('taken on origin')
  })

  it('AC5: a resume at push with a saved name pushes there and opens the pull request on it', async () => {
    const h = withPlan(harness({ worktreeGone: true }))
    expect(await carryOut(resumedAt('push', TAKEN), h.deps)).toBe('review')
    expect(h.gitCalls).toEqual([
      `add on ${BRANCH}`,
      `push ${BRANCH}:${TAKEN}`,
      'find pr',
      'create pr',
      'remove',
    ])
    expect(h.prBranches).toEqual([`find ${TAKEN}`, `create ${TAKEN}`])
    expect(h.runEnd()).toMatchObject({ payload: { branch: TAKEN } })
    expect(named(h)).toHaveLength(0)
  })

  it('AC6: a resume at push whose name is someone else’s names a free one before the push', async () => {
    const h = withPlan(harness({ taken: [BRANCH], theirs: true }))
    expect(await carryOut(resumedAt('push', null), h.deps)).toBe('review')
    expect(h.order.indexOf('origin check')).toBeLessThan(h.order.indexOf('branch_named'))
    expect(h.order.indexOf('branch_named')).toBeLessThan(h.order.indexOf('push'))
    expect(named(h)).toHaveLength(1)
    expect(h.gitCalls).toContain(`push ${BRANCH}:${TAKEN}`)
    expect(h.runEnd()).toMatchObject({ payload: { branch: TAKEN } })
  })

  it('AC7: a resume at push whose name is its own earlier push keeps the name', async () => {
    const h = withPlan(harness({ taken: [BRANCH] }))
    expect(await carryOut(resumedAt('push', null), h.deps)).toBe('review')
    expect(named(h)).toHaveLength(0)
    expect(h.gitCalls).toContain(`push ${BRANCH}`)
  })

  it('AC9: a run that renamed and then fails in Verify ends on the remote name', async () => {
    const h = harness({
      taken: [BRANCH],
      buildHeads: [undefined, 'head-2', 'head-3'],
      verdicts: ['fail', 'fail', 'fail'],
    })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('failed')
    expect(h.runEnd()).toMatchObject({ payload: { outcome: 'failed', branch: TAKEN } })
  })

  it('AC12: a failed origin listing blocks the prepare with no worktree and no event', async () => {
    const h = harness({ originFails: 'list' })
    expect(await carryOut(START as Extract<Work, { kind: 'start' }>, h.deps)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      command: 'git -C /repo ls-remote --heads origin',
      output: 'fatal: no network',
    })
    expect(h.gitCalls.some((c) => c.startsWith('worktree'))).toBe(false)
    expect(named(h)).toHaveLength(0)
  })

  it('AC12: a failed fetch of the remote name blocks the push stage with no push and no event', async () => {
    const h = withPlan(harness({ originFails: 'fetch' }))
    expect(await carryOut(resumedAt('push', null), h.deps)).toBe('released')
    expect(h.of('error').at(-1)?.payload).toMatchObject({
      blocks: true,
      cause: 'step_failed',
      stage: 'push',
      command: `git -C /repo fetch origin ${BRANCH}`,
    })
    expect(h.gitCalls.some((c) => c.startsWith('push'))).toBe(false)
    expect(named(h)).toHaveLength(0)
  })
})
