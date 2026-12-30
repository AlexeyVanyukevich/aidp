import { describe, expect, it } from 'vitest'
import { effectOf } from '../../src/modules/runner/event-effects.js'
import type { RunnerEvent } from '../../src/modules/runner/runner.schemas.js'

const TS = '2026-10-11T10:00:00.000Z'
function event(
  type: RunnerEvent['type'],
  payload: Record<string, unknown>,
  extra: Partial<RunnerEvent> = {},
): RunnerEvent {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    run_id: '00000000-0000-4000-8000-000000000002',
    phase_id: '00000000-0000-4000-8000-000000000003',
    ts: TS,
    type,
    agent: 'planner',
    model: 'claude-sonnet-x',
    tool: null,
    target: null,
    status: null,
    duration_ms: null,
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    payload,
    ...extra,
  }
}

const REFUSED_BAD = {
  blocks: true,
  cause: 'refused',
  stage: 'build',
  refusal: 'usage_limit',
  message: 'm',
  api_status: 429,
  window: 'five_hour',
  resets_at: '2026-10-31T01:30:00.000Z',
}

describe('effectOf', () => {
  it('reads a phase start', () => {
    expect(effectOf(event('phase_start', { name: 'plan', attempt: 1, session_id: 's' }))).toEqual({
      kind: 'phase_start',
      phaseId: '00000000-0000-4000-8000-000000000003',
      name: 'plan',
      attempt: 1,
      agent: 'planner',
      model: 'claude-sonnet-x',
      sessionId: 's',
      worktreePath: null,
      at: new Date(TS),
    })
  })

  it('reads a phase end with the cost Claude Code reported', () => {
    expect(
      effectOf(
        event('phase_end', { status: 'succeeded', summary_md: 'Done', reported_cost: { m: 0.5 } }),
      ),
    ).toEqual({
      kind: 'phase_end',
      phaseId: '00000000-0000-4000-8000-000000000003',
      status: 'succeeded',
      summary: 'Done',
      reportedCost: { m: 0.5 },
      sessionId: null,
      interrupted: false,
      at: new Date(TS),
    })
  })

  it('reads a phase end whose process was stopped', () => {
    expect(effectOf(event('phase_end', { status: 'succeeded', interrupted: true }))).toMatchObject({
      kind: 'phase_end',
      interrupted: true,
    })
  })

  it('reads a resumed phase start as the same phase running again', () => {
    expect(
      effectOf(
        event('phase_start', { name: 'build', attempt: 1, session_id: 's2', resumed: true }),
      ),
    ).toEqual({
      kind: 'phase_resume',
      phaseId: '00000000-0000-4000-8000-000000000003',
      sessionId: 's2',
      worktreePath: null,
      at: new Date(TS),
    })
  })

  const WORKTREE = '/home/x/worktrees/r1'
  const STARTS: { name: string; extra: Record<string, unknown>; kind: string }[] = [
    { name: 'fresh', extra: {}, kind: 'phase_start' },
    { name: 'resumed', extra: { resumed: true }, kind: 'phase_resume' },
  ]
  it.each(STARTS)('reads the worktree path of a $name phase start', ({ extra, kind }) => {
    const effect = effectOf(
      event('phase_start', {
        name: 'spec',
        attempt: 1,
        session_id: 's',
        worktree_path: WORKTREE,
        ...extra,
      }),
    )
    expect(effect).toMatchObject({ kind, worktreePath: WORKTREE })
  })

  it.each(STARTS)('reads no worktree path of a $name phase start as null', ({ extra, kind }) => {
    const effect = effectOf(event('phase_start', { name: 'spec', attempt: 1, ...extra }))
    expect(effect).toMatchObject({ kind, worktreePath: null })
  })

  it.each(STARTS.flatMap((s) => [7, ''].map((bad) => ({ ...s, bad }))))(
    'refuses a worktree path of $bad in a $name phase start',
    ({ extra, bad }) => {
      expect(() =>
        effectOf(event('phase_start', { name: 'spec', attempt: 1, worktree_path: bad, ...extra })),
      ).toThrow(/worktree_path/)
    },
  )

  const CHECKPOINT = {
    stage: 'build',
    attempt: 2,
    phase_id: '00000000-0000-4000-8000-000000000003',
    session: {
      id: 's',
      baseline: {
        'claude-sonnet-x': { input: 1, output: 2, cache_read: 3, cache_write: 4, usd: 0.01 },
      },
      reported: { 'claude-sonnet-x': 0.01 },
    },
    head: 'abc123',
    plan_artifact_id: '00000000-0000-4000-8000-000000000009',
    failing_report_id: null,
  }

  it('reads a checkpoint', () => {
    expect(effectOf(event('checkpoint', CHECKPOINT, { phase_id: null }))).toEqual({
      kind: 'checkpoint',
      checkpoint: CHECKPOINT,
    })
  })

  it('reads a checkpoint between phases, with no session', () => {
    const between = { ...CHECKPOINT, stage: 'tests', phase_id: null, session: null }
    expect(effectOf(event('checkpoint', between, { phase_id: null }))).toEqual({
      kind: 'checkpoint',
      checkpoint: between,
    })
  })

  it.each([
    [
      'a failed step',
      { blocks: true, cause: 'step_failed', stage: 'push', command: 'git push', output: 'denied' },
      { cause: 'step_failed', stage: 'push', command: 'git push', output: 'denied' },
    ],
    [
      'a stopped runner',
      { blocks: true, cause: 'runner_stopped', stage: 'verify' },
      { cause: 'runner_stopped', stage: 'verify' },
    ],
    [
      'a test command that could not run',
      {
        blocks: true,
        cause: 'cannot_run',
        stage: 'tests',
        missing: 'prerequisite',
        command: 'npm test',
        message: 'Docker is not installed.',
        output: 'out',
      },
      {
        cause: 'cannot_run',
        stage: 'tests',
        missing: 'prerequisite',
        command: 'npm test',
        message: 'Docker is not installed.',
        output: 'out',
      },
    ],
  ])('reads a block for %s', (_name, payload, block) => {
    expect(effectOf(event('error', payload, { phase_id: null }))).toEqual({
      kind: 'block',
      block,
    })
  })

  const STEP = { cause: 'step_failed', stage: 'tests', command: 'npm test', output: 'out' }
  const CANNOT = {
    cause: 'cannot_run',
    stage: 'tests',
    missing: 'prerequisite',
    command: 'npm test',
    message: 'Docker is not installed.',
    output: 'out',
  }
  const FACTS = { exit_code: null, timed_out: true, timeout_seconds: 1800, slept_ms: 954_000 }
  it.each([
    { name: 'a timed-out step', sent: { ...STEP, ...FACTS }, kept: { ...STEP, ...FACTS } },
    {
      name: 'a step that failed with an exit code',
      sent: { ...STEP, exit_code: 1, timed_out: false, timeout_seconds: 1, slept_ms: 0 },
      kept: { ...STEP, exit_code: 1, timed_out: false, timeout_seconds: 1, slept_ms: 0 },
    },
    { name: 'a step with none of them', sent: STEP, kept: STEP },
    {
      name: 'a command that cannot run',
      sent: { ...CANNOT, ...FACTS },
      kept: { ...CANNOT, slept_ms: 954_000 },
    },
  ])('AC11: keeps what a command’s block says of $name', ({ sent, kept }) => {
    const effect = effectOf(event('error', { blocks: true, ...sent }, { phase_id: null }))
    expect(effect).toEqual({ kind: 'block', block: kept })
  })

  const REFUSED = {
    blocks: true,
    cause: 'refused',
    stage: 'build',
    refusal: 'usage_limit',
    message: "You've hit your session limit",
    api_status: 429,
    window: 'five_hour',
    resets_at: '2026-10-31T01:30:00.000Z',
  }
  it.each([
    ['a usage limit', REFUSED, { ...REFUSED, blocks: undefined }],
    [
      'an overloaded API with nothing else known',
      { ...REFUSED, refusal: 'api_error', api_status: null, window: null, resets_at: null },
      { refusal: 'api_error', api_status: null, window: null, resets_at: null },
    ],
  ])('AC6: reads a refused block for %s', (_name, payload, expected) => {
    const effect = effectOf(event('error', payload, { phase_id: null }))
    expect(effect).toMatchObject({ kind: 'block', block: { cause: 'refused', stage: 'build' } })
    expect((effect as { block: object }).block).toMatchObject({
      refusal: expected.refusal,
      api_status: expected.api_status,
      window: expected.window,
      resets_at: expected.resets_at,
    })
  })

  it('AC11: keeps the slept time of a refused block', () => {
    const effect = effectOf(event('error', { ...REFUSED, ...FACTS }, { phase_id: null }))
    const { block } = effect as { block: object }
    expect(block).toMatchObject({ cause: 'refused', slept_ms: 954_000 })
    expect(block).not.toHaveProperty('timed_out')
  })

  it.each([
    { field: 'exit_code', value: '1' },
    { field: 'timed_out', value: 'yes' },
    { field: 'timeout_seconds', value: 0 },
    { field: 'slept_ms', value: -1 },
  ])('AC11: refuses a block whose $field is $value', ({ field, value }) => {
    const payload = { blocks: true, ...STEP, ...FACTS, [field]: value }
    expect(() => effectOf(event('error', payload, { phase_id: null }))).toThrow(field)
  })

  it('AC6: keeps only the end of a long refusal message', () => {
    const message = `${'x'.repeat(10_000)}the end`
    const effect = effectOf(event('error', { ...REFUSED, message }, { phase_id: null }))
    const kept = (effect as { block: { message: string } }).block.message
    expect(kept).toHaveLength(8_000)
    expect(kept.endsWith('the end')).toBe(true)
  })

  it('keeps only the end of a long step output', () => {
    const output = `${'x'.repeat(10_000)}the end`
    const effect = effectOf(
      event('error', { blocks: true, cause: 'step_failed', stage: 'pr', command: 'gh', output }),
    )
    expect(effect).toMatchObject({ kind: 'block' })
    const kept = (effect as { block: { output: string } }).block.output
    expect(kept).toHaveLength(8_000)
    expect(kept.endsWith('the end')).toBe(true)
  })

  it('reads the plan gate’s approval request', () => {
    expect(
      effectOf(
        event('approval_requested', {
          approval_id: '00000000-0000-4000-8000-00000000000a',
          kind: 'plan',
          question: 'Approve this plan?',
          context_md: '1. Do it',
        }),
      ),
    ).toEqual({
      kind: 'plan_approval',
      approvalId: '00000000-0000-4000-8000-00000000000a',
      phaseId: '00000000-0000-4000-8000-000000000003',
      question: 'Approve this plan?',
      contextMd: '1. Do it',
    })
  })

  it('reads a run end with its pull request', () => {
    expect(
      effectOf(
        event(
          'run_end',
          {
            outcome: 'review',
            pr_number: 7,
            pr_url: 'https://github.com/o/r/pull/7',
            branch: 'board/PAY-1-r1',
          },
          { phase_id: null },
        ),
      ),
    ).toEqual({
      kind: 'run_end',
      eventId: '00000000-0000-4000-8000-000000000001',
      failure: null,
      outcome: 'review',
      reason: null,
      prNumber: 7,
      prUrl: 'https://github.com/o/r/pull/7',
      branch: 'board/PAY-1-r1',
      worktreePath: null,
      at: new Date(TS),
    })
  })

  // A runner without the GitHub CLI ends a delivery run on its pushed branch (AIDP-298).
  it('reads a review end with its branch and no pull request', () => {
    expect(
      effectOf(
        event('run_end', { outcome: 'review', branch: 'board/PAY-1-r1' }, { phase_id: null }),
      ),
    ).toEqual({
      kind: 'run_end',
      eventId: '00000000-0000-4000-8000-000000000001',
      failure: null,
      outcome: 'review',
      reason: null,
      prNumber: null,
      prUrl: null,
      branch: 'board/PAY-1-r1',
      worktreePath: null,
      at: new Date(TS),
    })
  })

  // Slice 3: a spec run's stage, and its end with a drafted spec.
  it('reads a checkpoint in a spec run’s Spec stage', () => {
    const drafting = { ...CHECKPOINT, stage: 'spec', plan_artifact_id: null }
    expect(effectOf(event('checkpoint', drafting, { phase_id: null }))).toEqual({
      kind: 'checkpoint',
      checkpoint: drafting,
    })
  })

  it('reads a spec run’s end with its draft', () => {
    expect(
      effectOf(event('run_end', { outcome: 'drafted', worktree_path: '/w' }, { phase_id: null })),
    ).toEqual({
      kind: 'run_end',
      eventId: '00000000-0000-4000-8000-000000000001',
      failure: null,
      outcome: 'drafted',
      reason: null,
      prNumber: null,
      prUrl: null,
      branch: null,
      worktreePath: '/w',
      at: new Date(TS),
    })
  })

  it('reads a run_end’s failure and a run_failure event, and refuses a cause outside the list', () => {
    const failure = {
      cause: 'no_commit',
      stage: 'tests',
      phase: 'build',
      attempt: 3,
      phase_id: null,
      reason: 'the build made no commit on attempt 3',
      detail: { a: 1 },
    }
    expect(
      effectOf(event('run_end', { outcome: 'failed', failure }, { phase_id: null })),
    ).toMatchObject({
      failure: {
        cause: 'no_commit',
        stage: 'tests',
        phase: 'build',
        attempt: 3,
        phaseId: null,
        reason: 'the build made no commit on attempt 3',
        detail: { a: 1 },
      },
    })
    expect(
      effectOf(event('tool_call', failure, { tool: 'run_failure', phase_id: null })),
    ).toMatchObject({ kind: 'run_failure', failure: { cause: 'no_commit' } })
    expect(effectOf(event('tool_call', {}, { tool: 'Read' }))).toBeUndefined()
    expect(() =>
      effectOf(event('tool_call', { ...failure, cause: 'bogus' }, { tool: 'run_failure' })),
    ).toThrow(/failure.cause/)
  })

  it('reads a branch_named event into the remote name, and refuses one with no name', () => {
    expect(
      effectOf(
        event(
          'tool_call',
          { remote: 'board/PAY-1-r1-2', default: 'board/PAY-1-r1', reason: 'taken on origin' },
          { tool: 'branch_named', phase_id: null },
        ),
      ),
    ).toEqual({ kind: 'branch_named', branch: 'board/PAY-1-r1-2' })
    expect(() =>
      effectOf(event('tool_call', { default: 'board/PAY-1-r1' }, { tool: 'branch_named' })),
    ).toThrow(/remote/)
  })

  it('reads a title run’s end with a suggestion', () => {
    expect(effectOf(event('run_end', { outcome: 'suggested' }, { phase_id: null }))).toMatchObject({
      kind: 'run_end',
      eventId: '00000000-0000-4000-8000-000000000001',
      failure: null,
      outcome: 'suggested',
    })
  })

  const H1 = 'a'.repeat(40)
  const H2 = 'b'.repeat(40)
  const BAD_COMMITS = 'Invalid phase_start payload: base_commits must be 1 or 2 full commit hashes'
  const COMMITS: { name: string; commits: unknown; ok: boolean }[] = [
    { name: 'one hash', commits: [H1], ok: true },
    { name: 'two hashes', commits: [H1, H2], ok: true },
    { name: 'an empty array', commits: [], ok: false },
    { name: 'three hashes', commits: [H1, H2, H1], ok: false },
    { name: 'a 7-character hash', commits: [H1.slice(0, 7)], ok: false },
    { name: 'an uppercase hash', commits: ['A'.repeat(40)], ok: false },
    { name: 'a string instead of an array', commits: H1, ok: false },
  ]
  describe.each([
    { how: 'fresh', extra: {} },
    { how: 'resumed', extra: { resumed: true } },
  ])('a $how phase start with base_commits', ({ extra }) => {
    it.each(COMMITS)('$name', ({ commits, ok }) => {
      const ev = event('phase_start', {
        name: 'build',
        attempt: 1,
        session_id: 's',
        base_commits: commits,
        ...extra,
      })
      if (ok) expect(() => effectOf(ev)).not.toThrow()
      else expect(() => effectOf(ev)).toThrow(BAD_COMMITS)
    })
  })

  it('accepts a phase start without base_commits', () => {
    expect(() => effectOf(event('phase_start', { name: 'build', attempt: 1 }))).not.toThrow()
  })

  it.each(['message', 'tool_call', 'subagent_start', 'error'] as const)(
    'has no effect for %s',
    (type) => {
      expect(effectOf(event(type, {}))).toBeUndefined()
    },
  )

  it.each([
    [
      'a phase start with no phase id',
      event('phase_start', { name: 'plan', attempt: 1 }, { phase_id: null }),
    ],
    ['a phase start for an unknown phase', event('phase_start', { name: 'deploy', attempt: 1 })],
    ['a phase start with attempt zero', event('phase_start', { name: 'plan', attempt: 0 })],
    [
      'a phase start with no agent',
      event('phase_start', { name: 'plan', attempt: 1 }, { agent: null }),
    ],
    ['a phase end with an unknown status', event('phase_end', { status: 'paused' })],
    [
      'a phase end whose cost is not a number',
      event('phase_end', { status: 'failed', reported_cost: { m: 'x' } }),
    ],
    ['a run end with an unknown outcome', event('run_end', { outcome: 'merged' })],
    [
      'a review with a pull request number and no URL',
      event('run_end', { outcome: 'review', pr_number: 7 }),
    ],
    [
      'a review with a pull request URL and no number',
      event('run_end', { outcome: 'review', pr_url: 'https://github.com/o/r/pull/7' }),
    ],
    ['a checkpoint at an unknown stage', event('checkpoint', { ...CHECKPOINT, stage: 'deploy' })],
    ['a checkpoint at attempt zero', event('checkpoint', { ...CHECKPOINT, attempt: 0 })],
    [
      'a checkpoint whose session is not an object',
      event('checkpoint', { ...CHECKPOINT, session: 'x' }),
    ],
    [
      'a checkpoint whose baseline is not usage',
      event('checkpoint', {
        ...CHECKPOINT,
        session: { ...CHECKPOINT.session, baseline: { m: { input: 'x' } } },
      }),
    ],
    [
      'a block the runner may not raise: a lost runner',
      event('error', { blocks: true, cause: 'runner_lost', stage: null }),
    ],
    [
      'a block the runner may not raise: an expired question',
      event('error', { blocks: true, cause: 'approval_expired', stage: null }),
    ],
    ['a refusal of an unknown kind', event('error', { ...REFUSED_BAD, refusal: 'overload' })],
    [
      'a refusal with a reset that is not a time',
      event('error', { ...REFUSED_BAD, resets_at: 'soon' }),
    ],
    ['a refusal with an unknown window', event('error', { ...REFUSED_BAD, window: 'monthly' })],
    ['a refusal with a fractional status', event('error', { ...REFUSED_BAD, api_status: 4.5 })],
    ['a refusal with no message', event('error', { ...REFUSED_BAD, message: undefined })],
    ...(
      [
        ['no missing', { missing: undefined }],
        ['a missing of another kind', { missing: 'other' }],
        ['no message', { message: undefined }],
        ['no command', { command: undefined }],
        ['no output', { output: undefined }],
      ] as const
    ).map(([name, change]): [string, ReturnType<typeof event>] => [
      `a cannot_run block with ${name}`,
      event('error', {
        blocks: true,
        cause: 'cannot_run',
        stage: 'tests',
        missing: 'command',
        command: 'npm test',
        message: 'm',
        output: 'o',
        ...change,
      }),
    ]),
    [
      'a failed step with no command',
      event('error', { blocks: true, cause: 'step_failed', stage: 'push' }),
    ],
    [
      'a plan approval with no id',
      event('approval_requested', { kind: 'plan', question: 'Approve?' }),
    ],
    [
      'a question from the runner rather than an agent',
      event('approval_requested', {
        approval_id: '00000000-0000-4000-8000-00000000000a',
        kind: 'question',
        question: 'Which?',
      }),
    ],
    [
      'a plan approval outside a phase',
      event(
        'approval_requested',
        { approval_id: '00000000-0000-4000-8000-00000000000a', kind: 'plan', question: 'Approve?' },
        { phase_id: null },
      ),
    ],
  ])('refuses %s', (_name, input) => {
    expect(() => effectOf(input)).toThrow(/payload/)
  })
})
