import { describe, expect, it } from 'vitest'
import {
  AFFECTED_TESTS_SEARCH,
  AGENTS,
  BASE_RESTORE_COMMAND,
  LIVE_CODE_CHECK,
  COULD_FAIL_CHECK,
  LONG_PROOF_FORM,
  PHASES,
  REDRAFT_SCOPE,
  TEST_KIND_CHECK,
  helpModel,
  type HelpMode,
} from '../../src/phases/agents.js'
import { GENERATED_SUFFIXES, LOCKFILES } from '../../src/pr-diff.js'

// The fake claude calls the board's MCP server directly, past Claude Code's tool lists, so the
// scenarios cannot see a tool a phase is not allowed. This can (slice 2 spec, §5).
describe('the prompts no longer rest a base run on a merge-base call the builder printed', () => {
  it.each([
    { agent: 'builder', text: 'no git merge-base call of this Build printed' },
    { agent: 'verifier', text: 'a git merge-base call of that Build printed' },
  ])('the $agent prompt lacks "$text"', ({ agent, text }) => {
    expect(AGENTS[agent]!.prompt).not.toContain(text)
  })
})

describe('the agents', () => {
  it.each(['plan', 'build', 'verify'] as const)('lets the %s phase ask the owner', (phase) => {
    expect(PHASES[phase].tools).toContain('mcp__board__request_approval')
    expect(AGENTS[PHASES[phase].agent]?.tools).toContain('mcp__board__request_approval')
  })

  it.each(['planner', 'builder', 'verifier', 'spec-writer'])(
    'tells the %s when to ask, and to stop after',
    (agent) => {
      const prompt = AGENTS[agent]!.prompt
      expect(prompt).toContain('request_approval')
      expect(prompt).toMatch(/end your turn/i)
    },
  )

  it('tells the planner the limit on a plan’s length', () => {
    expect(AGENTS.planner!.prompt).toContain('20,000')
  })

  it('tells the planner a previous plan is a starting point to revise, not to carry out', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('<previous_plan>')
    expect(prompt).toContain('starting point')
    expect(prompt).toContain('Never carry it out')
    expect(prompt).toContain('accepted="no"')
    expect(prompt).toContain('never approved by the owner')
  })

  it('tells the planner what the approval note is', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('<approval_note>')
    expect(prompt).toContain('given at the spec gate')
    expect(prompt).toContain('not a criterion')
    expect(prompt).toContain('never overrides the spec')
    expect(prompt).toContain('the answer wins')
  })

  it('tells the planner to keep the owner’s plan gate answers', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('<plan_answer>')
    expect(prompt).toContain('keeps every correction')
    expect(prompt).toContain('names that correction and says why')
    expect(prompt).toContain('the newer one wins')
    expect(prompt).toContain('<plan_answers_left_out>')
  })

  it('tells the planner what a revision and a build answer are', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('names the <previous_plan> of that run and revision')
    expect(prompt).toContain('applies to that plan and not to the newest')
    expect(prompt).toContain('<build_answer> is what the owner decided in an earlier run’s Build')
    expect(prompt).toContain('no withdrawal quotes it')
    expect(prompt).toContain('<build_answers_left_out>')
  })

  it('tells the builder to follow the commit rules and never bypass hooks', () => {
    const prompt = AGENTS.builder!.prompt
    expect(prompt).toContain('CLAUDE.md')
    expect(prompt).toContain('splitting the work into commits')
    expect(prompt).toContain('Never bypass git hooks')
    expect(prompt).toContain('rewrite the message and commit again')
  })

  it('tells the builder how to make a send-back’s changes (AC11)', () => {
    const prompt = AGENTS.builder!.prompt
    expect(prompt).toContain('<changes_note>')
    expect(prompt).toContain('git commit --fixup')
    expect(prompt).toContain('GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash')
    expect(prompt).toContain(
      'change that belongs to no commit of the branch gets a commit of its own',
    )
    expect(prompt).toContain('never a criterion')
  })

  it('tells the verifier to list each point of the changes note, with no verdict (AC11)', () => {
    const prompt = AGENTS.verifier!.prompt
    expect(prompt).toContain('<changes_note>')
    expect(prompt).toContain('lists each point of the note')
    expect(prompt).toContain('whether the branch made it')
    expect(prompt).toContain('The list sets no verdict')
  })

  const NOTE_PHRASES: [string, string, string][] = [
    ['builder', '<plan_note>', 'names the element'],
    ['builder', 'condition on the approved plan', 'says what it is'],
    ['builder', 'never overrides the spec', 'keeps the spec above it'],
    ['builder', 'out_of_plan', 'sends a file the plan lacks to the owner'],
    ['builder', 'Decision:', 'follows a decision line'],
    ['builder', 'Open choice, ask me:', 'asks about an open choice'],
    ['verifier', '<plan_note>', 'names the element'],
    ['verifier', 'each point of the note', 'lists the points'],
    ['verifier', 'context only', 'treats another run’s note as context'],
    ['helper', 'Approve plan with a short note', 'suggests a note'],
    ['helper', 'goes into the note for the builder', 'writes a next-gate finding for the builder'],
  ]
  const APPROVAL_PHRASES: [string, string, string][] = [
    ['builder', '<approval_note>', 'names the element'],
    ['builder', 'the owner’s points given at the spec gate', 'says what it is'],
    ['builder', 'keeps each point the plan keeps', 'keeps the plan’s points'],
    ['builder', 'each point the plan never mentions', 'keeps an unmentioned point'],
    ['builder', 'the plan wins', 'lets the plan win over a ruled-out point'],
    ['builder', 'out_of_plan', 'sends a file the plan lacks to the owner'],
    ['verifier', '<approval_note>', 'names the element'],
    ['verifier', '`notes`', 'names the field'],
    ['verifier', 'one entry per point', 'lists every point'],
    ['verifier', 'dropped', 'names the dropped status'],
    ['verifier', 'ruled_out', 'names the ruled-out status'],
    ['verifier', 'sends the run back to Build', 'a dropped entry sends the run back'],
    ['verifier', 'same text as <plan_note>', 'counts a plan answer as the plan note'],
  ]
  it.each(APPROVAL_PHRASES)('AC3: the %s prompt contains “%s” (%s)', (agent, phrase) => {
    expect(AGENTS[agent]!.prompt.toLowerCase()).toContain(phrase.toLowerCase())
  })
  it('AC3: the plan note’s verifier text sets a verdict', () => {
    const prompt = AGENTS.verifier!.prompt
    const plan = prompt.slice(prompt.indexOf('A Verify handoff may carry <approval_note>'))
    const own = plan.slice(0, plan.indexOf('\n\n'))
    expect(own).not.toContain('The list sets no verdict')
    expect(own).not.toContain('save_report is unchanged')
  })
  it('AC3: the changes note’s verifier text keeps its no-verdict list, in the summary', () => {
    const prompt = AGENTS.verifier!.prompt
    const from = prompt.indexOf('A Verify handoff that carries <changes_note>')
    const own = prompt.slice(from, prompt.indexOf('\n\n', from))
    expect(own).toContain('The list sets no verdict')
    expect(own).not.toContain('save_report is unchanged')
    expect(own).toContain('go in the summary, not in `notes`')
  })

  it.each(NOTE_PHRASES)('the %s prompt contains “%s” (%s)', (agent, phrase) => {
    expect(AGENTS[agent]!.prompt.toLowerCase()).toContain(phrase.toLowerCase())
  })
  it('no longer tells the helper “never both”', () => {
    expect(AGENTS.helper!.prompt.toLowerCase()).not.toContain('never both')
  })

  it('tells the helper that fix_by_hand sends the blockers to a builder on the same branch (AC15)', () => {
    expect(AGENTS.helper!.prompt).toContain(
      'fix_by_hand sends the blockers to a builder on the same branch and pull request, keeping the plan',
    )
  })

  it('tells the builder a migration needs an approval', () => {
    expect(AGENTS.builder!.prompt).toContain('kind migration')
  })

  it('tells the builder to ask for a file the plan does not list, not to report it', () => {
    expect(AGENTS.builder!.prompt).toContain('kind out_of_plan')
    expect(AGENTS.builder!.prompt).not.toContain('say in your report which file')
  })
})

// Slice 3 spec §5: the spec-writer reads and asks; it writes nothing but the spec.
describe('the prompts of AIDP-55', () => {
  it('AC9: the spec-writer reads <failed_run> as context, never a requirement', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('<failed_run run="n">')
    expect(prompt).toContain('why the last delivery run failed')
    expect(prompt).toContain('never a requirement')
  })
  it('AC9: the planner weighs an earlier version’s plan or answer against the current spec', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('spec_version')
    expect(prompt).toContain('The current spec wins')
    expect(prompt).toContain('a withdrawal can quote only an answer on the current version')
    expect(prompt).not.toContain('saved on this spec version')
  })
  it('AC18: the helper says when to recommend redraft', () => {
    const prompt = AGENTS.helper!.prompt
    expect(prompt).toContain('recommend redraft when the spec itself is wrong')
    expect(prompt).toContain('names what the spec must change')
  })
})

describe('the spec-writer', () => {
  const TOOLS = [
    'Read',
    'Grep',
    'Glob',
    'mcp__board__get_task',
    'mcp__board__get_spec',
    'mcp__board__get_prototype',
    'mcp__board__get_mockup',
    'mcp__board__list_projects',
    'mcp__board__list_tasks',
    'mcp__board__read_task',
    'mcp__board__propose_task',
    'mcp__board__list_proposals',
    'mcp__board__save_spec',
    'mcp__board__save_prototype',
    'mcp__board__log_step',
    'mcp__board__request_approval',
    'mcp__board__lookup_package',
    'mcp__board__lookup_runtime',
  ]

  it('drafts on Sonnet at high effort, with read tools and the board alone', () => {
    expect(PHASES.spec).toEqual({
      agent: 'spec-writer',
      model: 'sonnet',
      effort: 'high',
      permissionMode: 'default',
      tools: TOOLS,
    })
    expect(AGENTS['spec-writer']).toMatchObject({ model: 'sonnet', tools: TOOLS })
  })

  it('asks every open question in one batch, saves, and leaves Open questions empty', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('kind questions')
    expect(prompt).toContain('save_spec')
    expect(prompt).toMatch(/leave .*Open questions.* empty/i)
  })

  // Task 4's recording: told only the sections' names, Opus bolded its ids, which the parser
  // does not read. The template, word for word, shows the form the lint reads.
  it('carries the Spec tab’s template word for word', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('## Requirements\n1. R1 – testable statement')
    expect(prompt).toContain('## Acceptance criteria\n- AC1 (R1): Given … When … Then …')
    expect(prompt).toContain('## Open questions')
  })

  it('tells the spec-writer to cite the code it describes and to re-read each citation', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('path:line')
    expect(prompt).toContain('re-read')
    expect(prompt).toContain('KEY:path:line')
    expect(prompt).toMatch(/save_spec.* lists cited places missing from the checkout/)
  })

  it('tells the spec-writer to write only items under Requirements and Acceptance criteria', () => {
    const prompt = AGENTS['spec-writer']?.prompt ?? ''
    expect(prompt).toContain(
      'write only items, with no lead-in sentence, and indent a line that continues an item',
    )
  })

  it('tells the spec-writer to prefer checkable criteria and to mark the rest owner', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('(R3, owner)')
    expect(prompt).toContain('Prefer a criterion a run can check')
  })

  it('no longer has the builder report a base run in its closing paragraph', () => {
    expect(AGENTS['spec-writer']!.prompt).not.toContain('reports it in its closing paragraph')
  })
})

const SPEC_WRITER_RULES: { rule: string; clause: string }[] = [
  {
    rule: 'a criterion’s evidence is something a run holds while Verify runs',
    clause:
      'A criterion’s evidence is something a run holds while Verify runs: the branch’s files and diff, the test command’s output, a command run on the branch’s tree, the build’s closing paragraph, or the board.',
  },
  {
    rule: 'a base-run criterion says the builder makes and saves the run',
    clause:
      'A criterion that needs a run on the base’s code or the base commit says that the builder makes the run and saves it with save_build_report, with the criterion id, the command, the base commit, the counts and the quoted result lines.',
  },
  {
    rule: 'no criterion whose Then holds only by chance',
    clause:
      'Never write a criterion whose Then holds only by chance, such as a flaky failure showing in some number of runs. An attempt to reproduce one is a requirement the builder reports on, with no criterion, and the criterion goes on a deterministic proof.',
  },
  {
    rule: 'no criterion on the session’s review',
    clause:
      'Never write a criterion on the session’s review, which no run writes. Ask for the build’s closing paragraph instead.',
  },
]

describe('the spec-writer’s rules for evidence', () => {
  it.each(SPEC_WRITER_RULES)('says $rule', ({ clause }) => {
    expect(AGENTS['spec-writer']!.prompt).toContain(clause)
  })
})

const VERIFIER_TEST_RULES: { rule: string; clause: string }[] = [
  {
    rule: 'a passing command is evidence for a test in a suite it runs',
    clause: 'A passing test command is evidence for a test inside a suite that command runs',
  },
  {
    rule: 'the branch’s files show the test exists',
    clause: 'once the branch’s files show that the test exists',
  },
  {
    rule: 'the suites are read from the step lines',
    clause: 'Tell which suites ran from the step lines in the test output',
  },
  {
    rule: 'the suites of check:all',
    clause:
      '`./run check:all` runs the server, runner and web suites, and the browser journeys in `tests/ui/`',
  },
  {
    rule: 'a suite with no step line counts as not run',
    clause:
      'neither <test_output> nor `test-output.txt` counts as not run, so run the named test yourself',
  },
  {
    rule: 'an unchanged step line with the tests_since commit counts as run and passed',
    clause:
      'A step whose `→` line is absent counts as run and passed when the test output holds the line `<step name>: unchanged since <sha>, passed there` and `<sha>` equals the commit of `<tests_since>`',
  },
  {
    rule: 'an unchanged step line with another commit or no tests_since counts as not run',
    clause:
      'Such a line with any other commit, or with no `<tests_since>` element, counts as not run',
  },
  {
    rule: 'tests of an unchanged suite are not named as flaky',
    clause:
      'Tests whose suite is unchanged are not named as flaky, since that round did not run them',
  },
  { rule: 'why a step line may be cut', clause: 'the runner keeps only the last 1 MiB' },
  {
    rule: 'a test is run only when its suite did not run or it failed or flaked',
    clause:
      'Run a test yourself only when the test command did not run that test’s suite, or when the test output shows that test failing or flaky',
  },
  {
    rule: 'only that test, with an example',
    clause: '`npx playwright test tests/ui/<file>.spec.ts`, never a whole suite',
  },
  {
    rule: 'the command and output lines are cited',
    clause: 'cites the exact command and the output lines',
  },
  {
    rule: 'a green command is no evidence for another suite',
    clause: '“check exit 0”, is never evidence for a test that command does not run',
  },
  {
    rule: 'a test that cannot run fails',
    clause: 'the verdict is fail, and its evidence starts with `not run:`',
  },
  {
    rule: 'the summary names flaky tests',
    clause: 'Your summary names every test the test output marks flaky',
  },
  {
    rule: 'the quoted line must show a failure once everything the test imports has loaded',
    clause:
      'The quoted line must show the test failing once every file and name it imports has loaded: one of the test’s own assertions failing, such as an expect or assert message, Playwright’s expect timing out, or an error thrown by the code under test or by the test’s use of its result, such as `Cannot read properties of undefined`. A line that shows a file, module or export missing or failing to load, such as `Cannot find module`, `does not provide an export named` or `is not a function` for a name the base lacks or the code has not added yet, is no proof, whichever way the run was made. When such a line is all the entries give for a test, the `never seen failing:` evidence says the line shows only a load failure.',
  },
  {
    rule: 'a proof that kept the tested file whole is no proof',
    clause:
      'An entry whose stubs list kept whole a file or a name the test tests, rather than stubbing it, is no proof, since with it whole the failure cannot come from the missing code.',
  },
  {
    rule: 'a partial stub whose removed names the tested code is proof',
    clause:
      'An entry whose stubs list a file `partial` counts as proof for a test of that file when `removed` names the code the test tests and the entry’s failing line meets the rules for a failing line above: an assertion failing, or an error thrown by the code under test, not a load failure.',
  },
  {
    rule: 'a partial stub whose removed does not name the tested code is no proof',
    clause:
      'A `partial` stub whose `removed` does not name the code the test tests, or names only a precondition, is no proof, and the `never seen failing:` evidence says what `removed` lacks.',
  },
  {
    rule: 'any Build’s entry may prove a test, for the test as that attempt left it, and the attempt is named',
    clause:
      'A test has proof when any Build’s entry gives proof that meets these rules. A proof counts only for the test as that build attempt left it: when a later Build’s entry for the test sets changed_assertions to yes, only proof from that attempt or a later one counts. Read every Build’s entries before you rule that none does, and in the evidence for a criterion name, for each test it rests on, the build attempt whose entry you used, as in `Build 3`.',
  },
  {
    rule: 'a test is evidence for a criterion only when it would fail if the Then did not hold',
    clause:
      'A test is evidence for a criterion only when it would fail if the criterion’s Then did not hold in the case the test sets up',
  },
  {
    rule: 'a test cannot fail when a change that breaks the Then leaves it passing',
    clause:
      'A test cannot fail when a change to the code that breaks the Then, in the case the test sets up, would leave it passing',
  },
  {
    rule: 'a test that can fail but not when the Then breaks cannot fail either',
    clause: 'a test that can never fail at all, and one that can fail but not when the Then breaks',
  },
  {
    rule: 'a test covering fewer cases than the Then is not weak for that alone',
    clause: 'A test that covers fewer cases than the Then is not weak for that reason alone',
  },
  { rule: 'example: a value compared with itself', clause: 'a value compared with itself' },
  { rule: 'example: no assertion', clause: 'a test with no assertion' },
  {
    rule: 'example: the code under test mocked away',
    clause: 'a test where the code under test is mocked away',
  },
  {
    rule: 'example: an assertion weaker than the Then',
    clause:
      'an assertion weaker than the Then, such as checking that a file exists when the Then says it holds HEAD',
  },
  {
    rule: 'each cited test gets a line on what its assertion checks and why it would fail',
    clause:
      'say in one line what the test’s assertion checks and why that assertion would fail if the criterion’s Then did not hold in the case the test sets up',
  },
  {
    rule: 'a test that cannot fail fails a criterion that asks for one',
    clause:
      'When a criterion asks for a test and that test cannot fail, the verdict is fail, and its evidence starts with `test proves nothing:`, names the test, and says what change to the code it would not catch.',
  },
  {
    rule: 'the fail extends to every test written for a criterion',
    clause:
      'This fail extends to every test written for a criterion: once you find such a test and it cannot fail, the criterion fails',
  },
  {
    rule: 'the fail holds whether or not the criterion asks for a test or the test is cited',
    clause:
      'whether or not the criterion asks for a test, whether or not you cite that test, and whatever other evidence you read, save the one exception below',
  },
  {
    rule: 'the extended fail takes the test proves nothing form',
    clause: 'Its evidence takes the `test proves nothing:` form.',
  },
  {
    rule: 'a test written for a criterion is named by the plan’s check',
    clause: 'the test the plan’s check for that criterion names',
  },
  {
    rule: 'a test written for a criterion is one the diff adds or changes, named by its id',
    clause: 'a test the branch’s diff adds or changes whose name carries the criterion’s id',
  },
  {
    rule: 'a test the diff leaves untouched is never written for a criterion by name alone',
    clause: 'a test the diff leaves untouched is never written for a criterion by its name alone',
  },
  {
    rule: 'a criterion asks for a test when its text names a test, suite or run',
    clause:
      'A criterion asks for a test when its own text names a test, a test suite or a test run to settle it',
  },
  {
    rule: 'a criterion about the diff’s own content may pass on a line of the diff',
    clause:
      'a criterion that does not ask for a test may still pass on a line of the diff if it is about the diff’s own content',
  },
  {
    rule: 'the exception never cites the weak test as evidence',
    clause: 'and never with that test as its evidence',
  },
  {
    rule: 'the exception gives an example of a criterion about the diff’s own content',
    clause: 'such as a file holding a given text or a line staying unchanged',
  },
  {
    rule: 'the verifier looks for the proof in the saved build reports',
    clause:
      'For each test written for a criterion that the branch’s diff adds or changes, look for its proof in <build_reports>, the entries each Build saved with save_build_report. The proof is an entry with the test’s name, the command, which way the run was made, and the quoted failing line. The board saved it only once it found that command among the Build’s own Bash calls and that line in their output. A build summary is never proof, whatever it says, and neither is a test no entry names.',
  },
  {
    rule: 'the verifier lists each test in the proofs of save_report',
    clause:
      'List every such test in the `proofs` of save_report, with the build attempt of the entry you used, and with proof none when no entry, and no accepted reason, proves it. A test you find without proof is never passed over: its criterion fails with `never seen failing:`, and the board refuses a pass on a criterion that has a test marked none, and a proof that no saved entry backs.',
  },
  {
    rule: 'a test with no proof fails the criterion with never seen failing',
    clause:
      'the criterion fails, and its evidence starts with `never seen failing:`, names the test and says what the saved entries lack',
  },
  {
    rule: 'an untouched test needs no proof',
    clause:
      'A test written for a criterion that the diff leaves untouched needs no proof, and never fails a criterion under this rule',
  },
  {
    rule: 'a guard reason holds only when the base’s code shows the behaviour',
    clause:
      'Accept guards_base only when the base’s code already shows the behaviour, which you judge from the branch’s files the diff leaves unchanged and the lines the diff removes',
  },
  {
    rule: 'a refactor reason holds only when the assertions are unchanged',
    clause: 'Accept refactor only when the diff leaves the test’s assertions the same as before',
  },
  {
    rule: 'a cannot_run entry is no proof',
    clause: 'An entry with reason cannot_run is no proof.',
  },
  {
    rule: 'a reason that does not hold is no proof',
    clause:
      'A reason given only in a build summary is no proof, and neither is a reason that does not hold.',
  },
  {
    rule: 'the never seen failing fail covers only tests written for a criterion',
    clause:
      'The `never seen failing:` fail covers only tests written for a criterion that the branch’s diff adds or changes',
  },
  {
    rule: 'a test written for no criterion is named in the summary and never fails one',
    clause:
      'A test the diff adds or changes that is written for no criterion, and has neither proof nor an accepted reason, is named in your summary and never fails a criterion',
  },
  {
    rule: 'a base-run criterion’s evidence is its saved entry in the build reports',
    clause:
      'Evidence for a criterion that asks for a run on the base’s code or on the base commit is its base-run entry in <build_reports>, saved with save_build_report: the criterion’s id, the command, the base commit’s hash, the counts and the quoted output lines. The board saved it only once the criterion was one of the spec’s, the counts added up and a quoted tally line, found as a whole line of the command’s output, gave the entry’s counts, it found that command among the Build’s own Bash calls with each quoted line in their output, and the hash began a commit the runner recorded as that Build started or resumed: the merge-base of the branch with the base, or the base branch’s commit. <build_reports> holds only this run’s base-run entries. A build summary is never such evidence, whatever it says, except for a build report marked legacy="yes", as below.',
  },
  {
    rule: 'the verifier judges a base run from its quoted lines, the last group’s, and never makes it',
    clause:
      'Judge such a criterion’s Then from the entry’s quoted lines, which the board found in the command’s output, and check that they show the entry’s counts as the runs made, passed and failed: the board saved the entry only once a quoted tally line, found as a whole line of the command’s output, gave the entry’s counts. Check that the entry’s command computes that tally from the runs it makes: a command that prints the tally’s numbers as fixed text is no evidence, and neither is one whose computation you cannot read in its own text or in a file it runs that you can read, and the criterion then fails with `no base-run report:`. An entry none of whose quoted lines is a tally line, exactly `runs <n> passed <n> failed <n>`, was saved before the board checked tallies: judge it by reading its quoted lines for the three counts, as the runs made, passed and failed. Never make the run yourself. An entry whose quoted lines show counts that make the Then hold passes the criterion. When more than one Build attempt saved an entry for the criterion, judge the one in the last <build_report> listed, which is the latest attempt’s, and name that attempt in the evidence, as in `Build 3`.',
  },
  {
    rule: 'a legacy build report lets its Build’s summary stand in for a missing base-run entry',
    clause:
      'A <build_report> marked legacy="yes" was saved before base runs were saved with save_build_report. For a criterion that no Build of this run saved a base-run entry for, a base-run report in the closing paragraph of that attempt’s Build summary in <context> is evidence, here and in case (b) below: the criterion’s id, the command, the base commit’s hash, the counts and the quoted output lines, judged as an entry would be. A report that leaves any of these out is no evidence.',
  },
  {
    rule: 'a missing or short base-run entry fails with no base-run report',
    clause:
      'When no Build saved an entry for the criterion, or its entry does not show the runs the criterion asks for, the criterion fails, and its evidence starts with `no base-run report:` and says what the saved entries lack.',
  },
  {
    rule: 'a criterion on the closing paragraph or the session’s review is judged from the build summaries',
    clause:
      'Evidence for a criterion that asks for something in the build’s closing paragraph or in “the session’s review” is the build summaries in <context>.',
  },
  {
    rule: 'an unmarked criterion gets owner with not checkable in a run in two cases',
    clause:
      'A criterion not marked owner gets owner, with evidence that starts with `not checkable in a run:` and then the reason, in exactly two cases.',
  },
  {
    rule: 'case (a) needs something no route holds, and visibly wrong work still fails',
    clause:
      '(a) it needs something that none of these routes holds: the branch’s files and diff, the test output, a command run on the branch’s tree, the build summaries and build reports, or the board through list_tasks and list_proposals; a criterion whose work you can see is wrong still gets fail.',
  },
  {
    rule: 'case (b) needs a report showing at least the runs asked for, with counts',
    clause:
      '(b) its Then depends on an outcome no run can force, such as a flake showing, and the criterion’s base-run entry in <build_reports> shows that the runs the criterion asks for were made, with runs at least the number it asks for.',
  },
  {
    rule: 'a case (b) criterion with a missing report or fewer runs fails',
    clause:
      'A case (b) criterion with no such entry, or whose entry shows fewer runs than asked for, fails with evidence that starts with `no base-run report:`.',
  },
]

const BUILDER_TEST_RULES: { rule: string; clause: string }[] = [
  {
    rule: 'each test without an entry is proved through save_build_report, and only saved entries count',
    clause:
      'For each test the branch adds or changes that no entry in <build_reports> already proves, save its proof with save_build_report: the test’s name, as its file and its title, the command you ran, which way the run was made, before_code or against_base, and the line of output where the test failed. The command must be exactly the Bash command you ran in this Build, and the line must be copied from that command’s output: save_build_report refuses an entry otherwise and says why. Save each proof as soon as you see the test fail; a later save for the same test replaces the earlier one. On a later attempt this covers every such test of the branch, not only the tests that attempt adds or changes. Before you end any attempt, run against the base’s code, as above, each test the branch adds or changes that you have not seen failing and that no entry proves. When that run cannot be made, save the test with reason cannot_run and say why. Only saved entries count as proof: a proof written only in your closing paragraph does not.',
  },
  {
    rule: 'stubs are listed in the entry, and a changed test is proved again',
    clause:
      'When a run kept a file or name whole, stubbed it or kept it in part, list each in the entry’s stubs, with its file, its name when it is one name, and whether it was kept whole, stubbed or partial. A file kept at HEAD with only the code the test tests taken out is saved as `partial`, with `removed` naming that code, 1 to 500 characters; `whole` is for a file or name the test does not test, and `stubbed` for a stub. A test this attempt changes is proved again in this attempt, even when an earlier entry proved it, and its entry sets changed_assertions to true when the change touched the test’s assertions.',
  },
  {
    rule: 'a test that cannot fail on the base is saved with a reason',
    clause:
      'A test that cannot fail on the base is saved with a reason instead of a failing run: guards_base, for guards behaviour the base already has, or refactor, for changed only by a refactor, with why it holds.',
  },
  {
    rule: 'the board keeps the end of a successful command and only the start of a failing one',
    clause:
      'The board keeps the last 64 KiB of a command that succeeds, but only about the first 10 KB of one that fails, so a failing line near the end of a long output is lost.',
  },
  {
    rule: 'a proof is run narrowly',
    clause: 'Run a proof narrowly: one test file, or one test by name.',
  },
  {
    rule: 'a long failing proof runs in the long-proof form with one test command',
    clause:
      'When a failing proof’s output may be longer than 8,000 characters, run it in this form, with one test command in place of <command>, and nothing joined to it by `;`, and save the whole line as the proof’s command:',
  },
  {
    rule: 'a saved command is exactly the Bash call’s text, with a cd only when the call began with it',
    clause:
      'A saved command is exactly the Bash call’s text: a `cd … &&` belongs in it only when the call itself began with it, because Claude Code keeps the shell’s directory from one call to the next.',
  },
  {
    rule: 'a proof’s command is not piped through tail or head',
    clause:
      'Never pipe a proof’s command through `tail` or `head` instead, since that hides its exit code.',
  },
  {
    rule: 'the builder ends by saving every proof not yet saved',
    clause:
      'Finish by saving with save_build_report every proof and every run on the base not yet saved, then reply with one paragraph.',
  },
  {
    rule: 'each test is written and run before the code, and seen failing',
    clause:
      'For each test the build adds or changes, write the test and run it before you write the code it tests, and see it fail',
  },
  {
    rule: 'the against-the-base run happens once the code is committed',
    clause: 'Run it only once the code is committed',
  },
  {
    rule: 'the base is the merge-base with the base element’s branch',
    clause:
      'the base is the commit `git merge-base HEAD origin/<branch>`, where <branch> is the branch of the <base> element',
  },
  {
    rule: 'the base’s version of the plan’s code files is put back, the new tests kept',
    clause:
      'Put back the base’s version of the plan’s code files the test exercises, keeping the new tests',
  },
  {
    rule: 'a code file the base does not have is removed',
    clause:
      'A code file the base does not have is removed, unless the test imports it: then keep it whole or stub it, as below.',
  },
  {
    rule: 'seeing a test fail means it failed once everything it imports has loaded',
    clause:
      'Seeing a test fail means seeing it fail once every file and name it imports has loaded: one of its own assertions failing, or an error thrown by the code under test or by the test’s use of its result. A failure because a file, module or export is missing or cannot load, such as `Cannot find module`, or `is not a function` for a name the file does not export, is not seeing it fail, whichever way the run is made.',
  },
  {
    rule: 'a file or name the test imports is stubbed, or kept whole when the test does not test it',
    clause:
      'When a test imports a file that does not exist yet, before the code, or that the base does not have, against the base, give that file a stub so the test loads: a stub exports the same names as the file but does not do the work, for example a function that returns undefined. When a test imports a name that its file does not export, as the file stands before the code or as the base’s copy you put back, add a stub of that name to the file in the same way. Keep such a file or name whole instead only when the test does not test it, such as a new fixture or helper the test imports: keeping the code under test whole lets the test pass, which proves nothing. A stub is never committed: before the code, the code replaces it before you commit; against the base, you restore it with the other files.',
  },
  {
    rule: 'every file is restored before any further edit or commit',
    clause: `restore every file you put back, removed or edited in place with \`${BASE_RESTORE_COMMAND}\`, at once, before any further edit or commit`,
  },
  {
    rule: 'a file may be kept at HEAD with only the tested code taken out, and is saved as partial',
    clause:
      'A file may also be kept at HEAD with only the code the test tests taken out, edited in place: it is neither put back nor removed, and is saved as `partial` with `removed` naming that code, so that no edited copy is committed.',
  },
  {
    rule: 'the guard reason',
    clause: 'guards behaviour the base already has',
  },
  {
    rule: 'the refactor reason',
    clause: 'changed only by a refactor',
  },
  {
    rule: 'the builder makes a run on the base for a criterion that asks for one, once the code is committed',
    clause:
      'When a criterion asks for a run on the base’s code or on the base commit, make that run once the code is committed, by the against-the-base procedure above.',
  },
  {
    rule: 'the base-run puts back the criterion’s files, or every changed file for the base commit',
    clause:
      'Put back the base’s version of the files the criterion puts at the base or, for a run on the base commit, of every file the branch changes, and remove a file the base does not have.',
  },
  {
    rule: 'the base-run command runs as many times as the criterion asks',
    clause: 'Run the command the criterion names as many times as the criterion asks.',
  },
  {
    rule: 'the base-run files are restored before any further edit or commit',
    clause: `restore every file with \`${BASE_RESTORE_COMMAND}\` at once, before any further edit or commit, as above.`,
  },
  {
    rule: 'each base run is saved in base_runs with id, command, hash, counts and lines',
    clause:
      'Then save each such run with save_build_report, in base_runs: the criterion’s id, the command exactly as you ran it in Bash, the base commit’s hash, the counts (runs made, passed and failed, where passed and failed add up to runs) and the lines of that command’s output that show the result, among them the tally line described below.',
  },
  {
    rule: 'the base commit is the <base> element’s, or origin/<branch>’s after a rebase',
    clause:
      'Save as the base commit’s hash the commit of the <base> element, or its first 7 or more characters; when you rebased the branch onto origin/<branch> in this Build, save the commit `git rev-parse origin/<branch>` prints instead. save_build_report refuses any other hash, and its refusal names the commits the runner recorded for this Build.',
  },
  {
    rule: 'many runs are one command that ends with a quotable tally',
    clause:
      'Make every base run, a single run included, through one command whose counting and tally printing are in the Bash call’s own text or in a file the verifier can read, never in a file only you can see. It keeps each run’s own output short and ends by printing the tally as a line of its own, exactly `runs <n> passed <n> failed <n>`, computed from the runs it made, so that the command succeeds and its tally ends its output. Quote that tally line, and the runner’s own lines beside it when the criterion’s Then needs them: the board saves the entry only once a quoted tally line is a whole line of the command’s output and gives your counts, and it keeps only the end of a command’s output, and of a command that fails only its start.',
  },
  {
    rule: 'a later attempt saves every base run no entry holds, and prose does not count',
    clause:
      'On a later attempt, save every such run that no entry in <build_reports> already holds. Only saved entries count: a run on the base reported only in your closing paragraph does not.',
  },
  {
    rule: 'the closing paragraph gives what a criterion asks of it or of the session’s review',
    clause:
      'When a criterion asks for something in your closing paragraph or in “the session’s review”, your closing paragraph gives it.',
  },
]

describe('the builder’s rules for seeing a test fail', () => {
  it.each(BUILDER_TEST_RULES)('says $rule', ({ clause }) => {
    expect(AGENTS.builder!.prompt).toContain(clause)
  })

  it('splices the exported restore command into both paragraphs, never git checkout HEAD', () => {
    expect(BASE_RESTORE_COMMAND).toBe('git restore --source=HEAD --staged --worktree -- <file>')
    const prompt = AGENTS.builder!.prompt
    expect(prompt.split(BASE_RESTORE_COMMAND).length - 1).toBeGreaterThanOrEqual(2)
    expect(prompt).not.toContain('git checkout HEAD -- <file>')
  })

  it('says the restore covers a file the branch deleted, put back with git checkout <base>', () => {
    const prompt = AGENTS.builder!.prompt
    expect(prompt).toContain(
      'Put the base’s version of a file back with `git checkout <base> -- <path>`',
    )
    expect(prompt).toContain(
      'a file the branch deleted included, so that no file HEAD lacks stays in the worktree or index',
    )
    expect(prompt).toContain('`git status --short` prints nothing for those paths')
    expect(prompt).toContain('at once, before any further edit or commit')
  })

  it('uses the exported long-proof form', () => {
    expect(AGENTS.builder!.prompt).toContain(LONG_PROOF_FORM)
  })

  it('no longer asks for the base-run report in the closing paragraph', () => {
    for (const phrase of [
      'report each such run in your closing paragraph',
      'no summary in <context> already reports',
      'refuses a hash no Bash call printed or named',
    ])
      expect(AGENTS.builder!.prompt).not.toContain(phrase)
    for (const { clause } of BUILDER_TEST_RULES) {
      expect(clause).not.toContain('report each such run in your closing paragraph')
      expect(clause).not.toContain('no summary in <context> already reports')
    }
  })

  it('names no build_report tag and offers the tool', () => {
    expect(AGENTS.builder!.prompt).not.toMatch(/<build_report[ />]/)
    expect(PHASES.build.tools).toContain('mcp__board__save_build_report')
  })

  it('no longer lets a builder admit a missing run without trying', () => {
    expect(AGENTS.builder!.prompt).not.toContain(
      'A test you never saw failing, say so in plain words',
    )
  })
})

describe('the base-run tally in the prompts', () => {
  it('has the builder print the tally as a line of its own, a single run included', () => {
    const prompt = AGENTS.builder!.prompt
    expect(prompt).toContain('a single run included')
    expect(prompt).toContain('exactly `runs <n> passed <n> failed <n>`')
    expect(prompt).toContain('as a line of its own')
    expect(prompt).toContain('its tally ends its output')
    expect(prompt).toContain('in the Bash call’s own text or in a file the verifier can read')
    expect(prompt).not.toContain('which together must show each of the three counts as a number')
  })

  it('has the verifier check the command computes the tally', () => {
    const prompt = AGENTS.verifier!.prompt
    expect(prompt).not.toContain(
      'the board checked only that each count appears in them as a number',
    )
    expect(prompt).not.toContain('each appeared as a number in the quoted lines')
    expect(prompt).toContain(
      'a command that prints the tally’s numbers as fixed text is no evidence',
    )
    expect(prompt).toContain('judge it by reading its quoted lines for the three counts')
    expect(prompt).toContain('`no base-run report:`')
  })
})

describe('the verifier’s rules for tests', () => {
  it('no longer reads proof from the build summaries', () => {
    for (const phrase of [
      'look for its proof in the build summaries',
      'says what the summaries lack',
    ])
      expect(AGENTS.verifier!.prompt).not.toContain(phrase)
  })

  it('no longer reads a base run from a summary, or trusts any hash a call named', () => {
    for (const phrase of [
      'base-run report in the build summaries',
      'When no summary has the report',
      'it found the hash in a Bash call’s command or output',
      'judge the latest attempt’s,',
    ])
      expect(AGENTS.verifier!.prompt).not.toContain(phrase)
  })

  it('no longer says every other criterion never gets owner without exception', () => {
    expect(AGENTS.verifier!.prompt).not.toContain(
      'Every other criterion gets pass or fail, never owner.',
    )
  })

  it.each(VERIFIER_TEST_RULES)('says $rule', ({ clause }) => {
    expect(AGENTS.verifier!.prompt).toContain(clause)
  })

  it('puts the proofs sentence right after the one that ends with no entry names', () => {
    const anchor = 'and neither is a test no entry names.'
    const text =
      'List every such test in the `proofs` of save_report, with the build attempt of the entry you used, and with proof none when no entry, and no accepted reason, proves it. A test you find without proof is never passed over: its criterion fails with `never seen failing:`, and the board refuses a pass on a criterion that has a test marked none, and a proof that no saved entry backs.'
    expect(AGENTS.verifier!.prompt).toContain(`${anchor}\n\n${text}`)
  })
})

describe('the owner check in the prompts', () => {
  it('tells the planner to name the hand check and what a run can still check', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('names the hand check the owner will do')
    expect(prompt).toContain('anything a run can still check')
  })

  it('tells the verifier which criteria take owner and that fail still applies', () => {
    const prompt = AGENTS.verifier!.prompt
    expect(prompt).toContain('owner check')
    expect(prompt).toContain('gets fail when you can see the work is wrong')
    expect(prompt).toContain('never gets pass')
    expect(prompt).toContain('not back to Build')
  })

  it('tells the builder which Bash commands may change files, and to delete generated ones', () => {
    const prompt = AGENTS.builder!.prompt
    expect(prompt).toContain('only with Edit and Write')
    expect(prompt).toContain('may change only the plan’s files, as a formatter does or git rm does')
    expect(prompt).toContain('undo such a change')
    expect(prompt).toContain('git checkout')
    expect(prompt).toContain('generated that the plan does not list')
    expect(prompt).toContain('is deleted, and never committed')
  })

  it('tells the builder it may rename to the planned spelling with the report’s commands', () => {
    expect(AGENTS.builder!.prompt).toContain(
      'A Bash command may also rename a reported file or folder to the planned spelling the report gives, with the report’s commands; commit that rename.',
    )
  })

  it('tells the builder uncommitted changes are undone before the test command runs', () => {
    const prompt = AGENTS.builder!.prompt
    expect(prompt).toContain('Before the test command runs, the runner undoes every change')
    expect(prompt).toContain('Only commits are tested, verified and pushed')
  })

  it('tells the builder the same undo removes new files under gitignored paths', () => {
    expect(AGENTS.builder!.prompt).toContain(
      'The undo also removes new files under gitignored paths, besides uncommitted changes.',
    )
  })
})

interface PhraseRow {
  agent: string
  present: string[]
  absent: string[]
}
const PHRASES: PhraseRow[] = [
  {
    agent: 'verifier',
    present: [
      'withdrawn',
      'Withdrawn by the owner',
      'plan-gate answers',
      'the owner’s answer',
      'never goes back to Build',
    ],
    absent: ['judge it only by the spec, the diff and the test output'],
  },
  {
    agent: 'planner',
    present: [
      'withdrawn',
      'changed criterion',
      'quotes the owner’s',
      'no row in the checks table',
      'never has confidence high',
    ],
    absent: ['every acceptance criterion gets a check'],
  },
]

describe('the withdrawal wording', () => {
  it.each(PHRASES)('is in the $agent prompt', ({ agent, present, absent }) => {
    const prompt = AGENTS[agent]!.prompt.toLowerCase()
    for (const phrase of present) expect(prompt).toContain(phrase.toLowerCase())
    for (const phrase of absent) expect(prompt).not.toContain(phrase.toLowerCase())
  })
})

describe('the title phase', () => {
  it('runs title-writer on Sonnet at medium effort with exactly its tools', () => {
    expect(PHASES.title).toMatchObject({ agent: 'title-writer', model: 'sonnet', effort: 'medium' })
    expect([...PHASES.title.tools].sort()).toEqual(
      [
        'Read',
        'Grep',
        'Glob',
        'mcp__board__get_task',
        'mcp__board__suggest_title',
        'mcp__board__log_step',
      ].sort(),
    )
    expect(AGENTS['title-writer']?.tools).toEqual(PHASES.title.tools)
    expect(AGENTS['title-writer']?.model).toBe('sonnet')
  })

  it('has no way to edit, run a command, delegate or ask', () => {
    for (const tool of ['Edit', 'Write', 'Bash', 'Agent', 'mcp__board__request_approval'])
      expect(PHASES.title.tools).not.toContain(tool)
  })

  it('tells the agent to read the code, name it in its own terms, and suggest when unsure', () => {
    const prompt = AGENTS['title-writer']!.prompt
    expect(prompt).toContain('Read the code the task touches')
    expect(prompt).toContain('code’s own terms')
    expect(prompt).toContain('still suggest your best title')
  })
})

describe('the model of a help', () => {
  // A mode missing here is a type error: the table is a Record over every mode.
  const table: Record<HelpMode, { model: string; effort: string }> = {
    suggest: { model: 'sonnet', effort: 'high' },
    suggest_all: { model: 'sonnet', effort: 'high' },
    explain: { model: 'sonnet', effort: 'high' },
    review: { model: 'opus', effort: 'high' },
    review_plan: { model: 'opus', effort: 'high' },
    restate: { model: 'opus', effort: 'high' },
    check: { model: 'opus', effort: 'high' },
    recommend: { model: 'opus', effort: 'high' },
    advise: { model: 'opus', effort: 'high' },
    code_review: { model: 'opus', effort: 'high' },
  }
  const rows = (Object.keys(table) as HelpMode[]).map((mode) => ({ mode, ...table[mode] }))

  it('AC1: names a model for the review_plan the board sends', () => {
    expect(helpModel('review_plan')).toEqual({ model: 'opus', effort: 'high' })
  })

  it.each(rows)('AC1: $mode runs on $model at $effort effort', ({ mode, model, effort }) => {
    expect(helpModel(mode)).toEqual({ model, effort })
  })
})

describe('the helper', () => {
  const helper = AGENTS.helper!

  it('reads and saves, on Opus at high effort, with exactly these tools', () => {
    expect(PHASES.help).toMatchObject({ agent: 'helper', model: 'opus', effort: 'high' })
    expect(helper.model).toBe('opus')
    expect(PHASES.help.tools.toSorted()).toEqual(
      [
        'Read',
        'Grep',
        'Glob',
        'mcp__board__get_task',
        'mcp__board__get_spec',
        'mcp__board__get_question',
        'mcp__board__get_decision',
        'mcp__board__get_phase_record',
        'mcp__board__list_projects',
        'mcp__board__list_tasks',
        'mcp__board__read_task',
        'mcp__board__save_help_result',
        'mcp__board__lookup_package',
        'mcp__board__lookup_runtime',
      ].toSorted(),
    )
    expect(helper.tools).toEqual(PHASES.help.tools)
    expect(PHASES.help.tools).not.toContain('mcp__board__request_approval')
  })

  it.each([
    [
      'answers one question, or in suggest_all mode every question of the batch',
      'You answer this one question only, except in suggest_all mode, where you answer every question of the batch.',
    ],
    ['writes nothing', 'You write nothing'],
    [
      'says where it is unsure rather than guessing',
      'Say where you are unsure rather than guessing',
    ],
    ['in explain mode neither changes what is asked nor recommends', 'Do not change what is asked'],
    ['in explain mode carries no recommendation', 'no option and no recommendation'],
  ])('tells the helper it %s', (_name, words) => {
    expect(helper.prompt).toContain(words)
  })
})

describe('the helper’s independence from the asking agent', () => {
  const prompt = AGENTS.helper!.prompt

  it('does not list a recommendation among what get_question returns', () => {
    expect(prompt).not.toContain('options and recommendation')
    const lists = prompt
      .split('\n\n')
      .filter((p) => p.includes('get_question returns'))
      .join('\n')
    expect(lists).not.toContain('recommendation')
  })

  it.each([
    [
      'says the question and its context are the asking agent’s and may argue for one option',
      'written by the asking agent and may argue for one option',
    ],
    ['chooses from the code, the task and the spec', 'choose from the code, the task and the spec'],
    ['names what in the code settles the choice', 'name what in the code settles your choice'],
    ['names batch_context_md', 'batch_context_md'],
    [
      'says batch_context_md is the context the owner sees above the batch',
      'the context the owner sees above the batch',
    ],
  ])('tells the helper it %s', (_name, words) => {
    expect(prompt).toContain(words)
  })
})

describe('the board-reading tools', () => {
  const NEW = ['list_projects', 'list_tasks', 'read_task'].map((t) => `mcp__board__${t}`)
  const CURRENT = {
    build: [
      'Read',
      'Edit',
      'Write',
      'Bash',
      'mcp__board__get_task',
      'mcp__board__get_spec',
      'mcp__board__list_tasks',
      'mcp__board__read_task',
      'mcp__board__propose_task',
      'mcp__board__list_proposals',
      'mcp__board__log_step',
      'mcp__board__request_approval',
      'mcp__board__save_build_report',
      'mcp__board__stop_build',
    ],
    verify: [
      'Read',
      'Grep',
      'Glob',
      'Bash',
      'Agent',
      'mcp__board__get_task',
      'mcp__board__get_spec',
      'mcp__board__list_projects',
      'mcp__board__list_tasks',
      'mcp__board__read_task',
      'mcp__board__propose_task',
      'mcp__board__list_proposals',
      'mcp__board__save_report',
      'mcp__board__log_step',
      'mcp__board__request_approval',
    ],
    title: [
      'Read',
      'Grep',
      'Glob',
      'mcp__board__get_task',
      'mcp__board__suggest_title',
      'mcp__board__log_step',
    ],
    rephrase: [
      'Read',
      'Grep',
      'Glob',
      'mcp__board__get_task',
      'mcp__board__save_suggestion',
      'mcp__board__log_step',
    ],
  } as const
  it.each(['spec', 'plan', 'help'] as const)('gives the %s phase the three tools', (phase) => {
    for (const tool of NEW) expect(PHASES[phase].tools).toContain(tool)
  })
  it.each(Object.entries(CURRENT))('leaves the %s phase’s tools as they were', (phase, tools) => {
    expect(PHASES[phase as keyof typeof CURRENT].tools).toEqual(tools)
  })

  it('tells the spec writer to read the board and name related tasks', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('list_tasks')
    expect(prompt).toContain('<linked_projects>')
    expect(prompt).toContain('project key')
    expect(prompt).toContain('## Context')
    expect(prompt).toContain('projects you searched')
  })
  it('tells the planner to read the board and say which tasks it takes in', () => {
    const prompt = AGENTS.planner!.prompt
    expect(prompt).toContain('list_tasks')
    expect(prompt).toContain('<linked_projects>')
    expect(prompt).toContain('takes it in or leaves it out')
  })
  it('tells the helper to check the board', () => {
    const prompt = AGENTS.helper!.prompt
    expect(prompt).toContain('read_task')
    expect(prompt).toContain('list_tasks')
    expect(prompt).toContain('whether a task exists')
  })
})

describe('proposing a finding', () => {
  const PROPOSE = ['propose_task', 'list_proposals'].map((t) => `mcp__board__${t}`)
  it.each(['spec', 'plan', 'build', 'verify'] as const)(
    'gives the %s phase the proposal tools',
    (phase) => {
      for (const tool of PHASES[phase].tools.length > 0 ? PROPOSE : [])
        expect(PHASES[phase].tools).toContain(tool)
    },
  )
  it.each(['build', 'verify'] as const)('gives the %s phase list_tasks and read_task', (phase) => {
    expect(PHASES[phase].tools).toContain('mcp__board__list_tasks')
    expect(PHASES[phase].tools).toContain('mcp__board__read_task')
  })
  it.each(['help', 'title', 'rephrase'] as const)(
    'keeps the proposal tools from the %s phase',
    (phase) => {
      for (const tool of PROPOSE) expect(PHASES[phase].tools).not.toContain(tool)
    },
  )
  it('keeps the proposal tools from a helper', async () => {
    const { HELP_TOOLS } = await import('../../src/hooks/guard.js')
    for (const tool of PROPOSE) expect(HELP_TOOLS.has(tool)).toBe(false)
  })

  interface Row {
    agent: string
    ends: string
    unrelated: boolean
  }
  const rows: Row[] = [
    { agent: 'spec-writer', ends: 'the closing paragraph', unrelated: false },
    { agent: 'planner', ends: 'the plan summary', unrelated: false },
    { agent: 'builder', ends: 'your closing paragraph', unrelated: true },
    { agent: 'verifier', ends: 'the verify report’s summary', unrelated: true },
  ]
  describe.each(rows)('the $agent’s prompt', ({ agent, ends, unrelated }) => {
    const prompt = AGENTS[agent]!.prompt
    it.each([
      'propose_task',
      'list_tasks',
      'list_proposals',
      'Where, Found, Problem, Impact',
      'Where, Found, Idea, Benefit',
      '`kind: improvement`',
      '`kind: finding`',
      'not wrong but could be better',
      'Improvement test: an improvement is proposed only when both hold',
      'its gain can be shown',
      'the gain over a month is more than one run to make the change',
      `An improvement that fails the improvement test is not proposed: list it under Not proposed in ${ends}`,
      'An improvement is always unrelated',
      'task’s own project or in a project in <linked_projects>',
      'never with the board’s HTTP API',
      'the curl line in CLAUDE.md’s Findings rule is for sessions outside a run',
      `Name each proposal you made in ${ends}`,
      'once the cap refuses one, list the remaining findings and improvements there',
      'Filing test: a finding becomes a proposal only when both hold',
      'it does harm now, and you can show it',
      'leaving it costs more over a month than one run to fix it',
      `A finding that fails the filing test is not proposed: list it under Not proposed in ${ends}`,
    ])('says %s', (words) => {
      expect(prompt).toContain(words)
    })
    it('never has the agent file a task itself', () => {
      expect(prompt).not.toMatch(
        /\b(file|filing) (an? (task|finding|proposal)|the (task|finding|proposal)|this (task|finding|proposal))/i,
      )
      expect(prompt).not.toMatch(/\byou (file|filed)\b/i)
    })
    it(
      unrelated ? 'says every finding is unrelated' : 'tells of the pause and the workaround',
      () => {
        if (unrelated) {
          expect(prompt).toContain('Every finding you propose is unrelated')
          expect(prompt).toContain('goes through request_approval')
        } else {
          expect(prompt).toContain('pauses the run until the owner settles it')
          expect(prompt).toContain('workaround_md')
        }
      },
    )
  })

  // Each row: a case, its verdict, and the clause of the verifier's prompt that settles it.
  const verifier: { case: string; verdict: 'passes' | 'fails'; clause: string }[] = [
    {
      case: 'an open proposal of this run matches',
      verdict: 'passes',
      clause: 'a matching proposal of any run of this task that is open or filed',
    },
    {
      case: 'a filed proposal of an earlier run matches',
      verdict: 'passes',
      clause: 'any run of this task',
    },
    {
      case: 'a task filed by hand is found by list_tasks',
      verdict: 'passes',
      clause: 'list_tasks finds a matching task in the target project',
    },
    {
      case: 'only a dismissed proposal matches',
      verdict: 'fails',
      clause: 'A dismissed proposal never counts',
    },
    { case: 'nothing matches', verdict: 'fails', clause: 'with neither the criterion fails' },
  ]
  it.each(verifier)('the verifier $verdict when $case', ({ clause }) => {
    expect(AGENTS.verifier!.prompt).toContain(clause)
    expect(AGENTS.verifier!.prompt).toContain('(outcome `file` or `workaround`)')
  })
  it('tells the helper how to advise on a proposal', () => {
    expect(AGENTS.helper!.prompt).toContain('advise:')
    expect(AGENTS.helper!.prompt).toContain('recommend one offered variant')
  })
})

describe('the helper’s instructions for a pull request review', () => {
  const prompt = AGENTS.helper!.prompt
  const rows: { name: string; words: string }[] = [
    { name: 'it names the mode', words: 'code_review:' },
    { name: 'it reads the diff by section with offset and limit', words: 'section by section' },
    { name: 'it limits a part to 1,000 lines', words: 'parts of at most 1,000 lines' },
    { name: 'it uses Read’s offset and limit', words: 'using offset and limit' },
    { name: 'it halves a part Read refuses', words: 'halve it and read again' },
    { name: 'it skips marked files', words: 'Skip every file marked skip' },
    { name: 'a cut line makes a file read in part', words: 'cut a line of it at 2,000 characters' },
    {
      name: 'an unfinished section makes a file read in part',
      words: 'stopped before the end of its section',
    },
    { name: 'it judges fit', words: 'fits the code around it' },
    { name: 'it judges repetition', words: 'repeats what already exists' },
    { name: 'it judges breakage', words: 'breaks something the spec never mentions' },
    { name: 'it judges bugs and tests', words: 'has bugs, or lacks tests' },
    {
      name: 'it does not repeat the Verify report',
      words: 'Do not repeat the Verify report’s verdicts',
    },
    {
      name: 'a finding names its file and why it matters',
      words: 'matters that says why it matters',
    },
    {
      name: 'it picks its next_step by the rules of R14',
      words:
        'merge only when there is no finding; merge_and_file when there is no blocker and at least one outside finding; fix_by_hand, rerun_keep or rerun_again only when there is a blocker, and rerun_keep only when get_decision gives a plan_to_keep',
    },
    {
      name: 'it leaves the skipped files to the board',
      words: 'The board lists the files marked skip on the review itself; do not list them.',
    },
    {
      name: 'it lists partial and unread files under unsure',
      words: 'list by path every file you read in part or did not read',
    },
    {
      name: 'it groups a list too long to fit',
      words: 'name each directory and how many of its files instead',
    },
    {
      name: 'it takes the command and flags from test_output',
      words:
        'take the command, exit_code, timed_out and truncated from the test_output that get_decision gives',
    },
    {
      name: 'it reads the text from the file the element names',
      words: 'read the test output’s text from the file the <test_output> element names',
    },
    {
      name: 'it reads that file in parts or with Grep',
      words:
        'Read that file with Read in parts of at most 1,000 lines, using offset and limit, or find step lines and suite tallies in it with Grep',
    },
    {
      name: 'a skipped or missing suite is a test finding',
      words:
        'the file shows skipped, empty or missing a suite or test that the Verify report or the plan relies on',
    },
    {
      name: 'evidence not shown passing is a test finding',
      words: 'cites as evidence a test the file does not show passing',
    },
    {
      name: 'a cut suite goes under unsure',
      words:
        'when truncated is true, or the file’s first line is the one saying the board kept only the last 4,096 characters, a suite or test whose lines are not in the file goes under unsure and never into a test finding, even when the Verify report cites it',
    },
    {
      name: 'a null test_output goes under unsure',
      words:
        'When test_output is null, or the first message has no <test_output> element, say so under unsure.',
    },
    {
      name: 'it says when every file was read whole',
      words: 'When every file you did not skip was read whole, say so.',
    },
  ]
  it.each(rows)('$name', ({ words }) => {
    expect(prompt).toContain(words)
  })

  it('never says get_decision gives the test output’s text', () => {
    expect(prompt).not.toContain('Read test_output from get_decision')
    expect(prompt).not.toContain('its text shows')
    expect(prompt).not.toContain('the text does not show passing')
  })

  it('states the truncation exception after both test finding cases', () => {
    const at = (words: string) => prompt.indexOf(words)
    const exception = at('when truncated is true')
    expect(exception).toBeGreaterThan(at('shows skipped, empty or missing'))
    expect(exception).toBeGreaterThan(at('does not show passing'))
  })

  it('tells the helper a review finding may carry choices and a recommended one', () => {
    const line = AGENTS.helper!.prompt.split('\n\n').find((part) => part.startsWith('review:'))!
    expect(line).toContain('choices')
    expect(line).toContain('recommended')
  })

  it('tells the spec-writer to ask about an open choice, not decide it', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain('Open choice, ask me:')
    expect(prompt).toContain('Decision:')
    expect(prompt).toContain('does not decide it')
    expect(prompt).toContain('(recommended)')
    expect(prompt).toContain('as the question’s recommendation')
  })
})

// The kit's specs made `chore: release X.Y.Z` a requirement, and its builds committed one: a
// release is the owner's, cut after the merge.
const NO_RELEASE: { agent: string; clause: string }[] = [
  ...['spec-writer', 'planner', 'builder'].map((agent) => ({
    agent,
    clause:
      'A task never releases its project: releasing is the owner’s act, after the merge. No requirement, criterion, plan step or commit bumps the project’s version, writes a `chore: release` commit or makes a tag, even when another task waits on a release of this work, and even when the repository’s rules or skills say how a release is cut.',
  })),
  {
    agent: 'spec-writer',
    clause:
      'When another task waits on a release of this work, say in ## Out of scope that the owner releases after the merge.',
  },
  ...['planner', 'builder'].map((agent) => ({
    agent,
    clause:
      'When the spec or the plan asks for a release, do not carry that part out: ask the owner through request_approval with kind question, then end your turn.',
  })),
]

describe('the release, which no run makes', () => {
  it.each(NO_RELEASE)('the $agent prompt says: $clause', ({ agent, clause }) => {
    expect(AGENTS[agent]!.prompt).toContain(clause)
  })
})

describe('the verifier’s reading of the cuts', () => {
  const prompt = AGENTS.verifier!.prompt
  const clauses = [
    'the diff and the test output in the handoff, and the files those two name',
    'in the run directory, outside the worktree',
    'Never change them',
    'the rest of the diff is in the file the marker names, from the line it gives',
    '`^diff --git ` with output_mode content, line numbers on and head_limit 0',
    'When the Grep result was saved to a file, Read that file',
    'Keep the matches at or after the line the marker gives and, when no match is on that line, the last match before it',
    'parts of at most 1,000 lines, and halve a part that Read refuses',
    'When Read cuts a line at 2,000 characters',
    "sed -n '<L>p' <file>",
    'cut -c',
    '`[test output cut: …]` marker, the characters left out are in the file the marker names',
    'what came before it is in no file',
    'Never give pass to a criterion whose evidence lies in a part of the diff or of the test output you did not read',
    'A file counts as read in part when a line of it that Read cut was not then read whole with Bash, or when reading stopped before the end of its section',
    'names each changed file you did not read whole, including any lockfile or generated file you skipped',
  ]
  it.each(clauses)('says: %s', (clause) => {
    expect(prompt).toContain(clause)
  })
  it.each([...LOCKFILES, ...GENERATED_SUFFIXES])('names %s as skipped', (name) => {
    expect(prompt).toContain(`\`${name}\``)
  })
})

describe('the helper’s review of a redrafted spec', () => {
  const review = AGENTS.helper!.prompt.split('\n\n').find((p) => p.startsWith('review:'))!

  it.each([
    'previous',
    'missing',
    'quote',
    'risk',
    'unless the diff changed',
    'earlier_review.version equals previous.version',
    'Decision:',
    'previous.answers',
    'context only',
    'previous.note is not null',
    'When previous.note is null, case (c) does not apply',
    'their where fields point into version earlier_review.version',
  ])('says %s', (phrase) => {
    expect(review).toContain(phrase)
  })
})

describe('the helper’s duty to save', () => {
  const prompt = AGENTS.helper!.prompt
  it.each([
    [
      'that only the saved result reaches the owner',
      'Only what save_help_result saves reaches the owner',
    ],
    ['that its closing text never reaches the owner', 'never your closing text'],
    [
      'not to end before the save answered Saved.',
      'Do not end your turn before the save has answered "Saved."',
    ],
    [
      'never to say it saved unless the save answered so',
      'Never say you saved unless the save answered "Saved."',
    ],
  ])('tells the helper %s', (_name, words) => {
    expect(prompt).toContain(words)
  })
})

describe('the test-kind check', () => {
  const reviewMode = (): string =>
    AGENTS.helper!.prompt.split('\n\n').find((part) => part.startsWith('review:')) ?? ''

  it.each(['spec-writer', 'planner', 'helper'])('AC1: the %s prompt holds the check', (agent) => {
    expect(TEST_KIND_CHECK).not.toContain('\n')
    expect(AGENTS[agent]!.prompt).toContain(TEST_KIND_CHECK)
  })
  it('AC1: the helper holds the check inside the review: mode', () => {
    expect(reviewMode()).toContain(TEST_KIND_CHECK)
  })
  it.each(['web/', 'tests/ui', 'jsdom', 'happy-dom', 'Testing Library', 'renderToStaticMarkup'])(
    'AC2: the check never holds %s',
    (word) => {
      expect(TEST_KIND_CHECK).not.toContain(word)
    },
  )
  it.each([
    ['the act', 'pressing a button'],
    ['the act, in the named workspace', 'in the workspace the criterion names'],
    ['evidence: an existing test', 'already does the act'],
    ['evidence: a dependency', 'package manifest or test configuration'],
    ['a pure helper proves nothing', 'A test of another kind does not prove the act'],
    ['a pure helper example', 'pure helper'],
  ])('AC9: the check says %s', (_name, clause) => {
    expect(TEST_KIND_CHECK).toContain(clause)
  })

  const CLAUSES: { agent: string; rule: string; clause: string }[] = [
    {
      agent: 'spec-writer',
      rule: 'moves the criterion to a test the repository can run',
      clause: 'puts the criterion on a test the repository can run',
    },
    {
      agent: 'spec-writer',
      rule: 'names where the moved test goes',
      clause: 'names where that test goes',
    },
    {
      agent: 'spec-writer',
      rule: 'asks the owner when no test can prove it',
      clause: 'asks the owner in its batch of questions',
    },
    {
      agent: 'spec-writer',
      rule: 'offers tooling or an owner check',
      clause:
        'add the test tooling as a requirement of this spec or make the criterion an owner check',
    },
    { agent: 'spec-writer', rule: 'never chooses alone', clause: 'never chooses alone' },
    {
      agent: 'spec-writer',
      rule: 'names the evidence in Context',
      clause: '`## Context` names the existing test or the dependency',
    },
    {
      agent: 'spec-writer',
      rule: 'keeps the prefer-a-checkable-criterion clause',
      clause: 'Prefer a criterion a run can check',
    },
    {
      agent: 'planner',
      rule: 'checks each criterion that is not withdrawn, before save_plan',
      clause: 'Before save_plan, apply the test-kind check to each criterion that is not withdrawn',
    },
    {
      agent: 'planner',
      rule: 'settles no failing criterion alone',
      clause: 'Never settle a failing criterion alone',
    },
    {
      agent: 'planner',
      rule: 'names the criterion and the evidence in the summary',
      clause:
        'the plan summary names the criterion and the evidence that the workspace cannot do the act',
    },
    {
      agent: 'planner',
      rule: 'offers three options',
      clause:
        'move the criterion to a named test the repository can run, make it an owner check, or add the test tooling to the plan',
    },
    {
      agent: 'planner',
      rule: 'asks for a worded answer at the plan gate',
      clause: 'answer in words at the plan gate, not with Approve plan',
    },
    { agent: 'planner', rule: 'never gives confidence high', clause: 'never has confidence high' },
    {
      agent: 'planner',
      rule: 'makes the check row wait',
      clause: 'cannot be checked as written and waits on the owner’s choice',
    },
    {
      agent: 'planner',
      rule: 'never names a test of another kind',
      clause: 'never names a test of another kind',
    },
    {
      agent: 'planner',
      rule: 'withdraws by quoting the answer',
      clause: 'puts it in `withdrawn`, quoting that answer',
    },
    {
      agent: 'planner',
      rule: 'names the moved test in a step',
      clause: 'new test is in a named step',
    },
    {
      agent: 'planner',
      rule: 'says a hand check falls to the owner',
      clause: 'the owner checks it by hand at the pull request',
    },
    {
      agent: 'planner',
      rule: 'puts added tooling in steps',
      clause: 'Added test tooling is in named steps with their files',
    },
  ]
  it.each(CLAUSES)('AC3/AC4: the $agent prompt $rule', ({ agent, clause }) => {
    expect(AGENTS[agent]!.prompt).toContain(clause)
  })
  it('AC4: the planner has no request_approval clause for the check', () => {
    const own = AGENTS.planner!.prompt.split('\n\n').filter(
      (p) => p.includes(TEST_KIND_CHECK) || p.includes('test-kind check'),
    )
    for (const part of own)
      expect(part.replace('does not ask about it through request_approval', '')).not.toContain(
        'request_approval',
      )
    expect(AGENTS.planner!.prompt).toContain('does not ask about it through request_approval')
  })
  it.each([
    ['an uncheckable finding', 'is an `uncheckable` finding'],
    ['destination blocker', 'with destination blocker'],
    ['path:line evidence', 'as path:line'],
    [
      'the three choices',
      'move the criterion to a named test the repository can run, add the test tooling as a requirement, or make it an owner check',
    ],
  ])('AC5: the review: mode has %s', (_name, clause) => {
    expect(reviewMode()).toContain(clause)
  })
})

describe('the live-code check', () => {
  const part = (agent: string, start: string): string =>
    AGENTS[agent]!.prompt.split('\n\n').find((p) => p.startsWith(start)) ?? ''
  const reviewMode = (): string =>
    AGENTS.helper!.prompt.split('\n\n').find((p) => p.startsWith('review:')) ?? ''

  it.each(['spec-writer', 'planner', 'helper'])('AC1: the %s prompt holds the check', (agent) => {
    expect(LIVE_CODE_CHECK).not.toContain('\n')
    expect(LIVE_CODE_CHECK.length).toBeGreaterThan(0)
    expect(AGENTS[agent]!.prompt).toContain(LIVE_CODE_CHECK)
  })
  it('AC1: the helper holds the check inside the review: mode', () => {
    expect(reviewMode()).toContain(LIVE_CODE_CHECK)
  })
  it.each([
    [
      'board processes run from the board’s checkout',
      'run from the board’s own checkout, never the branch under build',
    ],
    [
      'they change on update and restart',
      'change only when the owner updates that checkout and restarts them',
    ],
    ['a live-only criterion cannot pass Verify', 'can never pass Verify by a change on the branch'],
    [
      'the branch’s code runs in commands on its tree',
      'runs only in commands run on the branch’s tree',
    ],
    ['the check is made from the code', 'the check is made from the code each time'],
  ])('AC2: the check says %s', (_name, clause) => {
    expect(LIVE_CODE_CHECK).toContain(clause)
  })
  it.each(['runner/', 'server/', 'web/', 'test-output.txt', 'agents.ts', 'tests/ui'])(
    'AC2: the check never holds %s',
    (word) => {
      expect(LIVE_CODE_CHECK).not.toContain(word)
    },
  )

  const CLAUSES: { agent: string; rule: string; clause: string }[] = [
    {
      agent: 'spec-writer',
      rule: 'moves a failing criterion to a test of the branch’s code',
      clause:
        'moves it to a test of the branch’s code that the test command runs, and names where that test goes',
    },
    {
      agent: 'spec-writer',
      rule: 'asks the owner to choose, never alone',
      clause:
        'the choice is to make the criterion an owner check or to drop it. The writer never chooses alone',
    },
    {
      agent: 'spec-writer',
      rule: 'says in Context that the test is the evidence',
      clause: 'says that the test, not that process’s output, is the evidence',
    },
    {
      agent: 'planner',
      rule: 'applies the check to each criterion not withdrawn',
      clause: 'Before save_plan, apply the live-code check to each criterion that is not withdrawn',
    },
    {
      agent: 'planner',
      rule: 'names the criterion and the process',
      clause: 'names the criterion, says which process makes what it reads',
    },
    {
      agent: 'planner',
      rule: 'offers the three options',
      clause:
        'move the criterion to a named test of the branch’s code that the test command runs, make it an owner check, or drop it',
    },
    {
      agent: 'planner',
      rule: 'asks for words at the plan gate, never high',
      clause:
        'asks the owner to answer in words at the plan gate, not with Approve plan. A plan that names such a criterion never has confidence high',
    },
    {
      agent: 'planner',
      rule: 'waits on the owner in the check row',
      clause:
        'cannot be settled as written and waits on the owner’s choice; the row never names the live artefact',
    },
    {
      agent: 'planner',
      rule: 'withdraws by quoting the answer',
      clause: 'puts it in `withdrawn`, quoting that answer',
    },
    {
      agent: 'planner',
      rule: 'names the moved test in a step',
      clause: 'new test is in a named step of the plan',
    },
    {
      agent: 'planner',
      rule: 'says the owner checks by hand at the pull request',
      clause: 'the owner checks it by hand at the pull request',
    },
  ]
  it.each(CLAUSES)('AC3/AC4: the $agent prompt $rule', ({ agent, clause }) => {
    expect(AGENTS[agent]!.prompt).toContain(clause)
  })
  it('AC3: the earlier spec-writer clauses stay', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain(TEST_KIND_CHECK)
    expect(prompt).toContain('Prefer a criterion a run can check')
  })
  it('AC4: the planner has no request_approval clause for the live-code check', () => {
    const own = AGENTS.planner!.prompt.split('\n\n').filter(
      (p) => p.includes(LIVE_CODE_CHECK) || p.includes('live-code check'),
    )
    expect(own.length).toBeGreaterThan(0)
    for (const p of own)
      expect(p.replace('does not ask about it through request_approval', '')).not.toContain(
        'request_approval',
      )
    expect(part('planner', 'Before save_plan, apply the live-code check')).toContain(
      'does not ask about it through request_approval',
    )
  })
  it.each([
    [
      'an uncheckable finding',
      'fails the live-code check is an `uncheckable` finding with destination blocker',
    ],
    [
      'the criterion’s id as evidence',
      'the criterion’s id and the place in the code, as path:line, where a board process makes what the Then reads',
    ],
    [
      'the three choices',
      'move the criterion to a test of the branch’s code that the test command runs, make it an owner check, or drop it',
    ],
  ])('AC5: the review: mode has %s', (_name, clause) => {
    expect(reviewMode()).toContain(clause)
  })
})

describe('the could-fail check', () => {
  const paragraphs = (agent: string): string[] => AGENTS[agent]!.prompt.split('\n\n')
  const reviewMode = (): string => paragraphs('helper').find((p) => p.startsWith('review:')) ?? ''
  const writerParagraph = (): string => {
    const parts = paragraphs('spec-writer')
    const at = parts.indexOf(COULD_FAIL_CHECK)
    return at === -1 ? '' : (parts[at + 1] ?? '')
  }
  const reviewSentences = (): string => {
    const mode = reviewMode()
    const at = mode.indexOf(COULD_FAIL_CHECK)
    return at === -1 ? '' : mode.slice(at + COULD_FAIL_CHECK.length, mode.indexOf('Save findings'))
  }

  it('AC1: the constant is one line that is not empty', () => {
    expect(COULD_FAIL_CHECK.length).toBeGreaterThan(0)
    expect(COULD_FAIL_CHECK).not.toContain('\n')
  })
  it('AC1: the spec-writer prompt holds the check after the live-code check', () => {
    const prompt = AGENTS['spec-writer']!.prompt
    expect(prompt).toContain(COULD_FAIL_CHECK)
    expect(prompt.indexOf(COULD_FAIL_CHECK)).toBeGreaterThan(prompt.indexOf(LIVE_CODE_CHECK))
  })
  it('AC1: the helper holds the check inside the review: mode', () => {
    expect(COULD_FAIL_CHECK.length).toBeGreaterThan(0)
    expect(reviewMode()).toContain(COULD_FAIL_CHECK)
  })
  it.each(['planner', 'builder', 'verifier'])('AC1: the %s prompt lacks the check', (agent) => {
    expect(AGENTS[agent]!.prompt).not.toContain(COULD_FAIL_CHECK)
  })

  it.each([
    ['its name first', /^Could-fail check:/],
    [
      'the change and what catches it',
      /name the change to the code that would make its Then false/,
    ],
    [
      'the case set up',
      /in the case its Given and When set up, and the test, command or diff line/,
    ],
    ['a catch is a failure', /catches the change only when the change would make it fail/],
    ['a same-behaving case', /behaves the same with and without the change catches nothing/],
    ['a weaker assertion', /neither does an assertion weaker than the Then/],
    ['the owner check', /the owner’s hand check is what catches the change/],
    ['a Then held today', /the code already holds today is not a failure of the check/],
    ['a build can meet it', /a correct build can make the Then true/],
    [
      'fails: nothing breaks it',
      /fails the check when no change to the code could make its Then false/,
    ],
    ['fails: nothing catches it', /nothing would catch the change and it is not an owner check/],
    ['fails: no build meets it', /no correct build can make its Then true/],
  ])('AC2: the check says %s', (_name, clause) => {
    expect(COULD_FAIL_CHECK).toMatch(clause)
  })
  it.each(['runner/', 'server/', 'web/', 'agents.ts', 'tests/ui'])(
    'AC2: the check never holds %s',
    (word) => {
      expect(COULD_FAIL_CHECK.length).toBeGreaterThan(0)
      expect(COULD_FAIL_CHECK).not.toContain(word)
    },
  )

  it.each([
    [
      'every criterion',
      'Before save_spec, the writer applies the could-fail check to every criterion',
    ],
    ['a kept criterion', 'including one kept from an earlier version on a redraft'],
    ['rewrite on failure', 'It rewrites a criterion that fails the check'],
    ['rewrite until met', 'a criterion no correct build can meet is rewritten until one can'],
    ['ask after the rewrite', 'after the rewrite, a criterion still has nothing that would catch'],
    ['in a batch', 'in another batch when one was already answered'],
    ['the two choices', 'make it an owner check, or drop it'],
    ['which case: unseen', 'no run can see it, where an owner check fits'],
    ['which case: unbreakable', 'where dropping or restating the requirement fits'],
    ['no rewrite can be met', 'offers to restate the requirement or drop the criterion'],
    ['never alone', 'never chooses alone'],
    ['eyes and devices', 'still carries owner without a question'],
    ['the earlier checks settle', 'is settled by that check’s own choices'],
    ['the list', 'under the line "How each criterion fails:", one short list item per criterion'],
    ['the item', 'starts with its id and gives the change that would make its Then false'],
    ['an unwritten test', 'For a test not yet written, the item says where it goes'],
    ['the text unchanged', 'The criterion’s own text is not changed'],
    ['no line for the build', 'the check of whether a criterion can be met adds no line'],
  ])('AC3: the spec-writer paragraph has %s', (_name, clause) => {
    expect(writerParagraph()).toContain(clause)
  })

  it.each([
    [
      'the finding and destination',
      'fails the could-fail check is an `uncheckable` finding with destination blocker',
    ],
    [
      'the evidence',
      'the criterion’s id and, as path:line, the place in the code that shows the failure',
    ],
    [
      'the text',
      'names the change nothing would catch, or says why no change breaks the Then, or why no correct build can meet it',
    ],
    [
      'the choices',
      'rewrite the criterion so that it passes the check, make it an owner check where a change could break the Then but no run can see it, or drop it',
    ],
    ['one report per problem', 'is reported once, under that check and with that check’s choices'],
  ])('AC4: the review: mode has %s', (_name, clause) => {
    expect(reviewSentences()).toContain(clause)
  })
})

describe('the affected-tests search', () => {
  const planMode = (): string =>
    AGENTS.helper!.prompt.split('\n\n').find((part) => part.startsWith('review_plan:')) ?? ''

  it.each(['browser journeys', 'global setup', 'fixtures', 'stubs', 'Tab'])(
    'AC1: the paragraph holds %s',
    (word) => {
      expect(AFFECTED_TESTS_SEARCH).toContain(word)
    },
  )
  it.each(['tests/ui', 'Playwright', 'playwright'])('AC1: the paragraph names no %s', (word) => {
    expect(AFFECTED_TESTS_SEARCH).not.toContain(word)
  })
  it('AC1: the paragraph is one line', () => {
    expect(AFFECTED_TESTS_SEARCH).not.toContain('\n')
  })
  it.each([
    ['the planner holds the paragraph', () => AGENTS.planner!.prompt, AFFECTED_TESTS_SEARCH],
    [
      'the planner puts each found file in a step',
      () => AGENTS.planner!.prompt,
      'put each file the search finds that the change breaks in a step’s files',
    ],
    [
      'the planner names the terms in the summary',
      () => AGENTS.planner!.prompt,
      'name the terms searched and the files found',
    ],
    ['the builder holds the paragraph', () => AGENTS.builder!.prompt, AFFECTED_TESTS_SEARCH],
    ['one file per command', () => AGENTS.builder!.prompt, 'one file per command'],
    ['the command form', () => AGENTS.builder!.prompt, 'npx playwright test'],
    [
      'never the whole suite',
      () => AGENTS.builder!.prompt,
      'Never run the whole journey suite, or a test command that includes the browser journeys, in one command',
    ],
    ['by test title', () => AGENTS.builder!.prompt, 'by test title'],
    ['the maximum timeout', () => AGENTS.builder!.prompt, '600000'],
    [
      'a failing journey is run again',
      () => AGENTS.builder!.prompt,
      'A journey that fails once is run again before you judge it',
    ],
    ['a flaky file is named', () => AGENTS.builder!.prompt, 'flaky'],
    [
      'out_of_plan for a journey file the run does not allow',
      () => AGENTS.builder!.prompt,
      'For a failing journey whose file the run does not allow and that your change breaks, call request_approval with kind out_of_plan',
    ],
    [
      'the closing paragraph names each journey file',
      () => AGENTS.builder!.prompt,
      'name in your closing paragraph each journey file you ran, with its result',
    ],
    ['the review_plan paragraph holds it', planMode, AFFECTED_TESTS_SEARCH],
    [
      'the runner owns the branch',
      planMode,
      'The runner owns the run’s branch: a note for the builder never tells it to work on a branch of its own and never names one.',
    ],
    ['a missing_file blocker', planMode, 'a `missing_file` finding with destination blocker'],
  ])('AC2/AC3/AC5: %s', (_name, get, text) => {
    expect(get()).toContain(text)
  })
})

describe('the builder’s targeted checks', () => {
  const prompt = (): string => AGENTS.builder!.prompt
  const checks = (): string =>
    prompt()
      .split('\n\n')
      .find((part) => part.includes('run the type check and lint of each workspace you changed')) ??
    ''

  it.each([
    [
      'AC1: test files, one per command',
      'run each test file the branch adds or changes, and each test file your affected-tests search finds depending on what you changed, one file per command',
    ],
    [
      'AC1: type check and lint, importing workspaces',
      'run the type check and lint of each workspace you changed, where the workspace has them. A workspace that imports code from a changed workspace counts as changed',
    ],
    [
      'AC1: formatting of added and modified files',
      'run the formatting check of the files the branch adds or modifies, and leave out a file it deleted',
    ],
    ['AC1: never a whole suite', 'Never run a whole suite of a workspace'],
    [
      'AC2: shared files',
      'A shared file is one every workspace depends on, such as the root package manifest, the lockfile, the repository’s own check or run script, or a compiler, lint or formatting configuration',
    ],
    [
      'AC2: whole check without journeys',
      'When you changed a shared file, run the repository’s whole check without its browser journeys, in one command, in the foreground, with a Bash timeout of 600000 ms, even when that check is also the project’s test command',
    ],
    [
      'AC3: reworded journey sentence',
      'Never run the whole journey suite, or a test command that includes the browser journeys, in one command',
    ],
    [
      'AC4: the test stage stands in',
      'The runner runs the project’s whole test command after every Build, so during a run that test stage stands in for a repository’s rule to run its whole check before committing',
    ],
    [
      'AC6: closing paragraph names each check',
      'name in your closing paragraph each check you ran, with its command and result, and the shared file that called for it whenever you ran the whole check',
    ],
  ])('%s', (_name, text) => {
    expect(prompt()).toContain(text)
  })

  it('AC3: the AIDP-211 wording is gone', () => {
    expect(prompt()).not.toContain('the whole test command in one command')
  })

  it.each([
    'A failure in a file the run allows is fixed',
    'call request_approval with kind out_of_plan',
    'A failure your change did not cause is named in your closing paragraph, and you change nothing for it',
  ])('AC5: the checks paragraph holds %s', (text) => {
    expect(checks()).toContain(text)
  })
})

describe('stop_build', () => {
  it('AC5: is a tool of the build phase only', () => {
    expect(PHASES.build.tools).toContain('mcp__board__stop_build')
    for (const [name, phase] of Object.entries(PHASES))
      if (name !== 'build') expect(phase.tools).not.toContain('mcp__board__stop_build')
    for (const [name, agent] of Object.entries(AGENTS))
      if (name !== 'builder') expect(agent.tools).not.toContain('mcp__board__stop_build')
  })

  it.each([
    'stop_build',
    'only when the spec itself says the build stops with no change when a check fails',
    'never because the work is hard or a step failed',
    'make no commit, leave no edit in the tree',
  ])('AC5: the Build prompt says %s', (words) => {
    expect(AGENTS.builder!.prompt).toContain(words)
  })
})

describe('the managed project clauses', () => {
  const ROWS: { agent: string; clause: string; text: string }[] = [
    { agent: 'spec-writer', clause: 'element', text: '<managed_project>' },
    {
      agent: 'spec-writer',
      clause: 'no board requirement',
      text: 'write no requirement or criterion that asks for a board mention in the repository or for a spec or plan file',
    },
    { agent: 'planner', clause: 'element', text: '<managed_project>' },
    {
      agent: 'planner',
      clause: 'no spec or plan file step',
      text: 'list no step or file that is a spec or plan file under `docs/superpowers/`, nor an archive of one, and no step that writes a board fact into the repository',
    },
    { agent: 'builder', clause: 'element', text: '<managed_project>' },
    {
      agent: 'builder',
      clause: 'no mention',
      text: 'write no board mention in any file or commit message',
    },
    {
      agent: 'builder',
      clause: 'no spec or plan file',
      text: 'write no spec or plan file under `docs/superpowers/`',
    },
    {
      agent: 'builder',
      clause: 'no copied key',
      text: 'copy no board key from the spec, the plan or the handoff into the repository',
    },
    {
      agent: 'builder',
      clause: 'documentation current',
      text: 'still update the project’s own documentation',
    },
    {
      agent: 'builder',
      clause: 'reword',
      text: 'When Verify’s failure names a commit by a `board mention:` evidence line, reword that commit’s message so that it names no board fact',
    },
    {
      agent: 'builder',
      clause: 'reword without an editor, last commit',
      text: '`git commit --amend -m "<subject>"` for the last commit',
    },
    {
      agent: 'builder',
      clause: 'reword without an editor, older commit',
      text: 'for an older commit a rebase driven by `GIT_SEQUENCE_EDITOR` (or `git rebase --exec`)',
    },
    {
      agent: 'builder',
      clause: 'the one exception',
      text: 'This is the one exception to never rewriting history, and it covers only the commits the failure names',
    },
    { agent: 'builder', clause: 'never push', text: 'Never push and never rewrite history.' },
    {
      agent: 'builder',
      clause: 'the runner owns the branch',
      text: "The runner owns the run's branch: stay on the branch the worktree starts on and never create, switch or delete a branch",
    },
    {
      agent: 'builder',
      clause: 'the runner pushes',
      text: 'the builder never pushes, since the runner pushes the branch',
    },
    { agent: 'verifier', clause: 'element', text: '<managed_project>' },
    {
      agent: 'verifier',
      clause: 'reads keys',
      text: 'read the board’s project keys with `list_projects`',
    },
    {
      agent: 'verifier',
      clause: 'reads commits',
      text: '`git log origin/<base_branch>..HEAD`',
    },
    {
      agent: 'verifier',
      clause: 'mention counts only for this board',
      text: 'counts only when it refers to this board',
    },
    {
      agent: 'verifier',
      clause: 'other senses of board',
      text: 'The word `board` in another sense, such as `keyboard`, `dashboard` or a circuit board, never counts',
    },
    {
      agent: 'verifier',
      clause: 'key prefix',
      text: 'only when its prefix is the key of a project `list_projects` returned',
    },
    {
      agent: 'verifier',
      clause: 'added spec or plan file',
      text: 'the diff adds a spec or plan file under `docs/superpowers/`',
    },
    {
      agent: 'verifier',
      clause: 'fail the criterion served',
      text: 'gives `fail` to the criterion the offending change serves, or to the first criterion when none',
    },
    {
      agent: 'verifier',
      clause: 'evidence prefix',
      text: 'evidence that starts `board mention:`',
    },
    {
      agent: 'verifier',
      clause: 'no quoting',
      text: 'without quoting the key or the board fact',
    },
    {
      agent: 'verifier',
      clause: 'report names no board fact',
      text: 'the report names no board key or other board fact, in its summary, evidence, notes or any other text, because the report is the body of the pull request',
    },
  ]
  it.each(ROWS)('$agent: $clause', ({ agent, text }) => {
    expect(AGENTS[agent]!.prompt).toContain(text)
  })

  it('gives the verifier list_projects', () => {
    expect(PHASES.verify.tools).toContain('mcp__board__list_projects')
  })
})

describe('the prototype in the prompts (AC5, AC11)', () => {
  it('joins the spec phase’s tools and no other phase’s', () => {
    for (const [name, config] of Object.entries(PHASES)) {
      const has = (tool: string) => config.tools.includes(`mcp__board__${tool}`)
      expect([name, has('save_prototype'), has('get_prototype')]).toEqual(
        name === 'spec' ? [name, true, true] : [name, false, false],
      )
    }
  })

  const PRECEDENCE = [
    'the prototype settles layout, hierarchy, wording and visual states',
    'the spec’s text settles focus order, accessible names, announcements and every criterion’s Then',
  ]
  const rows: { agent: string; phrases: string[] }[] = [
    {
      agent: 'spec-writer',
      phrases: [
        ...PRECEDENCE,
        'save_prototype',
        'whether the task changes what a user sees',
        'get_prototype before save_spec',
        'whether or not the text changed',
        'no script',
        'copies that kit’s markup and token values from the kit’s checkout',
        'kit_gaps',
        'its own labelled section',
        'save_prototype’s `states` lists their labels',
        '360 px and at 1280 px',
        'This task changes no screen, so it has no prototype.',
        'a gap the spec has to choose about',
        'changed, re-saved unchanged, or dropped',
        'Each state in `states` gets at least one criterion',
        'asks the owner through request_approval',
      ],
    },
    {
      agent: 'planner',
      phrases: [
        ...PRECEDENCE,
        '<prototype>',
        'with Read',
        'Name the states the plan builds in the plan’s steps',
      ],
    },
    {
      agent: 'builder',
      phrases: [
        ...PRECEDENCE,
        '<prototype>',
        'with Read',
        'Write no widget the kit lacks into the project',
        'a kit gap goes through request_approval',
        'Say in your closing paragraph which states you built',
      ],
    },
    {
      agent: 'verifier',
      phrases: [...PRECEDENCE, '<prototype>', 'with Read', 'in your summary', 'sets no verdict'],
    },
  ]
  describe.each(rows)('the $agent’s prompt', ({ agent, phrases }) => {
    it.each(phrases)('says %s', (phrase) => {
      expect(AGENTS[agent]!.prompt).toContain(phrase)
    })
  })
})

describe('the helper’s advise instruction (AC28)', () => {
  const prompt = AGENTS.helper!.prompt
  it('still holds its text for proposals', () => {
    expect(prompt).toContain('advise: a proposal is a finding or an improvement')
  })
  it.each([
    'mockup: advise on a mockup',
    'read each variant offered',
    'the brief and the latest note',
    'a kit held by a linked project that you could not read',
    'Recommend one thing from the offered list',
  ])('holds the clause for the decision mockup: %s', (words) => {
    expect(prompt).toContain(words)
  })
})

describe('the spec-writer’s rules for a task filed from a mockup (AC25)', () => {
  const prompt = AGENTS['spec-writer']!.prompt
  it.each([
    'start the prototype from it',
    'Keep its layout unless the description says otherwise',
    'the spec asks for adding it, with the version from lookup_package',
    'not the kit’s own markup',
  ])('says %s', (words) => {
    expect(prompt).toContain(words)
  })
})

describe('the scope of a redraft', () => {
  const writer = AGENTS['spec-writer']!.prompt
  const review = AGENTS.helper!.prompt.split('\n\n').find((p) => p.startsWith('review:'))!

  it.each([
    { rule: 'only what the note names', clause: 'changes only what the owner’s note names' },
    {
      rule: 'what the owner’s answers decide',
      clause: 'what the owner’s answers in the run that writes the version decide',
    },
    { rule: 'what a named change makes necessary', clause: 'what a named change makes necessary' },
    {
      rule: 'what a standing check or the lint demands',
      clause:
        'what a standing check (citations, test-kind, live-code, could-fail) or the lint demands',
    },
    { rule: 'no rewording or tidying', clause: 'with no rewording or tidying' },
    { rule: 'the prototype rule holds', clause: 'The prototype rule still applies.' },
    {
      rule: 'unnamed changes are named',
      clause: 'Every change the note does not name is named in the closing paragraph.',
    },
    {
      rule: 'a choice is still asked',
      clause: 'A fix that needs the owner’s choice is still asked',
    },
  ])('AC12: says $rule', ({ clause }) => {
    expect(REDRAFT_SCOPE).toContain(clause)
  })

  it('AC12: is held by the spec-writer and the helper’s review', () => {
    expect(writer.split('\n\n')).toContain(REDRAFT_SCOPE)
    expect(review).toContain(REDRAFT_SCOPE)
  })

  it.each([
    'Judge each change of the diff against that scope from the diff itself',
    'is not reported as unasked, nor as left unnamed',
    'Report any other change in the diff that neither the note nor an answer asked for as a risk finding.',
  ])('AC12: the re-review says %s', (clause) => {
    expect(review).toContain(clause)
  })
})

describe('the project’s spec lessons in the prompts', () => {
  const paragraphs = AGENTS.helper!.prompt.split('\n\n')
  const review = paragraphs.find((p) => p.startsWith('review:'))!
  const writer = AGENTS['spec-writer']!.prompt

  it.each([
    {
      rule: 'what they are',
      clause: '<lessons> element: the owner’s standing corrections for this project’s specs',
    },
    { rule: 'they are followed', clause: 'Follow them.' },
    {
      rule: 'what they never override',
      clause:
        'A lesson never overrides the task’s description, the note, the owner’s answers, the spec template or a standing check.',
    },
    {
      rule: 'a first draft applies them everywhere',
      clause: 'On a first draft, a handoff with no <spec>, they apply to the whole spec.',
    },
  ])('AC11: the spec-writer is told $rule', ({ clause }) => {
    expect(writer).toContain(clause)
  })

  it.each([
    {
      rule: 'a redraft applies them to its own text',
      clause: 'On a redraft they apply to the text you write or change',
    },
    {
      rule: 'a breach elsewhere is listed and left',
      clause:
        'a lesson broken in text the note does not name is listed in the closing paragraph and left as it is',
    },
    {
      rule: 'unless it fails a standing check',
      clause:
        'unless that text also fails a standing check, when the scope of a redraft covers it.',
    },
  ])('AC13: $rule', ({ clause }) => {
    expect(writer).toContain(clause)
  })

  it.each([
    'When get_decision gives lessons',
    'report each breach as a finding of the kind that fits it, else risk, whose text quotes the lesson',
    'with the destination the usual meanings give it',
    'Being a lesson does not by itself make a breach a blocker',
    'a lesson never overrides the description, the note, the owner’s answers, the spec template or a standing check',
  ])('AC15: the review says %s', (clause) => {
    expect(review).toContain(clause)
  })

  it('AC15: no other paragraph of the helper uses them', () => {
    expect(paragraphs.filter((p) => /lesson/i.test(p))).toEqual([review])
  })
})
