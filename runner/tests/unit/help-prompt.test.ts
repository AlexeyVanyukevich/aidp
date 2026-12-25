import { describe, expect, it } from 'vitest'
import { AGENTS } from '../../src/phases/agents.js'
import { helpPrompt } from '../../src/help.js'
import { linkedProjects } from '../../src/phases/handoff.js'
import type { HelpWork } from '../../src/contract.js'

const prompt = AGENTS.helper!.prompt

describe('the helper’s instructions for decisions (AC26)', () => {
  const rows: { name: string; words: string }[] = [
    { name: 'a review reports missing requirements', words: 'review: report what is missing' },
    { name: 'a restatement judges nothing', words: 'judge nothing' },
    {
      name: 'a recommendation first says why the run stopped',
      words: 'first say in plain words why the run stopped',
    },
    {
      name: 'it never recommends resume when not resumable',
      words: 'Never recommend resume when resumable is false',
    },
    { name: 'mark_done names Check what is unfinished', words: 'Check what is unfinished' },
    {
      name: 'a check says plainly when nothing was produced',
      words: 'saying plainly when nothing was produced',
    },
    {
      name: 'a block at tests recommends allow_files for files the change breaks',
      words:
        'recommend allow_files, naming those files and the files their failures depend on in files',
    },
    {
      name: 'a block at tests names the files outside the plan that the change breaks',
      words: 'files outside the plan that the branch’s change breaks',
    },
    {
      name: 'a failure that also happens on the base is fixed on the base',
      words: 'also happens on the base, recommend a fix on the base, then Resume',
    },
    { name: 'it reads a decision with get_decision', words: 'Read it with get_decision' },
    { name: 'the question words stay', words: 'Do not change what is asked' },
  ]
  it.each(rows)('$name', ({ words }) => {
    expect(prompt).toContain(words)
  })
  it.each(['suggest_all', 'one answer for every question', 'consistent with', 'answers'])(
    'describes the whole-batch mode: %s',
    (words) => {
      expect(prompt).toContain(words)
    },
  )
  it('says why the run stopped before it recommends', () => {
    expect(prompt.indexOf('why the run stopped')).toBeLessThan(
      prompt.indexOf('then recommend one of'),
    )
  })
})

describe('the helper’s review of a project’s start (AC13)', () => {
  it.each([
    'When get_decision carries start_project: true',
    'check every registry version and deprecation the spec names with lookup_package and lookup_runtime',
    'each package of a linked project against its checkout, never a registry',
    'Report a wrong, outdated or deprecated choice as a finding, and one you could not check under unsure',
    'Check `## Project commands` against the requirements',
  ])('says %s', (words) => {
    expect(prompt).toContain(words)
  })
})

/** One paragraph of the helper's prompt, from its mode name to the next paragraph. */
const paragraph = (mode: string) => {
  const parts = prompt.split('\n\n')
  const from = parts.findIndex((part) => part.startsWith(`${mode}: `))
  const next = parts.findIndex(
    (part, i) =>
      i > from &&
      /^(?:(?:review|review_plan|restate|recommend|check|advise|code_review): ?|When the result: ?|Only what save_help_result saves reaches the owner)/.test(
        part,
      ),
  )
  return parts.slice(from, next === -1 ? undefined : next).join('\n\n')
}

describe('the advise paragraph', () => {
  it.each([
    'a finding or an improvement',
    '`kind`',
    'An improvement is never related and never carries a workaround',
    'judge whether the Benefit’s evidence and payoff hold',
  ])('says %s', (words) => {
    expect(paragraph('advise')).toContain(words)
  })
})

describe('the shared review shape in the helper’s instructions', () => {
  const modes = ['review', 'review_plan', 'code_review']
  const shared: { name: string; words: string }[] = [
    { name: 'a blocker', words: 'makes the work do the wrong thing or fail its own criteria' },
    { name: 'a next-gate point', words: 'the next agent can settle without a decision' },
    { name: 'an outside point', words: 'belongs to another task' },
    { name: 'no lighter destination', words: 'never move a finding to a lighter destination' },
    { name: 'evidence', words: '"not checked"' },
    { name: 'a tested fix', words: 'the cases it must not break' },
    {
      name: 'the filing test',
      words: 'Filing test: a finding becomes a proposal only when both hold',
    },
    {
      name: 'an outside point that fails it',
      words:
        'An outside finding that fails the filing test is not saved as a finding: list it under unsure, beginning "Not filed:"',
    },
  ]
  const rows = modes.flatMap((mode) => shared.map((row) => ({ mode, ...row })))
  it.each(rows)('$mode defines $name', ({ mode, words }) => {
    expect(paragraph(mode)).toContain(words)
  })

  const own: { mode: string; name: string; words: string }[] = [
    {
      mode: 'review_plan',
      name: 'a dropped point is a blocker that quotes it',
      words: 'blocker whose text quotes',
    },
    {
      mode: 'review_plan',
      name: 'a settled point is not raised again',
      words: 'Never raise a settled point again',
    },
    { mode: 'review_plan', name: 'it reads previous', words: 'previous.answer' },
    { mode: 'code_review', name: 'it picks a next step', words: 'next_step' },
    { mode: 'code_review', name: 'it reads plan_review_points', words: 'plan_review_points' },
    {
      mode: 'code_review',
      name: 'an unsettled point becomes a blocker or an outside finding',
      words: 'blocker or an outside finding',
    },
    {
      mode: 'code_review',
      name: 'a settled point is not raised',
      words: 'A settled point is not raised',
    },
  ]
  it.each(own)('$mode: $name', ({ mode, words }) => {
    expect(paragraph(mode)).toContain(words)
  })
})

describe('Review spec’s next step and the linked project in the helper’s instructions', () => {
  const steps: { name: string; words: string }[] = [
    { name: 'it saves next_step and reasoning', words: 'next_step' },
    {
      name: 'approve has no blocker and no next_gate finding',
      words: 'approve: no blocker and no next_gate finding',
    },
    {
      name: 'approve_with_note has a next_gate finding and no blocker',
      words: 'approve_with_note: no blocker and at least one next_gate finding',
    },
    { name: 'redraft has a blocker', words: 'redraft: at least one blocker' },
    { name: 'the reasoning says why not another step', words: 'why that step and not another' },
  ]
  it.each(steps)('review: $name', ({ words }) => {
    expect(paragraph('review')).toContain(words)
  })
  it.each(['review', 'review_plan', 'code_review'])(
    '%s says an outside finding may name a linked project',
    (mode) => {
      expect(paragraph(mode)).toContain('may carry project, the key of a linked project')
    },
  )
})

describe('the approval note and edits in the helper’s instructions', () => {
  it('review_plan raises a dropped note point as a blocker and not a kept one', () => {
    const text = paragraph('review_plan')
    expect(text).toContain('approval_note')
    expect(text).toContain('Check each point of a non-null approval_note against the current plan')
    expect(text).toContain('blocker whose text quotes the point')
    expect(text).toContain('A point the plan keeps is not raised')
  })
  it('review no longer asks for an edit, and sends next-gate points to the note', () => {
    const text = paragraph('review')
    expect(text).not.toMatch(/\bedit\b/)
    expect(text).toContain('goes into the owner’s note for the planner')
  })
})

describe('the Re-run note in the phase prompts', () => {
  it.each(['planner', 'builder', 'verifier'])(
    'tells the %s the note is the owner’s word and no criterion',
    (name) => {
      const text = AGENTS[name]!.prompt
      expect(text).toContain('<rerun_note>')
      expect(text).toContain('never overrides the spec')
      expect(text).toContain('withdrawn')
    },
  )
  it('tells the verifier to read it as context only', () => {
    expect(AGENTS.verifier!.prompt).toContain('context only')
    expect(AGENTS.verifier!.prompt).toContain('judges the spec’s criteria alone')
  })
})

describe('the first message', () => {
  const work = (decision: NonNullable<HelpWork['decision']>, mode: HelpWork['mode']): HelpWork => ({
    id: 'h',
    mode,
    decision,
    approval_id: null,
    question_index: null,
    phase_id: 'p',
    attempt: 1,
    run: {
      id: 'r',
      number: 1,
      worktree_path: null,
      task: { id: 't', key: 'PAY-1', title: 'T', budget_usd: null },
    },
  })
  it('names the decision, the mode and the checkout', () => {
    const text = helpPrompt(work('mark_done', 'check'), {
      worktree: '/w',
      runDir: '/r',
      ref: 'origin/main',
      source: 'base',
      fallback: false,
      madeWorktree: true,
      commit: 'c'.repeat(40),
      linked: [],
    })
    expect(text).toContain('Decision: mark_done. Mode: check.')
    expect(text).toContain('<checkout ref="origin/main" source="base"/>')
  })
  it('names the project and the ideas run for an idea’s help, and no task (AC19)', () => {
    const idea = work('proposal', 'advise')
    const text = helpPrompt({
      ...idea,
      run: {
        ...idea.run,
        task: null,
        project: { key: 'PAY', name: 'Payments' },
        ideas_run: { number: 4 },
      },
    })
    expect(text).toContain('<project key="PAY">Payments</project>')
    expect(text).toContain('<ideas_run number="4"/>')
    expect(text).toContain('Decision: proposal. Mode: advise.')
    expect(text).not.toContain('<task')
  })
  it('names a proposal’s decision and mode', () => {
    const text = helpPrompt(
      { ...work('proposal', 'advise') },
      {
        worktree: '/w',
        runDir: '/r',
        ref: 'origin/main',
        source: 'base',
        fallback: false,
        madeWorktree: true,
        commit: 'c'.repeat(40),
        linked: [],
      },
    )
    expect(text).toContain('Decision: proposal. Mode: advise.')
    expect(text).toContain('source="base"')
  })
  it('names the whole-batch mode and asks for every question', () => {
    const text = helpPrompt({ ...work('question', 'suggest_all') })
    expect(text).toContain('Mode: suggest_all.')
    expect(text).toContain('every question of the batch')
    expect(text).toContain('get_question')
  })
  it('keeps the question words', () => {
    expect(helpPrompt({ ...work('question', 'suggest') })).toContain(
      'Suggest an answer to the open question',
    )
  })
})

describe('the first message with linked checkouts and a diff', () => {
  const work: HelpWork = {
    id: 'h',
    mode: 'code_review',
    decision: 'pull_request',
    approval_id: null,
    question_index: null,
    phase_id: 'p',
    attempt: 1,
    run: {
      id: 'r',
      number: 1,
      worktree_path: null,
      task: { id: 't', key: 'PAY-1', title: 'T', budget_usd: null },
    },
  }
  const made = {
    worktree: '/w',
    runDir: '/r',
    ref: 'origin/feat',
    source: 'pull_request' as const,
    fallback: false,
    madeWorktree: true,
    commit: 'c'.repeat(40),
    linked: [] as import('../../src/linked.js').LinkedCheckout[],
  }
  const zlr = {
    key: 'ZLR',
    name: 'Zellige React',
    note: 'the <kit>',
    repo_path: '/owner/zlr',
    github_repo: 'owner/zlr',
    base_branch: 'main',
    path: '/wt/ZLR',
  }
  it('lists the linked checkouts and says they are read only (AC16)', () => {
    const text = helpPrompt(work, { ...made, linked: [zlr] })
    expect(text).toContain(
      '<project key="ZLR" name="Zellige React" github_repo="owner/zlr" base_branch="main" path="/wt/ZLR">the &lt;kit&gt;</project>',
    )
    expect(text).toContain('<linked_projects>')
    expect(text).toContain('The linked checkouts may be read and never changed.')
  })
  it('gives the linked checkouts the element a phase handoff gives them', () => {
    const second = { ...zlr, key: 'ABC', path: '/wt/ABC' }
    expect(helpPrompt(work, { ...made, linked: [zlr, second] })).toContain(
      linkedProjects([zlr, second]),
    )
  })
  it('writes neither with no links, nor for a question help (AC16)', () => {
    const none = helpPrompt(work, made)
    expect(none).not.toContain('<linked_projects>')
    expect(none).not.toContain('never changed')
    const question = helpPrompt({ ...work, decision: 'question', mode: 'suggest' })
    expect(question).not.toContain('<linked_projects>')
  })
  const withDiff = {
    path: '/r/pr.diff',
    bytes: 120,
    lines: 12,
    files: [{ path: 'a.ts', first_line: 1, lines: 7 }],
  }
  it('puts the test output element after the changed files (AC8)', () => {
    const text = helpPrompt(work, {
      ...made,
      diff: withDiff,
      testOutput: { path: '/r/pr-test-output.txt', bytes: 300, lines: 6 },
    })
    const element = '<test_output path="/r/pr-test-output.txt" bytes="300" lines="6"/>'
    expect(text).toContain(element)
    expect(text.indexOf(element)).toBeGreaterThan(text.indexOf('</changed_files>'))
  })
  it('has no test output element without a recorded test output (AC8)', () => {
    expect(helpPrompt(work, { ...made, diff: withDiff })).not.toContain('<test_output')
  })
  it('carries the diff and the changed files with their marks (AC9)', () => {
    const text = helpPrompt(work, {
      ...made,
      diff: {
        path: '/r/pr.diff',
        bytes: 120,
        lines: 12,
        files: [
          { path: 'a.ts', first_line: 1, lines: 7 },
          { path: 'package-lock.json', first_line: 8, lines: 5, skip: 'lockfile' },
        ],
      },
    })
    expect(text).toContain('<diff path="/r/pr.diff" bytes="120" lines="12"/>')
    expect(text).toContain('<file path="a.ts" first_line="1" lines="7"/>')
    expect(text).toContain(
      '<file path="package-lock.json" first_line="8" lines="5" skip="lockfile"/>',
    )
  })
})

describe('the save line of the first message', () => {
  // `review_plan` is a mode the board sends that the runner's contract type does not list.
  const rows: { decision: NonNullable<HelpWork['decision']>; mode: string }[] = [
    { decision: 'question', mode: 'suggest' },
    { decision: 'question', mode: 'explain' },
    { decision: 'question', mode: 'suggest_all' },
    { decision: 'question', mode: 'review_plan' },
    { decision: 'spec_review', mode: 'review' },
    { decision: 'spec_review', mode: 'restate' },
    { decision: 'stopped_run', mode: 'recommend' },
    { decision: 'mark_done', mode: 'check' },
    { decision: 'proposal', mode: 'advise' },
    { decision: 'pull_request', mode: 'code_review' },
  ]
  const work = (decision: NonNullable<HelpWork['decision']>, mode: string): HelpWork => ({
    id: 'h',
    mode: mode as HelpWork['mode'],
    decision,
    approval_id: null,
    question_index: null,
    phase_id: 'p',
    attempt: 1,
    run: {
      id: 'r',
      number: 1,
      worktree_path: null,
      task: { id: 't', key: 'PAY-1', title: 'T', budget_usd: null },
    },
  })
  it.each(rows)('ends the $decision $mode message with the save line', ({ decision, mode }) => {
    const last = helpPrompt(work(decision, mode)).split('\n').at(-1)
    expect(last).toContain('save_help_result')
    expect(last).toContain('end your turn')
  })
  it('ends a message with linked checkouts with the save line too', () => {
    const text = helpPrompt(work('mark_done', 'check'), {
      worktree: '/w',
      runDir: '/r',
      ref: 'origin/main',
      source: 'base',
      fallback: false,
      madeWorktree: true,
      commit: 'c'.repeat(40),
      linked: [
        {
          key: 'ZLC',
          name: 'Zellige',
          note: 'the kit',
          repo_path: '/owner/zlc',
          github_repo: 'owner/zlc',
          base_branch: 'main',
          path: '/wt/ZLC',
        },
      ],
    })
    expect(text.split('\n').at(-1)).toContain('save_help_result')
  })
})

describe('the shared save paragraph of the helper’s instructions', () => {
  it('stays out of the last mode’s paragraph', () => {
    expect(paragraph('code_review')).not.toContain('Only what save_help_result saves reaches')
  })
})

describe('the helper’s review of a prototype (AC16)', () => {
  const review = prompt.split('\n\n').find((p) => p.startsWith('review:'))!

  it.each([
    'a state the description or the spec’s text implies that `states` lacks',
    'a kit gap the page shows but `kit_gaps` does not name',
    'wording on the page that differs from the spec’s text',
    'a disagreement between the page and the text',
    'the prototype settles layout, hierarchy, wording and visual states',
    'previous_version_had_prototype',
    'under unsure that you read the page’s HTML and did not see it rendered',
  ])('says %s', (phrase) => {
    expect(review).toContain(phrase)
  })
})
