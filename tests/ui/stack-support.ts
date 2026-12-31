import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import type { Core } from '../../scripts/run.js'

export const REPO = resolve(import.meta.dirname, '../..')
export const WINDOWS = process.platform === 'win32'
export const RUNNER_KEY = 'u'.repeat(40)
export const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.com',
}

const PLAN = {
  summary: 'One step',
  confidence: 'high',
  steps: [{ title: 'Delays', requirements: ['R1'], files: ['src/retry.ts'] }],
  checks: [{ criterion: 'AC1', how: 'read the delays' }],
}
const BUILD = [
  { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
  { commit: 'back off' },
]
const PASS = {
  tool: 'save_report',
  args: {
    summary: 'Passed',
    criteria: [{ id: 'AC1', status: 'pass', evidence: 'src/retry.ts lists 1, 2 and 4' }],
    proofs: [],
  },
}
const FAIL = {
  tool: 'save_report',
  args: {
    summary: 'Failed',
    criteria: [{ id: 'AC1', status: 'fail', evidence: 'src/retry.ts does not list 1, 2 and 4' }],
    proofs: [],
  },
}
/** A builder that asks first, then builds once answered. */
const asking = (question: string, options: { id: string; label: string; impact?: string }[]) => ({
  planner: [[{ tool: 'save_plan', args: PLAN }]],
  builder: [
    [{ tool: 'request_approval', args: { question, options, recommendation: options.at(-1)!.id } }],
    BUILD,
  ],
  verifier: [[PASS]],
})
/** What the fake helper saves, in the order its calls come. */
const SUGGEST = (args: Record<string, unknown>) => [{ tool: 'save_help_result', args }]
const EXPLAIN = [
  {
    tool: 'save_help_result',
    args: {
      asked: 'Which colour the retry banner should be.',
      matters: 'It is the first thing a customer sees when a delivery fails.',
      leads_to: 'Red is loud; blue matches the logo.',
    },
  },
]
const colours = asking('Which colour should the retry banner be?', [
  { id: 'red', label: 'red' },
  { id: 'blue', label: 'blue', impact: 'Matches the logo' },
])
/** The spec the spec-writer saves: the same that the other journeys approve. */
const DRAFTED = `## Goal
Failed deliveries back off.

## Requirements
1. R1 – Retries back off

## Acceptance criteria
- AC1 (R1): Given a failure Then it retries after 1, 2 and 4 seconds

## Open questions
`
const SAVE = { tool: 'save_spec', args: { body_md: DRAFTED } }
/** A static page that is accessible in itself: inline CSS, no script, no network. */
const PROTOTYPE_HTML = `<main style="font-family:sans-serif;max-width:100%;padding:8px">
<h1 style="font-size:1.2rem">Retry banner</h1>
<section><h2 style="font-size:1rem">Default</h2><p style="color:#222">Delivery failed. Retrying in 1 second.</p></section>
<section><h2 style="font-size:1rem">Error</h2><p style="color:#900">Giving up after 3 tries.</p></section>
</main>`
const SAVE_PROTOTYPE = {
  tool: 'save_prototype',
  args: {
    html: PROTOTYPE_HTML,
    states: ['Default', 'Error'],
    kit_gaps: ['A banner that counts down'],
  },
}
/** A spec-writer that asks a batch of two, then saves once answered. */
const drafting = {
  'spec-writer': [
    [
      {
        tool: 'request_approval',
        args: {
          kind: 'questions',
          questions: [
            {
              question: 'How many retries?',
              options: [
                { id: 'three', label: 'Three' },
                { id: 'five', label: 'Five', impact: 'Slower, but surer' },
              ],
              recommendation: 'three',
            },
            { question: 'Which errors should retry?' },
          ],
        },
      },
    ],
    [SAVE],
  ],
  planner: [[{ tool: 'save_plan', args: PLAN }]],
  builder: [BUILD],
  verifier: [[PASS]],
}
/** The title-writer's suggestions: the first, and the second a later Rephrase title brings. */
const SUGGEST_FIRST = {
  tool: 'suggest_title',
  args: {
    title: 'Back off failed webhook deliveries',
    reason: 'Names the delivery retry in src/retry.ts',
  },
}
const SUGGEST_SECOND = {
  tool: 'suggest_title',
  args: { title: 'Retry webhook deliveries with growing delays', reason: 'Names the delay list' },
}
/** The rephraser's suggestion for a description. */
const SAVE_DESCRIPTION = {
  tool: 'save_suggestion',
  args: {
    body_md:
      'Retry failed webhook deliveries with delays of 1, 2 and 4 seconds (src/retry.ts). Unsure: whether a 429 counts as a failure.',
  },
}
/** A mockup variant: a static, accessible page that no check refuses. */
const variant = (label: string, color: string) => ({
  label,
  html: `<main style="font-family:sans-serif;padding:8px"><h1 style="font-size:1.2rem;color:${color}">${label}</h1><p style="color:#222">Run limit: 3</p></main>`,
  states: ['Default', 'Error'],
  kit_gaps: label === 'Single column' ? ['A stepper with a unit label'] : [],
})
const THREE = [
  variant('Single column', '#234aa6'),
  variant('Two columns', '#1f7a4d'),
  variant('A table', '#9a6200'),
]
const SAVE_THREE = {
  tool: 'save_mockup',
  args: { kit: { plain: true }, approximates: false, variants: THREE },
}
const SAVE_TWO = {
  tool: 'save_mockup',
  args: { kit: { plain: true }, approximates: false, variants: THREE.slice(0, 2) },
}
const KITS = {
  tool: 'save_kit_suggestions',
  args: {
    kits: ['kit-one', 'kit-two', 'kit-three'].map((name) => ({
      name,
      registry: null,
      source: 'linked',
      reason: `${name} fits the stack`,
      adoption_cost: 'one package',
    })),
  },
}
export const SCRIPT = {
  // Slice 2's and slice 3's journeys pick their script by the task's title.
  byTitle: {
    // A title run reads the task's current title, so the typed variants carry the fragment too.
    'Suggest one': { 'title-writer': [[SUGGEST_FIRST]] },
    'Suggest slowly': { 'title-writer': [[{ sleep: 6_000 }, SUGGEST_FIRST]] },
    'Suggest twice': { 'title-writer': [[SUGGEST_FIRST], [SUGGEST_SECOND]] },
    'Suggest nothing': { 'title-writer': [[]] },
    // A rephrase run reads the task's title from the handoff, as a title run does.
    'Rephrase one': { rephraser: [[SAVE_DESCRIPTION]] },
    'Rephrase slowly': { rephraser: [[{ sleep: 6_000 }, SAVE_DESCRIPTION]] },
    'Rephrase nothing': { rephraser: [[]] },
    // A kits run is titled by the project's name; a draw run by the mockup's first line.
    Drafts: {
      mockup: [[{ sleep: 1_500 }, KITS]],
      helper: [
        SUGGEST({
          variant: 'plain',
          reasoning: 'No kit is adopted yet.',
          unsure: 'Whether a kit is wanted.',
        }),
      ],
    },
    'Settings screen': { mockup: [[SAVE_THREE], [{ sleep: 1_500 }, SAVE_TWO]] },
    'Silent screen': { mockup: [[{ sleep: 1_500 }], [SAVE_TWO]] },
    // A real session goes on for a while after its save: the page must wait for the run's end.
    'Filed screen': { mockup: [[SAVE_THREE, { sleep: 3_000 }]] },
    // The keyboard journey's two mockups: one that draws, one whose first round saves nothing.
    'Keyboard screen': { mockup: [[SAVE_THREE], [{ sleep: 1_500 }, SAVE_TWO]] },
    'Keyboard silent': { mockup: [[{ sleep: 1_500 }], [SAVE_TWO]] },
    'Helped screen': {
      mockup: [[SAVE_TWO, { sleep: 3_000 }]],
      helper: [
        SUGGEST({
          variant: 'file',
          reasoning: 'It matches the brief.',
          unsure: 'The kit was not read.',
        }),
      ],
    },
    'Draft a retry spec': drafting,
    // A first run that saves a prototype, then a redraft that saves none.
    'Prototype a screen': { 'spec-writer': [[SAVE, SAVE_PROTOTYPE], [SAVE]] },
    'Help with colours': {
      ...colours,
      helper: [
        SUGGEST({
          option_id: 'blue',
          text: 'Go with blue.',
          reasoning: 'Matches the logo.',
          unsure: 'Whether print differs.',
        }),
        EXPLAIN,
        SUGGEST({
          option_id: 'blue',
          text: 'Go with blue, but check print.',
          reasoning: 'Second opinion.',
          unsure: 'Whether print differs.',
        }),
      ],
    },
    'Help that fails': { ...colours, helper: [[]] },
    // Decision helps: one script per press, in order.
    'Help at Spec review': {
      helper: [
        SUGGEST({
          findings: [
            {
              kind: 'missing',
              where: 'R1',
              text: 'No retry limit',
              destination: 'blocker',
              evidence: 'R1',
            },
          ],
          unsure: 'Whether 429 counts.',
          next_step: 'redraft',
          reasoning: 'A blocker must be settled before the spec can be approved.',
        }),
        SUGGEST({
          changes: 'Retries back off.',
          requirements: 'Delays of 1, 2 and 4 seconds.',
          left_out: 'A retry limit.',
        }),
      ],
    },
    // Three findings, two with choices; a later Explain simply keeps the result, a second review replaces it.
    'Choices at Spec review': {
      helper: [
        SUGGEST({
          findings: [
            {
              kind: 'contradiction',
              where: 'R2',
              text: 'The fixtures list is ambiguous',
              destination: 'blocker',
              evidence: 'R2',
              choices: ['Refuse duplicate paths', 'Key the list by position'],
              recommended: 1,
            },
            {
              kind: 'missing',
              where: 'R3',
              text: 'No retry limit',
              destination: 'blocker',
              evidence: 'R3',
            },
            {
              kind: 'risk',
              where: 'R4',
              text: 'The fixture search is slow',
              destination: 'blocker',
              evidence: 'R4',
              choices: ['Name the fixture files', 'Drop the fixture search'],
              recommended: 0,
            },
          ],
          unsure: 'Whether 429 counts.',
          next_step: 'redraft',
          reasoning: 'A blocker must be settled before the spec can be approved.',
        }),
        SUGGEST({
          changes: 'Retries back off.',
          requirements: 'Delays of 1, 2 and 4 seconds.',
          left_out: 'A retry limit.',
        }),
        SUGGEST({
          findings: [
            {
              kind: 'missing',
              where: 'R1',
              text: 'A second look',
              destination: 'blocker',
              evidence: 'R1',
              choices: ['Add it', 'Skip it'],
              recommended: 0,
            },
          ],
          unsure: 'Nothing else.',
          next_step: 'redraft',
          reasoning: 'A blocker must be settled before the spec can be approved.',
        }),
      ],
    },
    // Not "Help at Spec review that fails": a title takes the first key it contains.
    'A spec review that fails': { helper: [[]] },
    'Help at a stop': {
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [1, 2, 3].map((n) => [
        { edit: 'src/retry.ts', content: `export const delays = [${n}]\n` },
        { commit: `attempt ${n}` },
      ]),
      verifier: [1, 2, 3].map(() => [FAIL]),
      helper: [
        SUGGEST({
          why_stopped: 'The verifier failed AC1 three times.',
          action: 'rerun_keep',
          reasoning: 'The plan was sound.',
          unsure: 'Whether the delays are right.',
        }),
        SUGGEST({
          checked_against: 'approved_spec',
          produced: 'Three commits on a branch.',
          unfinished: [{ where: 'src/retry.ts', text: 'Delays are not 1, 2, 4.' }],
          unsure: 'Whether the branch was pushed.',
        }),
      ],
    },
    // A help that succeeds at each decision, whose buttons are read before and after.
    'Buttons at Spec review': {
      helper: [
        SUGGEST({
          findings: [],
          unsure: 'Nothing.',
          next_step: 'approve',
          reasoning: 'No finding stands in the way of approval.',
        }),
      ],
    },
    'Buttons at a stop': {
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [1, 2, 3].map((n) => [
        { edit: 'src/retry.ts', content: `export const delays = [${n}]\n` },
        { commit: `attempt ${n}` },
      ]),
      verifier: [1, 2, 3].map(() => [FAIL]),
      helper: [
        SUGGEST({
          why_stopped: 'The verifier failed AC1 three times.',
          action: 'rerun_again',
          reasoning: 'The plan missed the delays.',
          unsure: 'Whether the spec is clear.',
        }),
      ],
    },
    'Buttons at a block': {
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [BUILD],
      verifier: [[PASS]],
      helper: [
        SUGGEST({
          why_stopped: 'The remote refused the push.',
          action: 'cancel',
          reasoning: 'The remote refuses every push.',
          unsure: 'Whether the remote will change.',
        }),
      ],
    },
    'Help with a batch': {
      ...drafting,
      helper: [
        SUGGEST({
          text: 'Only server errors.',
          reasoning: 'Client errors will not change on retry.',
          unsure: 'Whether 429 counts.',
        }),
        SUGGEST({
          option_id: 'five',
          text: 'Five, to be safe.',
          reasoning: 'Deliveries are cheap.',
          unsure: 'The load on the receiver.',
        }),
      ],
    },
    'Help with a whole batch': {
      ...drafting,
      // The sleep holds the help in flight long enough for the journey to see every button busy.
      helper: [
        [
          { sleep: 3_000 },
          ...SUGGEST({
            answers: [
              {
                question_id: 'q1',
                option_id: 'five',
                reasoning: 'Deliveries are cheap.',
                unsure: 'The load on the receiver.',
              },
              {
                question_id: 'q2',
                text: 'Only server errors.',
                reasoning: 'Client errors will not change on retry.',
                unsure: 'Whether 429 counts.',
              },
            ],
          }),
        ],
      ],
    },
    'Answer by keyboard': drafting,
    'Redraft a spec': { 'spec-writer': [[SAVE]] },
    'Ask about colours': asking('Which colour should the retry banner be?', [
      { id: 'red', label: 'red' },
      { id: 'blue', label: 'blue', impact: 'Matches the logo' },
    ]),
    'Ask about sizes': asking('Which size should the retry banner be?', [
      { id: 'small', label: 'small' },
      { id: 'large', label: 'large', impact: 'Readable at a glance' },
    ]),
    'Stop after the plan': {
      planner: [[{ tool: 'save_plan', args: { ...PLAN, confidence: 'medium' } }]],
      builder: [BUILD],
      verifier: [
        [
          {
            tool: 'save_report',
            args: {
              ...PASS.args,
              notes: [
                {
                  note: 'plan',
                  point: 'Keep tests in tests/unit/.',
                  status: 'kept',
                  evidence: 'the branch keeps its tests under tests/unit/',
                },
              ],
            },
          },
        ],
      ],
    },
    // A confident plan whose builds are never verified: the run fails with an accepted plan.
    'Fail after a confident plan': {
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [1, 2, 3].map((n) => [
        { edit: 'src/retry.ts', content: `export const delays = [${n}]\n` },
        { commit: `attempt ${n}` },
      ]),
      verifier: [1, 2, 3].map(() => [FAIL]),
    },
    // Two medium-confidence plans: the owner asks for changes in words after clearing Approve plan.
    'Clear choice at the plan gate': {
      planner: [
        [{ tool: 'save_plan', args: { ...PLAN, confidence: 'medium' } }],
        [{ tool: 'save_plan', args: { ...PLAN, confidence: 'medium' } }],
      ],
      builder: [BUILD],
      verifier: [[PASS]],
    },
    // Cancelled at the plan gate: a plan the owner never approved, so nothing to keep.
    'Cancel at the plan gate': {
      planner: [[{ tool: 'save_plan', args: { ...PLAN, confidence: 'medium' } }]],
      builder: [BUILD],
      verifier: [[PASS]],
    },
    // A spec with an owner check: the verifier passes AC1 and leaves AC2 to the owner.
    'Hand check at the PR': {
      planner: [
        [
          {
            tool: 'save_plan',
            args: {
              ...PLAN,
              checks: [
                { criterion: 'AC1', how: 'read the delays' },
                { criterion: 'AC2', how: 'the owner reads the banner in a browser' },
              ],
            },
          },
        ],
      ],
      builder: [BUILD],
      verifier: [
        [
          {
            tool: 'save_report',
            args: {
              summary: 'One is yours',
              proofs: [],
              criteria: [
                { id: 'AC1', status: 'pass', evidence: 'src/retry.ts lists 1, 2 and 4' },
                { id: 'AC2', status: 'owner', evidence: 'the banner is not in the diff to run' },
              ],
            },
          },
        ],
      ],
    },
    // The owner drops AC2 in words at the plan gate; the revised plan quotes it, and the
    // verifier gives AC2 `withdrawn`.
    'Withdraw a criterion': {
      planner: [
        [
          {
            tool: 'save_plan',
            args: {
              ...PLAN,
              confidence: 'medium',
              checks: [
                { criterion: 'AC1', how: 'read the delays' },
                { criterion: 'AC2', how: 'read the banner' },
              ],
            },
          },
        ],
        [
          {
            tool: 'save_plan',
            args: {
              ...PLAN,
              confidence: 'medium',
              withdrawn: [{ criterion: 'AC2', answer: 'Drop AC2: the banner is gone.' }],
            },
          },
        ],
      ],
      builder: [BUILD],
      verifier: [
        [
          {
            tool: 'save_report',
            args: {
              summary: 'One is withdrawn',
              proofs: [],
              criteria: [
                { id: 'AC1', status: 'pass', evidence: 'src/retry.ts lists 1, 2 and 4' },
                {
                  id: 'AC2',
                  status: 'withdrawn',
                  evidence: 'the owner’s answer drops the banner',
                },
              ],
            },
          },
        ],
      ],
    },
    'Planner dies': { planner: [[{ exit: 1 }]] },
    'Push fails once': {
      planner: [[{ tool: 'save_plan', args: PLAN }]],
      builder: [BUILD],
      verifier: [[PASS]],
    },
  },
  planner: [[{ tool: 'save_plan', args: PLAN }]],
  builder: [
    [
      { edit: 'src/retry.ts', content: 'export const delays = [1, 2, 4]\n' },
      { commit: 'back off' },
    ],
  ],
  verifier: [
    [
      {
        tool: 'save_report',
        args: {
          summary: 'Passed',
          proofs: [],
          criteria: [{ id: 'AC1', status: 'pass', evidence: 'src/retry.ts lists 1, 2 and 4' }],
        },
      },
    ],
  ],
}

/**
 * The environment of a spawned board process, reaching no real GitHub credential: no token, a git
 * with no system or user configuration to name a helper, and a gh with no login.
 */
export function isolated(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env }
  const tokens = ['BOARD_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']
  for (const name of Object.keys(copy)) if (tokens.includes(name.toUpperCase())) delete copy[name]
  const home = join(root, 'git-home')
  mkdirSync(home, { recursive: true })
  const gitconfig = join(home, 'gitconfig')
  writeFileSync(gitconfig, '')
  return {
    ...copy,
    ...GIT_IDENTITY,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitconfig,
    GH_CONFIG_DIR: home,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
  }
}

const git = (args: string[], cwd?: string) =>
  execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_IDENTITY } })

/** A target repository: `origin` is a local bare remote, `github` only satisfies registration. */
export function targetRepository(root: string, name: string): string {
  const remote = join(root, `${name}.git`)
  const repo = join(root, name)
  git(['init', '-q', '--bare', '-b', 'main', remote])
  git(['clone', '-q', '-c', 'core.autocrlf=false', remote, repo])
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src/retry.ts'), 'export const delays = []\n')
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', 'initial'], repo)
  git(['push', '-q', 'origin', 'HEAD:main'], repo)
  git(['remote', 'add', 'github', `git@github.com:owner/${name}.git`], repo)
  return repo
}

/** The folder `GIT_CLONE_BASE` names, holding a bare `owner/kept.git` with a commit on `main`. */
export function cloneBase(root: string): string {
  const base = join(root, 'clones')
  const remote = join(base, 'owner', 'kept.git')
  mkdirSync(join(base, 'owner'), { recursive: true })
  git(['init', '-q', '--bare', '-b', 'main', remote])
  const work = join(root, 'kept-work')
  git(['clone', '-q', remote, work])
  writeFileSync(join(work, 'README.md'), 'kept\n')
  git(['add', '-A'], work)
  git(['commit', '-q', '-m', 'initial'], work)
  git(['push', '-q', 'origin', 'HEAD:main'], work)
  return base
}

/** The model the recorded stream names, priced with fixture numbers so the Cost tab has dollars. */
export function fixtureModels(): string[] {
  // The planner's, builder's and verifier's streams, and the spec-writer's.
  const models = ['plain', 'spec-plain'].flatMap((fixture) => {
    const lines = readFileSync(join(REPO, `runner/tests/fixtures/stream/${fixture}.ndjson`), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
    const result = lines
      .map((l) => JSON.parse(l) as { type: string; modelUsage?: Record<string, unknown> })
      .filter((l) => l.type === 'result')
      .at(-1)
    return Object.keys(result?.modelUsage ?? {})
  })
  return [...new Set(models)]
}

/** A port the OS has just handed out, so a process holding a fixed one cannot break the run. */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => resolvePort(port))
    })
  })
}

export async function waitForHealth(port: number): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 250))
  }
  throw new Error('The server never answered /api/health')
}

/** Runs `npm` or `npx` as `./run` starts them: through cmd.exe and their `.cmd` on Windows. */
export async function runTool(name: 'npm' | 'npx', args: string[], env: NodeJS.ProcessEnv) {
  // Typed by what `./run` uses of charter's core.
  const specifier: string = 'charter/core/lib'
  const core: Pick<Core, 'startOf'> = await import(specifier)
  const start = core.startOf(name, args)
  if (start === null) throw new Error(`${name} was not found`)
  return spawnSync(start.file, start.args, {
    cwd: REPO,
    env,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: start.viaCmd,
  })
}

export function labelled(child: ChildProcess, label: string): ChildProcess {
  child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`[${label}] ${chunk}`))
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[${label}] ${chunk}`))
  return child
}

/** What a journey reads of its worker's stack. */
export interface Runtime {
  baseURL: string
  repoPath: string
  opsPath: string
  askPath: string
  flakyPath: string
  /** A target whose remote refuses every push. */
  stuckPath: string
  draftPath: string
  /** The repository of the token journey's project. */
  tokenPath: string
  /** The repository of the attach journey's project. */
  attachPath: string
  /** The repository of the project whose planner ends without a result. */
  mutePath: string
  /** The server's database, for a journey that seeds a card. */
  databaseUrl: string
  /** The fake GitHub the server and the runner are pointed at. */
  githubURL: string
  /** The server's board home, where a kept clone is made under `repos/<KEY>`. */
  keptHome: string
  /** The second server, in `hosted` mode on a database of its own. */
  hosted: HostedRuntime
}

export interface HostedRuntime {
  baseURL: string
  key: string
  first: { email: string; password: string }
  second: { email: string; password: string }
  /** A plain member of the hosted project, with no password to change. */
  third: { email: string; password: string }
  /** The owner of a project of their own, who already chose their password; only the invite journey uses it. */
  owner: { email: string; password: string; key: string; name: string }
}

/** What the worker's fixtures have started, set by `fixtures.ts` and read by `runtime()`. */
export const published: { stack?: Omit<Runtime, 'hosted'>; hosted?: HostedRuntime } = {}

/** The variable that carries the run's PostgreSQL to the workers, each of which makes its own databases on it. */
export const DATABASE_URL_VARIABLE = 'UI_TEST_DATABASE_URL'
