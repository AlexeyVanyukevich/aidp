import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PhaseName, RunWork } from '../../src/contract.js'
import { MOCKUP_FILE, mockupHandoffInput } from '../../src/phases/mockup.js'
import {
  buildHandoff,
  diffCut,
  linkedProjects,
  pullRequestBody,
  testOutputCut,
} from '../../src/phases/handoff.js'

const BASE = {
  taskKey: 'PAY-42',
  title: 'Retry <webhooks> & more',
  phase: 'build' as const,
  attempt: 2,
  specVersion: 3,
  specMd: '## Requirements\n1. R1 – x',
  budgetUsd: 3,
  summaries: [{ phase: 'plan', attempt: 1, text: 'Planned two steps' }],
}

const BASE_RUN = {
  criterion: 'AC1',
  command: 'sh tally.sh "x"',
  base_commit: 'abc1234',
  runs: 3,
  passed: 2,
  failed: 1,
  quoted_lines: ['runs 3 passed 2 <failed 1>'],
}
const BASE_RUN_TAG = [
  '<base_run criterion="AC1" command="sh tally.sh &quot;x&quot;" base_commit="abc1234" runs="3" passed="2" failed="1">',
  '<line>runs 3 passed 2 &lt;failed 1&gt;</line>',
  '</base_run>',
].join('\n')

const REPORTS = [
  {
    attempt: 1,
    base_runs: [BASE_RUN],
    tests: [
      {
        name: 'tests/unit/a.test.ts > adds "two" <numbers>',
        command: 'npx vitest run a',
        way: 'before_code' as const,
        failing_line: 'AssertionError: expected "a" to be <b>',
        stubs: [
          { file: 'src/a.ts', name: 'add', kept: 'stubbed' as const },
          { file: 'src/b.ts', kept: 'whole' as const },
          {
            file: 'src/c.ts',
            name: 'wake',
            kept: 'partial' as const,
            removed: 'the "wake" <lines> & more',
          },
        ],
        changed_assertions: true,
      },
      {
        name: 'tests/unit/b.test.ts > guards',
        reason: 'guards_base' as const,
        why: 'the base has it',
      },
    ],
  },
  {
    attempt: 2,
    base_runs: [],
    tests: [
      {
        name: 'c',
        command: 'k',
        way: 'against_base' as const,
        failing_line: 'l',
      },
    ],
  },
]

describe('the build reports element', () => {
  const ATTEMPT_ONE = [
    '<build_report attempt="1">',
    '<test name="tests/unit/a.test.ts &gt; adds &quot;two&quot; &lt;numbers&gt;" command="npx vitest run a" way="before_code" failing_line="AssertionError: expected &quot;a&quot; to be &lt;b&gt;" changed_assertions="yes">',
    '<stub file="src/a.ts" name="add" kept="stubbed"/>',
    '<stub file="src/b.ts" kept="whole"/>',
    '<stub file="src/c.ts" name="wake" kept="partial" removed="the &quot;wake&quot; &lt;lines&gt; &amp; more"/>',
    '</test>',
    '<test name="tests/unit/b.test.ts &gt; guards" reason="guards_base" why="the base has it" changed_assertions="no"/>',
    BASE_RUN_TAG,
    '</build_report>',
  ].join('\n')

  it.each(['build', 'verify'] as const)('is carried after the context in a %s handoff', (phase) => {
    const text = buildHandoff({ ...BASE, phase, buildReports: REPORTS })
    expect(text).toContain(`<build_reports>\n${ATTEMPT_ONE}\n`)
    expect(text).toContain(
      '<test name="c" command="k" way="against_base" failing_line="l" changed_assertions="no"></test>',
    )
    expect(text.indexOf('<build_reports>')).toBeGreaterThan(text.indexOf('</context>'))
    expect(text.indexOf('<build_reports>')).toBeLessThan(text.indexOf('<return_format>'))
  })

  it.each([
    ['a plan handoff with reports', { phase: 'plan' as const, buildReports: REPORTS }],
    ['a build handoff with none', { phase: 'build' as const, buildReports: [] }],
    ['a build handoff without the field', { phase: 'build' as const }],
  ])('is left out of %s', (_name, over) => {
    expect(buildHandoff({ ...BASE, ...over })).not.toContain('<build_reports>')
  })

  it.each(['build', 'verify'] as const)(
    'shows a group with only a base run in a %s handoff',
    (phase) => {
      const text = buildHandoff({
        ...BASE,
        phase,
        buildReports: [{ attempt: 3, run: 2, tests: [], base_runs: [BASE_RUN] }],
      })
      expect(text).toContain(`<build_report run="2" attempt="3">\n${BASE_RUN_TAG}\n</build_report>`)
    },
  )

  it('lists the groups in the order given, so the last is the latest', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'verify',
      buildReports: [
        { attempt: 3, run: 1, tests: [], base_runs: [BASE_RUN] },
        { attempt: 1, tests: [], base_runs: [BASE_RUN] },
      ],
    })
    expect(text.indexOf('<build_report run="1" attempt="3">')).toBeGreaterThan(-1)
    expect(text.indexOf('<build_report run="1" attempt="3">')).toBeLessThan(
      text.indexOf('<build_report attempt="1">'),
    )
  })

  it('marks a group saved before base runs existed legacy="yes", and no other', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'verify',
      buildReports: [
        { ...REPORTS[0]!, base_runs: [], legacy: true },
        { ...REPORTS[1]!, attempt: 2 },
      ],
    })
    expect(text).toContain('<build_report attempt="1" legacy="yes">\n<test ')
    expect(text).toContain('<build_report attempt="2">\n<test ')
  })

  it('has the build return format, and no handoff names the old tag', () => {
    expect(buildHandoff(BASE)).toContain(
      '<return_format>Call save_build_report for every test the branch adds or changes, and every run on the base a criterion asks for, that no entry in &lt;build_reports&gt; proves, then reply with one paragraph.</return_format>',
    )
    for (const phase of ['spec', 'plan', 'build', 'verify', 'title', 'rephrase', 'help'] as const)
      expect(buildHandoff({ ...BASE, phase, buildReports: REPORTS })).not.toContain(
        'build_report status=',
      )
  })
})

describe('buildHandoff', () => {
  it('follows the platform design’s handoff contract, escaping text', () => {
    const text = buildHandoff({ ...BASE, plan: '1. Backoff', verifyReport: '| AC1 | ✘ fail |' })
    expect(text).toContain(
      '<task id="PAY-42" phase="build" attempt="2">Retry &lt;webhooks&gt; &amp; more</task>',
    )
    expect(text).toContain('<spec version="3">')
    expect(text).toContain('<summary phase="plan" attempt="1">Planned two steps</summary>')
    expect(text).toContain('<verify_report>')
    expect(text).toContain('<budget usd="3.00"/>')
    expect(text).toContain('<return_format>')
  })

  it('carries the Re-run note in its own element, apart from the verifier’s note', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'verify',
      note: 'The base moved.',
      rerunNote: 'keep <tests> in tests/unit',
    })
    expect(text.match(/<rerun_note>/g)).toHaveLength(1)
    expect(text).toContain('<rerun_note>\nkeep &lt;tests&gt; in tests/unit\n</rerun_note>')
    expect(text).toContain('<note>\nThe base moved.\n</note>')
    expect(buildHandoff(BASE)).not.toContain('<rerun_note>')
  })

  it('carries a send-back’s note in one escaped element, in a continuing run’s handoffs only (AC11)', () => {
    for (const phase of ['build', 'verify'] as const) {
      const text = buildHandoff({ ...BASE, phase, changesNote: 'fix <the> comment & more' })
      expect(text.match(/<changes_note>/g)).toHaveLength(1)
      expect(text).toContain('<changes_note>\nfix &lt;the&gt; comment &amp; more\n</changes_note>')
      expect(buildHandoff({ ...BASE, phase })).not.toContain('<changes_note>')
    }
  })

  it('labels the reports and summaries of earlier runs with their run and attempt (AC12)', () => {
    const entry = {
      name: 'tests/unit/t.test.ts > T',
      command: 'npx vitest run t',
      way: 'before_code' as const,
      failing_line: 'AssertionError: x',
    }
    const text = buildHandoff({
      ...BASE,
      phase: 'verify',
      summaries: [
        { phase: 'build', attempt: 1, text: 'base run: ok', run: 1 },
        { phase: 'build', attempt: 1, text: 'own build' },
      ],
      buildReports: [
        { attempt: 2, run: 1, tests: [entry], base_runs: [] },
        { attempt: 1, tests: [{ ...entry, name: 'own' }], base_runs: [] },
      ],
    })
    expect(text).toContain('<build_report run="1" attempt="2">')
    expect(text).toContain('<test name="tests/unit/t.test.ts &gt; T"')
    expect(text).toContain('<build_report attempt="1">')
    expect(text).toContain('<summary run="1" phase="build" attempt="1">base run: ok</summary>')
    expect(text).toContain('<summary phase="build" attempt="1">own build</summary>')
  })

  it('writes the pull request body from the run, the tested section, the cuts and the report', () => {
    expect(
      pullRequestBody({
        taskKey: 'PAY-42',
        run: 2,
        specVersion: 3,
        tested: 'Tested on `main` at `abc`.\n\n',
        cuts: '',
        report: 'all pass',
      }),
    ).toBe(
      'PAY-42, run 2, spec v3.\n\nTested on `main` at `abc`.\n\n## Verify report\n\nall pass\n',
    )
  })

  const MANAGED_PHASES: PhaseName[] = ['spec', 'plan', 'build', 'verify']
  const MANAGED_WORDS = [
    'name this board',
    'its task keys',
    'its API',
    'its projects',
    'no file under `docs/superpowers/`',
    'overrides a repository rule',
    '`docs/architecture.md` and the README',
  ]

  it.each(MANAGED_PHASES)(
    'puts the managed project element before the constraints in %s',
    (phase) => {
      const text = buildHandoff({ ...BASE, phase, managedProject: { baseBranch: 'main' } })
      const at = text.indexOf('<managed_project base_branch="main">')
      expect(at).toBeGreaterThan(-1)
      expect(at).toBeLessThan(text.indexOf('<constraints>'))
      const element = text.slice(at, text.indexOf('</managed_project>'))
      for (const words of MANAGED_WORDS) expect(element).toContain(words)
    },
  )

  it.each(MANAGED_PHASES)(
    'leaves the managed project element out of %s for the board itself',
    (phase) => {
      expect(buildHandoff({ ...BASE, phase })).not.toContain('<managed_project')
    },
  )

  it.each([
    {
      name: 'managed, nothing before the report',
      managed: true,
      tested: '',
      cuts: '',
      body: '## Verify report\n\nall pass\n',
    },
    {
      name: 'managed, tested',
      managed: true,
      tested: 'Tested on `main` at `abc`.\n\n',
      cuts: '',
      body: 'Tested on `main` at `abc`.\n\n## Verify report\n\nall pass\n',
    },
    {
      name: 'managed, cuts',
      managed: true,
      tested: '',
      cuts: 'Cuts.\n\n',
      body: 'Cuts.\n\n## Verify report\n\nall pass\n',
    },
  ])('writes a managed project pull request body: $name', ({ tested, cuts, body }) => {
    expect(
      pullRequestBody({
        taskKey: 'PAY-42',
        run: 2,
        specVersion: 3,
        tested,
        cuts,
        report: 'all pass',
        managed: true,
      }),
    ).toBe(body)
  })

  const TAKEN = 'This branch has this name because the usual one was already taken on origin.\n\n'
  it.each([
    {
      name: 'unmanaged, renamed',
      managed: false,
      renamed: true,
      body: `PAY-42, run 2, spec v3.\n\n${TAKEN}Tested on \`main\` at \`abc\`.\n\n## Verify report\n\nall pass\n`,
    },
    {
      name: 'managed, renamed',
      managed: true,
      renamed: true,
      body: `${TAKEN}Tested on \`main\` at \`abc\`.\n\n## Verify report\n\nall pass\n`,
    },
    {
      name: 'unmanaged, not renamed',
      managed: false,
      renamed: false,
      body: 'PAY-42, run 2, spec v3.\n\nTested on `main` at `abc`.\n\n## Verify report\n\nall pass\n',
    },
    {
      name: 'managed, not renamed',
      managed: true,
      renamed: false,
      body: 'Tested on `main` at `abc`.\n\n## Verify report\n\nall pass\n',
    },
  ])(
    'puts one sentence about a taken branch name in the body: $name',
    ({ managed, renamed, body }) => {
      expect(
        pullRequestBody({
          taskKey: 'PAY-42',
          run: 2,
          specVersion: 3,
          tested: 'Tested on `main` at `abc`.\n\n',
          cuts: '',
          report: 'all pass',
          managed,
          renamed,
        }),
      ).toBe(body)
    },
  )

  const PHASES_FOR_NOTE: { phase: PhaseName; carries: boolean }[] = [
    { phase: 'plan', carries: true },
    { phase: 'build', carries: true },
    { phase: 'verify', carries: true },
    { phase: 'spec', carries: false },
    { phase: 'title', carries: false },
    { phase: 'rephrase', carries: false },
    { phase: 'help', carries: false },
  ]
  it.each(PHASES_FOR_NOTE)(
    'AC1: the approval note in one escaped element for $phase: $carries',
    ({ phase, carries }) => {
      const text = buildHandoff({ ...BASE, phase, approvalNote: 'avoid <fake> & clocks' })
      expect(text.match(/<approval_note>/g)?.length ?? 0).toBe(carries ? 1 : 0)
      if (carries)
        expect(text).toContain('<approval_note>\navoid &lt;fake&gt; &amp; clocks\n</approval_note>')
      expect(buildHandoff({ ...BASE, phase })).not.toContain('<approval_note>')
    },
  )

  it('carries the approval note and the Re-run note together when planning again', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'plan',
      approvalNote: 'a',
      rerunNote: 'b',
    })
    expect(text.match(/<approval_note>/g)).toHaveLength(1)
    expect(text.match(/<rerun_note>/g)).toHaveLength(1)
  })

  it('cuts a long previous plan with the shared cut', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'plan',
      previousPlans: [{ run: 1, accepted: false, text: 'p'.repeat(20_050) }],
    })
    expect(text).toContain('[previous plan cut: 50 more characters]')
  })

  it('omits sections it was not given', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'plan',
      attempt: 1,
      summaries: [],
      budgetUsd: null,
    })
    expect(text).not.toContain('<diff>')
    expect(text).not.toContain('<budget')
  })
})

// Slice 3 spec §5: a draft starts from the task's description, and a redraft from a version
// and the owner's note.
describe('buildHandoff for the spec phase', () => {
  const DRAFT = {
    taskKey: 'PAY-42',
    title: 'Retry webhooks',
    phase: 'spec' as const,
    attempt: 1,
    description: 'Retry <failed> webhooks & log them',
    budgetUsd: null,
    summaries: [],
  }

  it('gives a first draft the description and the return format, and no spec', () => {
    const text = buildHandoff(DRAFT)
    expect(text).toContain('<task id="PAY-42" phase="spec" attempt="1">Retry webhooks</task>')
    expect(text).toContain(
      '<description>\nRetry &lt;failed&gt; webhooks &amp; log them\n</description>',
    )
    expect(text).not.toContain('<spec')
    expect(text).not.toContain('<note>')
    expect(text).toContain(
      '<return_format>Call save_spec until the lint is clean, then reply with one paragraph.</return_format>',
    )
  })

  it('gives a redraft the version it redrafts and the owner’s note', () => {
    const text = buildHandoff({
      ...DRAFT,
      specVersion: 2,
      specMd: '## Requirements\n1. R1 – x',
      note: 'Say <how> long',
    })
    expect(text).toContain('<spec version="2">\n## Requirements\n1. R1 – x\n</spec>')
    expect(text).toContain('<note>\nSay &lt;how&gt; long\n</note>')
  })
})

// AIDP-25: a planner starting again is shown the plans of earlier runs, apart from <plan>.
describe('buildHandoff with previous plans', () => {
  const PLANNER = { ...BASE, phase: 'plan' as const, attempt: 1, summaries: [] }
  interface Row {
    name: string
    previous: { run: number; accepted: boolean; text: string }[] | undefined
    tags: string[]
  }
  const ROWS: Row[] = [
    {
      name: 'AC9: one accepted plan',
      previous: [{ run: 1, accepted: true, text: 'plan <one>' }],
      tags: [
        '<previous_plan run="1" spec_version="3" accepted="yes">\nplan &lt;one&gt;\n</previous_plan>',
      ],
    },
    {
      name: 'AC10: an unaccepted newest and an accepted older one, in that order',
      previous: [
        { run: 2, accepted: false, text: 'two' },
        { run: 1, accepted: true, text: 'one' },
      ],
      tags: [
        '<previous_plan run="2" spec_version="3" accepted="no">\ntwo\n</previous_plan>',
        '<previous_plan run="1" spec_version="3" accepted="yes">\none\n</previous_plan>',
      ],
    },
  ]
  it.each(ROWS)('$name', ({ previous, tags }) => {
    const text = buildHandoff({ ...PLANNER, previousPlans: previous })
    for (const tag of tags) expect(text).toContain(tag)
    expect(text.indexOf(tags[0] ?? '')).toBeLessThan(text.indexOf('<constraints>'))
    expect(text).not.toContain('<plan>')
  })

  it.each([undefined, []])('AC11: %j adds nothing', (previous) => {
    const without = buildHandoff(PLANNER)
    expect(buildHandoff({ ...PLANNER, previousPlans: previous })).toBe(without)
    expect(without).not.toContain('previous_plan')
  })

  it('cuts a plan at 20,000 characters', () => {
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [{ run: 1, accepted: true, text: 'p'.repeat(25_000) }],
    })
    expect(text).toContain('[previous plan cut: 5000 more characters]')
  })
})

describe('buildHandoff with plan answers', () => {
  const PLANNER = { ...BASE, phase: 'plan' as const, attempt: 1, summaries: [] }
  const ans = (run: number, size: number, ch = 'a') => ({
    run,
    approved: false,
    text: ch.repeat(size),
  })
  const tagRuns = (text: string) =>
    [...text.matchAll(/<plan_answer run="(\d+)"/g)].map((m) => Number(m[1]))

  interface Row {
    name: string
    answers: { run: number; approved: boolean; text: string }[]
    shown: number[]
    leftOut: string | null
  }
  const ROWS: Row[] = [
    {
      name: 'AC11: six 4,000-character answers keep the five newest',
      answers: [1, 1, 2, 3, 4, 5].map((r) => ans(r, 4_000)),
      shown: [1, 2, 3, 4, 5],
      leftOut: '<plan_answers_left_out count="1" runs="1"/>',
    },
    {
      name: 'AC12: exactly 20,000 characters, all shown',
      answers: [1, 2, 3, 4, 5].map((r) => ans(r, 4_000)),
      shown: [1, 2, 3, 4, 5],
      leftOut: null,
    },
    {
      name: 'AC13: the first answer that does not fit ends the walk',
      answers: [500, 2_000, 4_000, 4_000, 4_000, 4_000, 3_000].map((n, i) => ans(i + 1, n)),
      shown: [3, 4, 5, 6, 7],
      leftOut: '<plan_answers_left_out count="2" runs="1,2"/>',
    },
    {
      name: 'AC14: the bound counts unescaped text',
      answers: [1, 2, 3, 4, 5]
        .map((r) => ans(r, 4_000, '<&'))
        .map((a) => ({
          ...a,
          text: a.text.slice(0, 4_000),
        })),
      shown: [1, 2, 3, 4, 5],
      leftOut: null,
    },
  ]
  it.each(ROWS)('$name', ({ answers, shown, leftOut }) => {
    const text = buildHandoff({ ...PLANNER, planAnswers: answers })
    expect(tagRuns(text)).toEqual(shown)
    if (leftOut === null) expect(text).not.toContain('<plan_answers_left_out')
    else expect(text).toContain(leftOut)
  })

  it('AC9: tags follow the previous plan, in order, escaped, before the constraints', () => {
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [{ run: 1, accepted: true, text: 'p' }],
      planAnswers: [
        { run: 2, approved: false, text: 'use <tests>' },
        { run: 3, approved: true, text: 'ok' },
      ],
    })
    const at = [
      '<previous_plan',
      '<plan_answer run="2" spec_version="3" approved="no">\nuse &lt;tests&gt;\n</plan_answer>',
      '<plan_answer run="3" spec_version="3" approved="yes">\nok\n</plan_answer>',
      '<constraints>',
    ].map((t) => text.indexOf(t))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it.each([undefined, []])('AC8: %j adds nothing', (planAnswers) => {
    expect(buildHandoff({ ...PLANNER, planAnswers })).toBe(buildHandoff(PLANNER))
    expect(buildHandoff(PLANNER)).not.toContain('<plan_answer')
  })

  it('AC10: a build handoff carries no answer', () => {
    const text = buildHandoff({ ...BASE, phase: 'build', planAnswers: [ans(1, 10)] })
    expect(text).not.toContain('<plan_answer')
  })

  it('AC7: a verify handoff carries the tags and the left-out tag as a plan handoff does', () => {
    const answers = [1, 1, 2, 3, 4, 5].map((r) => ans(r, 4_000))
    const text = buildHandoff({ ...BASE, phase: 'verify', planAnswers: answers })
    expect(tagRuns(text)).toEqual([1, 2, 3, 4, 5])
    expect(text).toContain('<plan_answers_left_out count="1" runs="1"/>')
  })
})

describe('buildHandoff with spec versions on earlier plans and answers (AIDP-55)', () => {
  const PLANNER = { ...BASE, phase: 'plan' as const, attempt: 1, summaries: [], specVersion: 2 }
  it('AC13: tags carry the version they were given on', () => {
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [{ run: 1, spec_version: 1, accepted: true, text: 'p' }],
      planAnswers: [{ run: 1, spec_version: 1, approved: false, text: 'a' }],
    })
    expect(text).toContain('<previous_plan run="1" spec_version="1" accepted="yes">')
    expect(text).toContain('<plan_answer run="1" spec_version="1" approved="no">')
  })
  it('AC13: a verify handoff tags its answer with its own version', () => {
    const text = buildHandoff({
      ...BASE,
      phase: 'verify',
      specVersion: 2,
      planAnswers: [{ run: 2, spec_version: 2, approved: true, text: 'a' }],
    })
    expect(text).toContain('<plan_answer run="2" spec_version="2" approved="yes">')
  })
  it('AC13: an entry without a version is tagged with the handoff’s own', () => {
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [{ run: 1, accepted: true, text: 'p' }],
      planAnswers: [{ run: 1, approved: false, text: 'a' }],
    })
    expect(text).toContain('<previous_plan run="1" spec_version="2" accepted="yes">')
    expect(text).toContain('<plan_answer run="1" spec_version="2" approved="no">')
  })
})

describe('buildHandoff with a failed delivery run (AIDP-55)', () => {
  const SPEC = { ...BASE, phase: 'spec' as const, attempt: 1, summaries: [] }
  it('AC8: one escaped <failed_run> element when the run is given', () => {
    const text = buildHandoff({ ...SPEC, failedRun: { run: 4, reason: 'AC4 <b>&' } })
    expect(text.match(/<failed_run/g)).toHaveLength(1)
    expect(text).toContain('<failed_run run="4">\nAC4 &lt;b&gt;&amp;\n</failed_run>')
  })
  it.each([undefined, null])('AC8: %j adds no element', (failedRun) => {
    expect(buildHandoff({ ...SPEC, failedRun })).not.toContain('<failed_run')
  })
})

describe('buildHandoff with a plan note', () => {
  const NOTE = 'a < b & c'
  const ELEMENT = '<plan_note>\na &lt; b &amp; c\n</plan_note>'
  it.each([
    ['build', true],
    ['verify', true],
    ['plan', false],
  ] as const)('a %s handoff given a plan note carries the element: %s', (phase, carries) => {
    const text = buildHandoff({ ...BASE, phase, planNote: NOTE })
    if (carries) expect(text).toContain(ELEMENT)
    else expect(text).not.toContain('<plan_note')
  })
  it.each([undefined, null])('a build handoff given %j carries no element', (planNote) => {
    expect(buildHandoff({ ...BASE, planNote })).not.toContain('<plan_note')
  })
  it('a build handoff with a note still carries no plan answer', () => {
    const text = buildHandoff({
      ...BASE,
      planNote: NOTE,
      planAnswers: [{ run: 1, approved: true, text: 'ok' }],
    })
    expect(text).not.toContain('<plan_answer')
  })
})

// A run's linked projects: read-only checkouts, listed for every phase.
describe('buildHandoff with linked projects', () => {
  const LINKED = [
    {
      key: 'ZLC',
      name: 'Zellige <kit>',
      github_repo: 'owner/zellige',
      base_branch: 'main',
      path: '/home/worktrees/run-linked/ZLC',
      note: 'the kit, for <Button> & co',
    },
    {
      key: 'ABC',
      name: 'Alpha',
      github_repo: 'owner/alpha',
      base_branch: 'trunk',
      path: '/home/worktrees/run-linked/ABC',
      note: 'first',
    },
  ]
  const PHASES = ['spec', 'plan', 'build', 'verify'] as const

  it.each(PHASES)('AC18: lists the checkouts by key in the %s handoff, escaped', (phase) => {
    const text = buildHandoff({ ...BASE, phase, linked: LINKED })
    expect(text).toContain(
      '<project key="ZLC" name="Zellige &lt;kit&gt;" github_repo="owner/zellige" base_branch="main" path="/home/worktrees/run-linked/ZLC">the kit, for &lt;Button&gt; &amp; co</project>',
    )
    expect(text.indexOf('<project key="ABC"')).toBeLessThan(text.indexOf('<project key="ZLC"'))
    expect(text).toContain(linkedProjects(LINKED))
    expect(text).toContain('<linked_projects>')
    expect(text).toContain('may be read and never changed')
  })

  it.each(PHASES)('AC18: is unchanged from before in the %s handoff without links', (phase) => {
    const without = buildHandoff({ ...BASE, phase })
    expect(buildHandoff({ ...BASE, phase, linked: [] })).toBe(without)
    expect(without).not.toContain('linked_projects')
    expect(without).toContain(
      '<constraints>Work only inside this worktree. Never push. Stop and say so in your reply if the spec cannot be met as written.</constraints>',
    )
  })
})

interface BaseRow {
  name: string
  phase: 'spec' | 'plan' | 'build' | 'verify'
  base?: { branch: string; commit?: string }
  expected: string | null
}
const BASE_ROWS: BaseRow[] = [
  {
    name: 'spec with a base',
    phase: 'spec',
    base: { branch: 'main', commit: 'a'.repeat(40) },
    expected: `<base branch="main" commit="${'a'.repeat(40)}"/>`,
  },
  { name: 'spec without a base', phase: 'spec', expected: null },
  { name: 'spec with a branch only', phase: 'spec', base: { branch: 'main' }, expected: null },
  { name: 'plan', phase: 'plan', expected: null },
  { name: 'plan with a base', phase: 'plan', base: { branch: 'main' }, expected: null },
  {
    name: 'build with a base and its commit',
    phase: 'build',
    base: { branch: 'main', commit: 'a'.repeat(40) },
    expected: `<base branch="main" commit="${'a'.repeat(40)}"/>`,
  },
  {
    name: 'build with a quote in the branch',
    phase: 'build',
    base: { branch: 'ma"in', commit: 'a'.repeat(40) },
    expected: `<base branch="ma&quot;in" commit="${'a'.repeat(40)}"/>`,
  },
  {
    name: 'build with a quote in the commit',
    phase: 'build',
    base: { branch: 'main', commit: 'a"b' },
    expected: '<base branch="main" commit="a&quot;b"/>',
  },
  { name: 'verify', phase: 'verify', expected: null },
  { name: 'verify with a base', phase: 'verify', base: { branch: 'main' }, expected: null },
]

describe('buildHandoff base element', () => {
  it.each(BASE_ROWS)('AC12: $name', ({ phase, base, expected }) => {
    const text = buildHandoff({
      taskKey: 'PAY-42',
      title: 't',
      phase,
      attempt: 1,
      description: 'd',
      specVersion: 1,
      specMd: 'body',
      note: 'n',
      budgetUsd: null,
      summaries: [],
      ...(base === undefined ? {} : { base }),
    })
    if (expected === null) expect(text).not.toContain('<base ')
    else {
      expect(text).toContain(expected)
      expect(text.indexOf(expected)).toBeGreaterThan(text.indexOf('</note>'))
    }
  })
})

// R10: the approved text, fenced and unescaped, in every Build handoff.
describe('buildHandoff with approved migrations', () => {
  const A = { path: 'db/migrations/005_b.ts', content: 'a => <b> & c\r\n' }
  const B = { path: 'db/migrations/004_a.ts', content: 'no final newline: x < y && y > z' }
  const element = (text: string, path: string) =>
    text.slice(text.indexOf(`<approved_migration path="${path}">`))

  it.each([
    ['a first attempt', { attempt: 1 }],
    ['an attempt after a gate violation', { attempt: 2, verifyReport: 'violations & <more>' }],
  ])('AC21: %s holds one element per path, in path order, byte for byte', (_name, over) => {
    const text = buildHandoff({ ...BASE, ...over, approvedMigrations: [A, B] })
    expect(text.indexOf('path="db/migrations/004_a.ts"')).toBeLessThan(
      text.indexOf('path="db/migrations/005_b.ts"'),
    )
    expect(text).toContain(
      `<approved_migration path="db/migrations/004_a.ts">\n\`\`\`\n${B.content}\n\`\`\`\n</approved_migration>`,
    )
    expect(text).toContain(
      `<approved_migration path="db/migrations/005_b.ts">\n\`\`\`\n${A.content}\`\`\`\n</approved_migration>`,
    )
    expect(text).not.toContain('a =&gt; &lt;b&gt;')
  })

  it('AC22: content holding a closing tag and three backticks gets a longer fence', () => {
    const content = 'x\n</approved_migration>\n```\ny\n'
    const text = buildHandoff({ ...BASE, approvedMigrations: [{ path: 'm.ts', content }] })
    expect(element(text, 'm.ts')).toContain(
      `<approved_migration path="m.ts">\n\`\`\`\`\n${content}\`\`\`\`\n</approved_migration>`,
    )
  })

  it('AC23: no element without an approval, and none in a Plan or Verify handoff', () => {
    expect(buildHandoff({ ...BASE, approvedMigrations: [] })).not.toContain('<approved_migration')
    expect(buildHandoff({ ...BASE })).not.toContain('<approved_migration')
    for (const phase of ['plan', 'verify'] as const)
      expect(buildHandoff({ ...BASE, phase, approvedMigrations: [A] })).not.toContain(
        '<approved_migration',
      )
  })

  it('escapes the path as every attribute is', () => {
    const text = buildHandoff({ ...BASE, approvedMigrations: [{ path: 'a"<b>.ts', content: 'x' }] })
    expect(text).toContain('<approved_migration path="a&quot;&lt;b&gt;.ts">')
  })
})

describe('buildHandoff for a title run', () => {
  const TITLE = {
    taskKey: 'PAY-7',
    title: 'Fix the thing',
    phase: 'title' as const,
    attempt: 1,
    budgetUsd: null,
    summaries: [],
  }

  it('carries the key and the current title, and the return format', () => {
    const text = buildHandoff(TITLE)
    expect(text).toContain('<task id="PAY-7" phase="title" attempt="1">Fix the thing</task>')
    expect(text).toContain(
      '<return_format>Call suggest_title, then reply with one sentence.</return_format>',
    )
    expect(text).not.toContain('<description>')
  })

  it('carries the description when there is one', () => {
    expect(buildHandoff({ ...TITLE, description: 'Drafts <vanish>' })).toContain(
      '<description>\nDrafts &lt;vanish&gt;\n</description>',
    )
  })
})

const lines = (count: number, width: number) => `${'x'.repeat(width - 1)}\n`.repeat(count)
const P = '/runs/1/verify.diff'
const T = '/runs/1/test-output.txt'
const REST = (n: number) => `${'r'.repeat(n - 26)}Test Files  12 passed (12)`

describe('the diff in the Verify handoff', () => {
  const rows: { name: string; diff: string; path?: string; has: string[]; hasNot: string[] }[] = [
    { name: '59,999 characters', diff: 'd'.repeat(59_999), has: [], hasNot: ['[diff cut'] },
    { name: '60,000 characters', diff: 'd'.repeat(60_000), has: [], hasNot: ['[diff cut'] },
    {
      name: '80,000 characters ending a line at the cut',
      diff: lines(800, 100),
      has: [
        `${lines(600, 100)}[diff cut: 20000 more characters; the rest begins at line 601 of ${P}]`,
      ],
      hasNot: [`\n\n[diff cut`],
    },
    {
      name: '70,000 characters cut inside line 858',
      diff: lines(1000, 70),
      has: [`\n[diff cut: 10000 more characters; the rest begins at line 858 of ${P}]`],
      hasNot: ['\n\n[diff cut'],
    },
    {
      name: 'text and path with markup',
      diff: `${'a'.repeat(60_000)}<&>`,
      path: '/runs/<1>/verify.diff',
      has: ['of /runs/&lt;1&gt;/verify.diff]'],
      hasNot: ['<1>'],
    },
  ]
  it.each(rows)('$name', ({ diff, path, has, hasNot }) => {
    const text = buildHandoff({ ...BASE, phase: 'verify', diff: { text: diff, path: path ?? P } })
    if (diff.length <= 60_000) expect(text).toContain(`<diff>\n${diff}\n</diff>`)
    for (const h of has) expect(text).toContain(h)
    for (const h of hasNot) expect(text).not.toContain(h)
  })

  it('counts the line number from the line breaks of the kept text', () => {
    expect(diffCut(lines(1000, 70), P)).toContain('line 858 of')
  })
})

describe('the test output cut', () => {
  const HEAD = 'exit code: 0\n'
  const CUT = '[output cut to its end]\n'
  const M = (n: number) => `[test output cut: ${n} earlier characters; all of them are in ${T}]\n`
  const rows: { name: string; text: string; expected: string }[] = [
    {
      name: 'long rest after a head',
      text: HEAD + REST(30_000),
      expected: HEAD + M(10_000) + REST(30_000).slice(10_000),
    },
    {
      name: 'long rest after the two-line head',
      text: HEAD + CUT + 'z'.repeat(25_000),
      expected: HEAD + CUT + M(5_000) + 'z'.repeat(20_000),
    },
    { name: 'rest of exactly 20,000', text: HEAD + REST(20_000), expected: HEAD + REST(20_000) },
    {
      name: 'rest of 20,001',
      text: HEAD + 'z'.repeat(20_001),
      expected: HEAD + M(1) + 'z'.repeat(20_000),
    },
    {
      name: 'no line break',
      text: 'z'.repeat(25_000),
      expected: M(5_000) + 'z'.repeat(20_000),
    },
    { name: 'empty', text: '', expected: '' },
  ]
  it.each(rows)('$name', ({ text, expected }) => {
    expect(testOutputCut(text, T)).toBe(expected)
  })
})

describe('the flaky block at the end of a long test output', () => {
  const BLOCK = 'Flaky journeys:\n- tests/ui/spec-view.spec.ts:135 › Spec view › the editor saves'
  it('stays in <test_output>', () => {
    const text = `exit code: 0\n${'r'.repeat(30_000)}\n${BLOCK}`
    const handoff = buildHandoff({ ...BASE, phase: 'verify', testOutput: { text, path: T } })
    expect(handoff).toContain('[test output cut:')
    expect(handoff).toContain(BLOCK)
  })
})

describe('the commit the test run was given', () => {
  const output = { text: 'exit code: 0\nok\n', path: T }
  it.each([
    { name: 'a commit', since: 'abc123', holds: true },
    { name: 'none', since: undefined, holds: false },
  ])('AC12: with $name the Verify handoff holds <tests_since> as it should', ({ since, holds }) => {
    const handoff = buildHandoff({
      ...BASE,
      phase: 'verify',
      testOutput: output,
      ...(since === undefined ? {} : { testsSince: since }),
    })
    expect(handoff.includes('<tests_since')).toBe(holds)
    if (holds) expect(handoff).toContain('<tests_since commit="abc123"/>\n<test_output>')
  })
})

describe('the handoff module', () => {
  it('declares the file shapes and does no I/O', () => {
    const src = readFileSync(join(import.meta.dirname, '../../src/phases/handoff.ts'), 'utf8')
    expect(src).toContain('diff?: { text: string; path: string }')
    expect(src).toContain('testOutput?: { text: string; path: string }')
    expect(src).not.toMatch(/from 'node:fs'|from '\.\.\/git\.js'/)
  })
})

describe('the prototype element', () => {
  const PROTOTYPE = {
    characters: 1234,
    path: '/runs/<1>/prototype.html',
    states: ['default', 'empty & "long"'],
    kitGaps: ['Tabs <widget>'],
  }

  it.each(['plan', 'build', 'verify'] as const)(
    'is in the %s handoff, without the page',
    (phase) => {
      const text = buildHandoff({ ...BASE, phase, prototype: PROTOTYPE })
      expect(text).toContain(
        '<prototype spec_version="3" characters="1234" path="/runs/&lt;1&gt;/prototype.html">\n' +
          '<state>default</state>\n<state>empty &amp; "long"</state>\n' +
          '<kit_gap>Tabs &lt;widget&gt;</kit_gap>\n</prototype>',
      )
    },
  )

  it('is not in the spec handoff, nor when the run has none', () => {
    expect(buildHandoff({ ...BASE, phase: 'spec', prototype: PROTOTYPE })).not.toContain(
      '<prototype',
    )
    expect(buildHandoff({ ...BASE, phase: 'plan' })).not.toContain('<prototype')
  })
})

describe('the handoff of a spec run of a task filed from a mockup (AC25)', () => {
  const mockup = {
    number: 4,
    kit: 'zellige 1.2.0',
    approximates: true,
    characters: 120,
    path: '/run/mockup.html',
    states: ['Default', 'Empty <state>'],
    kitGaps: ['No skeleton'],
  }
  const input = { ...BASE, phase: 'spec' as const, mockup }

  it('names the file, the states and the kit gaps, and never the page', () => {
    const text = buildHandoff(input)
    expect(text).toContain(
      '<mockup number="4" kit="zellige 1.2.0" approximates="true" characters="120" path="/run/mockup.html">',
    )
    expect(text).toContain('<state>Empty &lt;state&gt;</state>')
    expect(text).toContain('<kit_gap>No skeleton</kit_gap>')
    expect(text).not.toContain('<html')
  })

  it('has no element when the task has no mockup', () => {
    expect(buildHandoff({ ...BASE, phase: 'spec' as const })).not.toContain('<mockup')
  })
})

describe('the mockup file of a spec run (AC25)', () => {
  it('is written to the run directory from the claim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mockup-file-'))
    try {
      const run = {
        mockup: {
          number: 2,
          kit: null,
          approximates: false,
          note: null,
          variant: { label: 'A', html: '<p>page</p>', states: ['S'], kit_gaps: ['G'] },
        },
      } as unknown as RunWork
      const out = mockupHandoffInput(run, dir)
      expect(readFileSync(join(dir, MOCKUP_FILE), 'utf8')).toBe('<p>page</p>')
      expect(out.mockup).toMatchObject({ number: 2, characters: 11, states: ['S'], kitGaps: ['G'] })
      expect(mockupHandoffInput({ mockup: null } as unknown as RunWork, dir)).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('buildHandoff with revisions and referenced plans', () => {
  const PLANNER = { ...BASE, phase: 'plan' as const, attempt: 1, summaries: [], specVersion: 1 }
  const plan = (revision: number | undefined, referenced: boolean, text = 'p') => ({
    run: 1,
    spec_version: 1,
    accepted: false,
    text,
    revision,
    referenced,
  })
  const answer = (revision: number | null | undefined, size = 10) => ({
    run: 1,
    spec_version: 1,
    approved: false,
    text: 'a'.repeat(size),
    revision,
  })

  it('AC7: revisions are written, the referenced plan after the unflagged ones', () => {
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [plan(3, false), plan(1, true)],
      planAnswers: [answer(1), answer(3)],
    })
    const at = [
      '<previous_plan run="1" spec_version="1" revision="3" accepted="no">',
      '<previous_plan run="1" spec_version="1" revision="1" accepted="no">',
      '<plan_answer run="1" spec_version="1" revision="1" approved="no">',
      '<plan_answer run="1" spec_version="1" revision="3" approved="no">',
    ].map((t) => text.indexOf(t))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('AC7: a referenced plan whose only answer was left out is not written', () => {
    const answers = [answer(1, 4_000), ...[3, 3, 3, 3, 3].map((r) => answer(r, 4_000))]
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [plan(3, false), plan(1, true)],
      planAnswers: answers,
    })
    expect(text).toContain('<plan_answers_left_out count="1" runs="1"/>')
    expect(text).toContain('revision="3" accepted')
    expect(text).not.toContain('<previous_plan run="1" spec_version="1" revision="1"')
  })

  it('AC8: with no revision every tag is as before and a referenced plan is not written', () => {
    const text = buildHandoff({
      ...PLANNER,
      previousPlans: [plan(undefined, false), plan(undefined, true, 'ref')],
      planAnswers: [answer(undefined), answer(null)],
    })
    expect(text).toContain('<previous_plan run="1" spec_version="1" accepted="no">')
    expect(text).toContain('<plan_answer run="1" spec_version="1" approved="no">')
    expect(text).not.toContain('revision=')
    expect(text).not.toContain('ref\n</previous_plan>')
  })

  it('AC15: a verify handoff leaves the revision off, a plan handoff has it', () => {
    const answers = [answer(2)]
    const verify = buildHandoff({ ...BASE, phase: 'verify', specVersion: 1, planAnswers: answers })
    expect(verify).toContain('<plan_answer run="1" spec_version="1" approved="no">')
    expect(verify).not.toContain('revision=')
    expect(buildHandoff({ ...PLANNER, planAnswers: answers })).toContain('revision="2"')
  })
})

describe('buildHandoff with build answers', () => {
  const PLANNER = { ...BASE, phase: 'plan' as const, attempt: 1, summaries: [], specVersion: 1 }
  const built = (run: number, text: string, request = 'src/a.ts') => ({
    run,
    spec_version: 1,
    kind: 'out_of_plan',
    decision: 'allow',
    request,
    text,
  })

  it('AC11: escaped tags follow the plan answers and precede the constraints', () => {
    const text = buildHandoff({
      ...PLANNER,
      planAnswers: [{ run: 1, approved: false, text: 'w' }],
      buildAnswers: [built(1, 'use <b> & c'), built(2, '', 'x.ts')],
    })
    expect(text).toContain(
      '<build_answer run="1" spec_version="1" kind="out_of_plan" decision="allow">\nsrc/a.ts\n\nuse &lt;b&gt; &amp; c\n</build_answer>',
    )
    expect(text).toContain('decision="allow">\nx.ts\n</build_answer>')
    const at = ['</plan_answer>', '<build_answer', '<constraints>'].map((t) => text.indexOf(t))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('AC11: over the bound the newest stay whole and the left-out tag ends the list', () => {
    const list = [1, 2, 3, 4].map((r) => built(r, 'x'.repeat(9_000), ''))
    const text = buildHandoff({ ...PLANNER, buildAnswers: list })
    expect(text).toContain('<build_answers_left_out count="2" runs="1,2"/>')
    expect(text.match(/<build_answer run=/g)).toHaveLength(2)
    expect(text.indexOf('<build_answers_left_out')).toBeGreaterThan(
      text.lastIndexOf('</build_answer>'),
    )
  })

  it.each(['build', 'verify'] as const)('AC11: a %s handoff carries none', (phase) => {
    const text = buildHandoff({ ...BASE, phase, buildAnswers: [built(1, 'w')] })
    expect(text).not.toContain('<build_answer')
  })
})

describe('buildHandoff with the project’s spec lessons', () => {
  const lessons = ['Say <why> & how.', 'Name the file.']

  it('writes them after the task and before the description of a spec handoff', () => {
    const text = buildHandoff({ ...BASE, phase: 'spec', description: 'd', lessons })
    expect(text).toContain(
      '</task>\n<lessons>\n<lesson>Say &lt;why&gt; &amp; how.</lesson>\n<lesson>Name the file.</lesson>\n</lessons>\n<description>',
    )
  })

  it('writes no element for an empty list', () => {
    expect(buildHandoff({ ...BASE, phase: 'spec', lessons: [] })).not.toContain('<lessons>')
  })

  it.each(['plan', 'build', 'verify'] as const)('writes none for %s', (phase) => {
    expect(buildHandoff({ ...BASE, phase, lessons })).not.toContain('<lessons>')
  })
})
