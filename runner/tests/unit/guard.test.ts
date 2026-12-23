import { canonicalPath, foldsCase, pathOf } from '@board/platform'
import { describe, expect, it } from 'vitest'
import { formatViolations } from '../../src/files-gate.js'
import { HELP_TOOLS, allowOutput, decide, denyOutput } from '../../src/hooks/guard.js'
import { PHASES } from '../../src/phases/agents.js'

const CWD = '/work/run-1'
const identity = (path: string): string | null => path
const ctx = (
  phase = 'build',
  allowedFiles: string[] | null = ['src/retry.ts', 'src/retry.test.ts'],
  paused = false,
) => ({
  phase,
  allowedFiles,
  paused,
  cwd: CWD,
  worktree: CWD,
  canonical: identity,
  exists: (path: string) => path !== '/work/run-1/db/migrations/002_new.ts',
  platform: 'linux' as const,
})
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
const edit = (file_path: string, tool_name = 'Edit') => ({ tool_name, tool_input: { file_path } })

describe('the guard, on Linux', () => {
  // AC14: the PowerShell tool is turned off for every process; were it there, its commands would
  // pass every rule written for Bash.
  it.each(['spec', 'plan', 'build', 'verify', 'help', 'title', 'rephrase'])(
    'AC14: refuses PowerShell in %s',
    (phase) => {
      const verdict = decide(
        { tool_name: 'PowerShell', tool_input: { command: 'Get-ChildItem' } },
        ctx(phase),
      )
      expect(verdict).toEqual({
        allow: false,
        reason: 'Only Bash runs commands in a run; the PowerShell tool is not allowed.',
      })
    },
  )

  it.each([
    'git commit --no-verify -m "x"',
    'git commit -n -m "x"',
    'git commit -anm "x"',
    'git -c core.hooksPath=/dev/null commit -m "x"',
    'git -c core.HooksPath=x commit -m "x"',
    'git add . && git commit -m "x" --no-verify',
  ])('denies skipping the commit-msg hook: %s', (command) => {
    const verdict = decide(bash(command), ctx())
    expect(verdict.allow).toBe(false)
    expect(!verdict.allow && verdict.reason).toContain('commit-msg hook')
  })

  it.each([
    'git commit -m "add -n flag"',
    'git commit -m "docs: explain --no-verify"',
    'git commit -m "set core.hooksPath"',
    'git commit -am "x"',
    'git log -n 3',
  ])('allows the commit %s', (command) => {
    expect(decide(bash(command), ctx())).toEqual({ allow: true })
  })

  it.each([
    'npm test',
    'git status',
    'git commit -m "x"',
    'rm src/old.ts',
    'cat README.md',
    'grep -r environment src',
    'cat .env.example',
    'echo A=1 >> .env.example',
    "sed -i 's/a/b/' ./.env.example",
    'cp .env.example /tmp/x',
  ])('allows the command %s', (command) => {
    expect(decide(bash(command), ctx())).toEqual({ allow: true })
  })

  it.each([
    ['rm -rf build', /rm -rf/],
    ['rm -fr build', /rm -rf/],
    ['rm -r -f build', /rm -rf/],
    ['rm --recursive --force build', /rm -rf/],
    ['git push origin HEAD', /push/],
    ['git push --force', /push/],
    ['cd x && git reset --hard HEAD~1', /reset --hard/],
    ['cat .env', /\.env/],
    ['cp .env.local /tmp/x', /\.env/],
    ['cp .env.production x', /\.env/],
    ['cat .env.example.bak', /\.env/],
    ['cat .env.example .env', /\.env/],
  ])('denies the command %s', (command, reason) => {
    const verdict = decide(bash(command), ctx())
    expect(verdict.allow).toBe(false)
    if (!verdict.allow) expect(verdict.reason).toMatch(reason)
  })

  it.each([
    ['a planned file, relative', edit('src/retry.ts'), true],
    ['a planned file, absolute', edit('/work/run-1/src/retry.ts'), true],
    ['an unplanned file in Build', edit('src/other.ts'), false],
    ['an unplanned file in Plan', { ...edit('src/other.ts') }, true],
    ['a path outside the worktree', edit('/etc/hosts'), false],
    ['a path escaping with ..', edit('src/../../escape.ts'), false],
    ['an env file', edit('.env'), false],
    ['a nested env file', edit('config/.env.production'), false],
    ['a new migration', edit('db/migrations/002_new.ts', 'Write'), false],
    ['an existing migration, edited', edit('db/migrations/001_initial.ts'), false],
  ])('%s', (name, input, allowed) => {
    const phase = name.includes('in Plan') ? 'plan' : 'build'
    const planFiles = name.includes('migration')
      ? ['db/migrations/002_new.ts', 'db/migrations/001_initial.ts']
      : undefined
    expect(
      decide(input, ctx(phase, planFiles ?? ['src/retry.ts', 'src/retry.test.ts'])).allow,
    ).toBe(allowed)
  })

  describe('migrations', () => {
    const NEW = 'server/src/db/migrations/004_x.ts'
    const OLD = 'server/src/db/migrations/001_initial.ts'
    const INDEX = 'server/src/db/migrations/index.ts'
    const mctx = (
      phase: string,
      allowed: string[],
      approved: { path: string; content: string }[] = [],
    ) => ({
      phase,
      allowedFiles: allowed,
      approvedMigrations: approved,
      paused: false,
      cwd: CWD,
      worktree: CWD,
      canonical: identity,
      exists: (path: string) => !path.endsWith('004_x.ts'),
      platform: 'linux' as const,
    })
    const reason = (verdict: ReturnType<typeof decide>) => (verdict.allow ? '' : verdict.reason)

    it('refuses a new migration the plan lists, naming the request', () => {
      const verdict = decide(edit(NEW, 'Write'), mctx('build', [NEW]))
      expect(verdict.allow).toBe(false)
      expect(reason(verdict)).toContain('request_approval')
      expect(reason(verdict)).toContain('kind migration')
    })
    it.each(['Edit', 'MultiEdit', 'Write'])('refuses %s of an existing migration', (tool) => {
      const verdict = decide(edit(OLD, tool), mctx('build', [OLD]))
      expect(verdict.allow).toBe(false)
      expect(reason(verdict)).toContain('kind migration')
    })
    it('treats the registry by the plan alone', () => {
      expect(decide(edit(INDEX), mctx('build', [INDEX]))).toEqual({ allow: true })
      expect(reason(decide(edit(INDEX), mctx('build', [])))).toContain('out_of_plan')
    })
    const APPROVED = 'export const a = (x: number) => x < 2 && x > 0\n'
    const write = (path: string, content: string) => ({
      tool_name: 'Write',
      tool_input: { file_path: path, content },
    })
    const approvedNew = [{ path: NEW, content: APPROVED }]
    it.each([
      ['the approved text', APPROVED],
      [
        'the approved text with CRLF and no final newline',
        APPROVED.replace(/\n$/, '').replace(/\n/g, '\r\n'),
      ],
    ])('lets a Write of %s through', (_name, content) => {
      expect(decide(write(NEW, content), mctx('build', [], approvedNew))).toEqual({ allow: true })
    })
    it('refuses a Write that differs in one character, with the approved text fenced', () => {
      const verdict = decide(
        write(NEW, APPROVED.replace('x < 2', 'x < 3')),
        mctx('build', [], approvedNew),
      )
      expect(verdict.allow).toBe(false)
      expect(reason(verdict)).toContain(NEW)
      expect(reason(verdict)).toContain('differs from the version the owner approved')
      expect(reason(verdict)).toContain('kind migration')
      expect(reason(verdict)).toContain(`\`\`\`\n${APPROVED}\`\`\``)
    })
    it.each(['Edit', 'MultiEdit', 'NotebookEdit'])(
      'refuses %s of an approved migration',
      (tool) => {
        const verdict = decide(edit(NEW, tool), mctx('build', [], approvedNew))
        expect(verdict.allow).toBe(false)
        expect(reason(verdict)).toContain('one Write of the approved content')
      },
    )
    it('leaves an approved migration alone in Verify', () => {
      expect(decide(edit(NEW, 'Edit'), mctx('verify', [], approvedNew))).toEqual({ allow: true })
    })
    it('tells the builder to format the file and to write it with a single Write', () => {
      const text = reason(decide(edit(NEW, 'Write'), mctx('build', [NEW])))
      expect(text).toContain("format the file as the project's formatter would")
      expect(text).toContain('npx prettier --stdin-filepath')
      expect(text).toContain('single Write')
      expect(text).toContain('exactly as it will be written')
    })
    it('refuses to create a migration outside Build', () => {
      expect(decide(edit(NEW, 'Write'), mctx('plan', [NEW])).allow).toBe(false)
    })

    describe('order', () => {
      const DIR = 'server/src/db/migrations'
      const early = `${DIR}/004_helps.ts`
      const later = `${DIR}/007_helps.ts`
      const existing = `${DIR}/005_plan_kept_from.ts`
      const octx = (allowed: string[], approved: { path: string; content: string }[] = []) => ({
        phase: 'build',
        allowedFiles: allowed,
        approvedMigrations: approved,
        paused: false,
        cwd: CWD,
        worktree: CWD,
        canonical: identity,
        exists: (path: string) => path.endsWith('005_plan_kept_from.ts'),
        platform: 'linux' as const,
        migrationSiblings: (dir: string) =>
          dir === DIR
            ? ['004_setup_command.ts', '005_plan_kept_from.ts', '006_project_links.ts']
            : [],
      })
      it('denies a new migration that sorts too early, even when the plan lists it', () => {
        const verdict = decide(edit(early, 'Write'), octx([early]))
        expect(verdict.allow).toBe(false)
        expect(reason(verdict)).toContain('004_helps.ts')
        expect(reason(verdict)).toContain('name order')
        expect(reason(verdict)).toContain('006_project_links')
        expect(reason(verdict)).not.toContain('request_approval')
      })
      it('keeps the request text for a new migration in order', () => {
        const verdict = decide(edit(later, 'Write'), octx([later]))
        expect(reason(verdict)).toContain('creating the migration')
        expect(reason(verdict)).toContain('kind migration')
      })
      it('does not check the order of an existing migration', () => {
        const verdict = decide(edit(existing), octx([existing]))
        expect(reason(verdict)).toContain('changing the migration')
        expect(reason(verdict)).not.toContain('name order')
      })
      it('does not check a migration the owner allowed', () => {
        expect(
          decide(
            { tool_name: 'Write', tool_input: { file_path: early, content: 'x\n' } },
            octx([], [{ path: early, content: 'x\n' }]),
          ),
        ).toEqual({ allow: true })
      })
      it('does not look for siblings of a path that is no migration', () => {
        const verdict = decide(edit('src/a.ts', 'Write'), {
          ...octx(['src/a.ts']),
          migrationSiblings: () => {
            throw new Error('listed')
          },
        })
        expect(verdict).toEqual({ allow: true })
      })
    })
  })

  // Slice 3 spec §10: a command or agent left in the background is lost when the turn ends.
  const BACKGROUND =
    'Run it in the foreground: a command or agent left running in the background is lost when your turn ends. Give a long command a timeout instead.'
  it.each<[string, { tool_name: string; tool_input: Record<string, unknown> }, boolean]>([
    [
      'a command sent to the background',
      { tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: true } },
      false,
    ],
    [
      'an agent sent to the background',
      { tool_name: 'Agent', tool_input: { prompt: 'find it', run_in_background: true } },
      false,
    ],
    [
      'a command kept in the foreground',
      { tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: false } },
      true,
    ],
    [
      'an agent kept in the foreground',
      { tool_name: 'Agent', tool_input: { prompt: 'find it', run_in_background: false } },
      true,
    ],
    ['a command that does not say', bash('npm test'), true],
    [
      'another tool carrying the key',
      { tool_name: 'Read', tool_input: { file_path: 'src/retry.ts', run_in_background: true } },
      true,
    ],
  ])('%s', (_name, input, allowed) => {
    expect(decide(input, ctx())).toEqual(
      allowed ? { allow: true } : { allow: false, reason: BACKGROUND },
    )
  })

  // Slice 2 spec §5: the builder asks rather than working around the plan.
  it('tells the builder how to ask for a file the plan does not list', () => {
    expect(decide(edit('src/other.ts'), ctx())).toEqual({
      allow: false,
      reason:
        '`src/other.ts` is not in the plan. If the work needs it, call request_approval with kind out_of_plan, the files, and why. Then end your turn.',
    })
  })

  it('allows a file the owner allowed, though the plan does not list it', () => {
    expect(decide(edit('src/http.ts'), ctx('build', ['src/retry.ts', 'src/http.ts'])).allow).toBe(
      true,
    )
  })

  // Slice 2 spec §6: once the run is paused, nothing the agent does may change anything.
  it.each([
    ['Read', { tool_name: 'Read', tool_input: { file_path: 'src/retry.ts' } }],
    ['Bash', bash('npm test')],
    ['a planned edit', edit('src/retry.ts')],
    ['a board tool', { tool_name: 'mcp__board__log_step', tool_input: { summary: 'x' } }],
  ])('refuses %s once the run is paused', (_name, input) => {
    expect(decide(input, ctx('build', ['src/retry.ts'], true))).toEqual({
      allow: false,
      reason: 'The run is paused; end your turn.',
    })
  })

  it('denies with the JSON Claude Code reads', () => {
    expect(JSON.parse(denyOutput('because'))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'because',
      },
    })
  })
})

// A linked project's checkout is read-only, and its working copy is not the run's to touch.
describe('the guard and linked projects, on Linux', () => {
  const ZLC = { key: 'ZLC', repo_path: '/repos/zellige', path: '/home/worktrees/run-1-linked/ZLC' }
  const linkedCtx = (phase = 'build') => ({ ...ctx(phase), linked: [ZLC] })
  const read = (tool_name: string, file_path: string) => ({
    tool_name,
    tool_input: tool_name === 'Read' ? { file_path } : { path: file_path },
  })
  const reasonOf = (verdict: ReturnType<typeof decide>) => (verdict.allow ? '' : verdict.reason)

  it.each(['spec', 'plan', 'build', 'verify'])(
    'AC15: refuses Edit and Write in the checkout and in the repo_path in %s, naming the project',
    (phase) => {
      for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
        for (const file of [`${ZLC.path}/src/a.ts`, '/repos/zellige/src/a.ts']) {
          const verdict = decide(edit(file, tool), linkedCtx(phase))
          expect(verdict.allow).toBe(false)
          expect(reasonOf(verdict)).toContain('ZLC')
          expect(reasonOf(verdict)).toContain('read-only')
        }
    },
  )

  it.each(['Read', 'Grep', 'Glob'])('AC16: allows %s in the checkout', (tool) => {
    expect(decide(read(tool, `${ZLC.path}/src`), linkedCtx())).toEqual({ allow: true })
  })

  it.each(['Read', 'Grep', 'Glob'])(
    'AC16: refuses %s in the repo_path, pointing to the checkout',
    (tool) => {
      const verdict = decide(read(tool, '/repos/zellige/src'), linkedCtx())
      expect(verdict.allow).toBe(false)
      expect(reasonOf(verdict)).toContain(ZLC.path)
    },
  )

  it('AC16: leaves a read of another path alone', () => {
    expect(decide(read('Read', '/repos/zellige-other/x'), linkedCtx())).toEqual({ allow: true })
    expect(decide(read('Grep', 'src'), linkedCtx())).toEqual({ allow: true })
  })

  it.each([
    'git -C /repos/zellige log',
    'cat /repos/zellige/package.json',
    'cd /repos/zellige && ls',
  ])('AC17: refuses the Bash command %s, pointing to the checkout', (command) => {
    const verdict = decide(bash(command), linkedCtx())
    expect(verdict.allow).toBe(false)
    expect(reasonOf(verdict)).toContain(ZLC.path)
  })

  it.each([`grep -r Button ${ZLC.path}`, 'cat /repos/zellige-other/x', 'git log'])(
    'AC17: allows the Bash command %s',
    (command) => {
      expect(decide(bash(command), linkedCtx())).toEqual({ allow: true })
    },
  )

  it('AC17: still refuses an Edit outside the worktree that is not a linked path', () => {
    const verdict = decide(edit('/etc/hosts'), linkedCtx())
    expect(reasonOf(verdict)).toContain('outside the worktree')
  })

  it('does nothing different for a run without links', () => {
    expect(decide(bash('cat /repos/zellige/package.json'), ctx())).toEqual({ allow: true })
    expect(decide(read('Read', '/repos/zellige/a'), ctx())).toEqual({ allow: true })
  })
})

// AC7–AC13: the worktree, the tool's directory and the canonical form are three separate things.
describe('the guard and the worktree, on Linux', () => {
  const reasonOf = (verdict: ReturnType<typeof decide>) => (verdict.allow ? '' : verdict.reason)
  const under = (from: string, to: string) => (p: string) =>
    p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p
  const wctx = (over: {
    cwd?: string
    allowedFiles?: string[]
    canonical?: (path: string) => string | null
    linked?: { key: string; repo_path: string; path: string }[]
    migrationSiblings?: (directory: string) => string[]
  }) => ({
    phase: 'build',
    allowedFiles: over.allowedFiles ?? ['runner/a.ts'],
    paused: false,
    worktree: '/w',
    cwd: over.cwd ?? '/w/runner',
    canonical: over.canonical ?? identity,
    exists: () => false,
    platform: 'linux' as const,
    ...(over.linked === undefined ? {} : { linked: over.linked }),
    ...(over.migrationSiblings === undefined ? {} : { migrationSiblings: over.migrationSiblings }),
  })

  interface Row {
    name: string
    cwd: string
    canonical: (path: string) => string | null
    allowedFiles: string[]
    path: string
    refusal: string | null
  }
  const PLAN = ['runner/tests/unit/x.ts', 'docs/architecture.md']
  const A = ['runner/a.ts']
  const toW = under('/link', '/w')
  const ROWS: Row[] = [
    {
      name: 'AC7 absolute planned',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: PLAN,
      path: '/w/runner/tests/unit/x.ts',
      refusal: null,
    },
    {
      name: 'AC7 relative to cwd',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: PLAN,
      path: 'tests/unit/x.ts',
      refusal: null,
    },
    {
      name: 'AC7 planned outside cwd',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: PLAN,
      path: '/w/docs/architecture.md',
      refusal: null,
    },
    {
      name: 'AC8 absolute unplanned',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: A,
      path: '/w/runner/b.ts',
      refusal: 'runner/b.ts',
    },
    {
      name: 'AC8 relative unplanned',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: A,
      path: 'b.ts',
      refusal: 'runner/b.ts',
    },
    {
      name: 'AC8 absolute outside',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: A,
      path: '/elsewhere/a.ts',
      refusal: 'outside the worktree',
    },
    {
      name: 'AC8 relative outside',
      cwd: '/w/runner',
      canonical: identity,
      allowedFiles: A,
      path: '../../elsewhere/a.ts',
      refusal: 'outside the worktree',
    },
    {
      name: 'AC9 link absolute planned',
      cwd: '/link/runner',
      canonical: toW,
      allowedFiles: A,
      path: '/link/runner/a.ts',
      refusal: null,
    },
    {
      name: 'AC9 link relative planned',
      cwd: '/link/runner',
      canonical: toW,
      allowedFiles: A,
      path: 'a.ts',
      refusal: null,
    },
    {
      name: 'AC9 link unplanned',
      cwd: '/link/runner',
      canonical: toW,
      allowedFiles: A,
      path: '/link/runner/b.ts',
      refusal: 'runner/b.ts',
    },
  ]
  it.each(ROWS)('$name', (row) => {
    const verdict = decide(
      edit(row.path),
      wctx({ cwd: row.cwd, canonical: row.canonical, allowedFiles: row.allowedFiles }),
    )
    if (row.refusal === null) expect(verdict).toEqual({ allow: true })
    else expect(reasonOf(verdict)).toContain(row.refusal)
  })

  it('AC10: refuses a path with no canonical form, naming it as given', () => {
    const verdict = decide(edit('/w/runner/a.ts'), wctx({ canonical: () => null }))
    expect(verdict.allow).toBe(false)
    expect(reasonOf(verdict)).toContain('/w/runner/a.ts')
  })

  it.each([
    { name: 'AC11 named secrets file', path: '/w/' + '.env', canonical: identity },
    { name: 'AC11 canonical secrets file', path: '/w/notes.txt', canonical: () => '/w/' + '.env' },
  ])('$name is refused with the secrets reason', (row) => {
    const verdict = decide(
      edit(row.path),
      wctx({ allowedFiles: ['.env', 'notes.txt'], canonical: row.canonical }),
    )
    expect(reasonOf(verdict)).toContain('files hold secrets')
  })

  it('AC12: a linked checkout reached by a relative path from a subdirectory is read-only', () => {
    const linked = [{ key: 'ZLC', repo_path: '/repos/zlc', path: '/w/linked/ZLC' }]
    const verdict = decide(edit('../linked/ZLC/x.ts'), wctx({ linked }))
    expect(reasonOf(verdict)).toContain('read-only')
  })

  it('AC13: lists the siblings of a migration from the worktree root', () => {
    const asked: string[] = []
    const verdict = decide(
      edit('migrations/0002_x.ts', 'Write'),
      wctx({
        allowedFiles: ['runner/migrations/0002_x.ts'],
        migrationSiblings: (directory) => {
          asked.push(directory)
          return []
        },
      }),
    )
    expect(asked).toEqual(['runner/migrations'])
    expect(reasonOf(verdict)).toContain('runner/migrations/0002_x.ts')
  })
})

describe('the guard and a / entry in the allowed list', () => {
  const SHOTS = 'tests/ui/__screenshots__/webkit/'
  interface Row {
    name: string
    allowedFiles: string[]
    path: string
    refusal: string | null
  }
  const ROWS: Row[] = [
    {
      name: 'a file under the directory',
      allowedFiles: [SHOTS],
      path: `${SHOTS}a-kit-1.png`,
      refusal: null,
    },
    { name: 'a nested file', allowedFiles: [SHOTS], path: `${SHOTS}nested/b.png`, refusal: null },
    {
      name: 'a sibling with the same start',
      allowedFiles: [SHOTS],
      path: 'tests/ui/__screenshots__/webkit-old/c.png',
      refusal: 'is not in the plan',
    },
    {
      name: 'a path under an exact entry',
      allowedFiles: ['src/a.ts'],
      path: 'src/a.ts/x',
      refusal: 'is not in the plan',
    },
    {
      name: 'a migration under a covered directory',
      allowedFiles: ['server/src/db/'],
      path: 'server/src/db/migrations/0042_x.ts',
      refusal: "needs the owner's approval",
    },
    {
      name: 'a secrets file in a covered directory',
      allowedFiles: ['config/'],
      path: 'config/' + '.env',
      refusal: 'files hold secrets',
    },
  ]
  it.each(ROWS)('$name', (row) => {
    const verdict = decide(edit(`/w/${row.path}`, 'Write'), {
      phase: 'build',
      allowedFiles: row.allowedFiles,
      paused: false,
      worktree: '/w',
      cwd: '/w',
      canonical: identity,
      exists: () => false,
      platform: 'linux',
    })
    if (row.refusal === null) expect(verdict).toEqual({ allow: true })
    else expect(verdict.allow ? '' : verdict.reason).toContain(row.refusal)
  })
})

describe('the guard and the .env.example template', () => {
  const SECRETS = '.env files hold secrets and are off limits'
  type Input = { tool_name: string; tool_input: Record<string, unknown> }
  const decideIn = (
    input: Input,
    allowedFiles: string[],
    canonical: (path: string) => string | null = identity,
  ) =>
    decide(input, {
      phase: 'build',
      allowedFiles,
      paused: false,
      worktree: '/w',
      cwd: '/w',
      canonical,
      exists: () => false,
      platform: 'linux',
    })
  const notebook = (path: string): Input => ({
    tool_name: 'NotebookEdit',
    tool_input: { notebook_path: path },
  })
  const TOOLS: [string, (path: string) => Input][] = [
    ['Edit', (p) => edit(p, 'Edit')],
    ['Write', (p) => edit(p, 'Write')],
    ['MultiEdit', (p) => edit(p, 'MultiEdit')],
    ['NotebookEdit', notebook],
  ]
  const LISTED = ['.env.example', 'sub/.env.example']
  const reasonIn = (verdict: ReturnType<typeof decide>) => (verdict.allow ? '' : verdict.reason)

  describe.each(TOOLS)('%s', (_tool, make) => {
    it.each(['/w/.env.example', '/w/sub/.env.example'])('allows %s', (path) => {
      expect(decideIn(make(path), LISTED)).toEqual({ allow: true })
    })
  })

  it.each([
    '/w/.env',
    '/w/.env.local',
    '/w/config/.env.production',
    '/w/.env.example.bak',
    '/w/.env.examples',
  ])('refuses %s', (path) => {
    const verdict = decideIn(edit(path), [...LISTED, path.slice(3)])
    expect(reasonIn(verdict)).toBe(SECRETS)
  })

  it.each([
    { name: 'a plain name onto the secrets file', path: '/w/notes.txt', to: '/w/.env' },
    { name: 'the template onto the secrets file', path: '/w/.env.example', to: '/w/.env' },
    { name: 'the template onto a local one', path: '/w/.env.example', to: '/w/.env.local' },
  ])('refuses a symlink: $name', (row) => {
    const verdict = decideIn(edit(row.path), [...LISTED, 'notes.txt'], () => row.to)
    expect(reasonIn(verdict)).toBe(SECRETS)
  })

  it('refuses the template under a / entry as not in the plan', () => {
    const verdict = decideIn(edit('/w/config/.env.example'), ['config/'])
    expect(reasonIn(verdict)).toContain('is not in the plan')
  })
})

describe('the guard for a helper, on Linux', () => {
  const help = () => ({ ...ctx('help', null) })
  it.each([
    ['Write', { file_path: 'src/a.ts' }],
    ['Edit', { file_path: 'src/a.ts' }],
    ['Bash', { command: 'ls' }],
    ['mcp__board__request_approval', { question: 'x' }],
    ['mcp__board__save_plan', {}],
  ])('refuses %s', (tool_name, tool_input) => {
    expect(decide({ tool_name, tool_input }, help()).allow).toBe(false)
  })

  it.each([
    ['Read', { file_path: 'src/a.ts' }],
    ['Grep', { pattern: 'x' }],
    ['Glob', { pattern: '**/*.ts' }],
    ['mcp__board__get_question', {}],
    ['mcp__board__get_phase_record', {}],
    ['mcp__board__get_decision', {}],
    ['mcp__board__save_help_result', { text: 'x' }],
  ])('allows %s', (tool_name, tool_input) => {
    expect(decide({ tool_name, tool_input }, help())).toEqual({ allow: true })
  })

  const linked = [{ key: 'ZLC', repo_path: '/owner/zlc', path: '/runs/help-linked/ZLC' }]
  it.each([
    {
      name: 'a read inside a linked checkout',
      tool: 'Read',
      input: { file_path: '/runs/help-linked/ZLC/a.css' },
      allow: true,
    },
    {
      name: 'a search of a linked checkout',
      tool: 'Grep',
      input: { path: '/runs/help-linked/ZLC', pattern: 'x' },
      allow: true,
    },
    {
      name: 'a read of the linked repo_path',
      tool: 'Read',
      input: { file_path: '/owner/zlc/a.css' },
      allow: false,
    },
    {
      name: 'a read of a kept clone’s repo_path, as a linked project’s',
      tool: 'Read',
      input: { file_path: '/home/.aidp/repos/ZLC/a.css' },
      allow: false,
      linkedPath: '/home/.aidp/repos/ZLC',
    },
    {
      name: 'a search of a kept clone’s repo_path',
      tool: 'Grep',
      input: { path: '/home/.aidp/repos/ZLC', pattern: 'x' },
      allow: false,
      linkedPath: '/home/.aidp/repos/ZLC',
    },
    {
      name: 'a Bash command naming a kept clone’s repo_path',
      tool: 'Bash',
      input: { command: 'cat /home/.aidp/repos/ZLC/a.css' },
      allow: false,
      linkedPath: '/home/.aidp/repos/ZLC',
    },
    {
      name: 'a read beside the linked checkout',
      tool: 'Read',
      input: { file_path: '/runs/help-linked/OTHER/a' },
      allow: false,
    },
    {
      name: 'an Edit in a linked checkout',
      tool: 'Edit',
      input: { file_path: '/runs/help-linked/ZLC/a.css' },
      allow: false,
    },
    {
      name: 'a Bash call',
      tool: 'Bash',
      input: { command: 'ls /runs/help-linked/ZLC' },
      allow: false,
    },
  ])('$name (AC18)', ({ tool, input, allow, linkedPath }) => {
    const checkouts = linkedPath === undefined ? linked : [{ ...linked[0]!, repo_path: linkedPath }]
    expect(
      decide({ tool_name: tool, tool_input: input }, { ...help(), linked: checkouts }).allow,
    ).toBe(allow)
  })

  it('refuses a read outside the worktree', () => {
    const verdict = decide({ tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } }, help())
    expect(verdict.allow).toBe(false)
  })
})

describe('the guard for saved results, on Linux', () => {
  interface Row {
    name: string
    config?: string
    transcript?: string | null
    tool: string
    input: Record<string, unknown>
    allow: boolean
  }
  const T = '/cfg/projects/p/S.jsonl'
  const own = '/cfg/projects/p/S/tool-results'
  const rows: Row[] = [
    { name: 'own result', tool: 'Read', input: { file_path: `${own}/x.txt` }, allow: true },
    {
      name: 'other session',
      tool: 'Read',
      input: { file_path: '/cfg/projects/p/OTHER/tool-results/x.txt' },
      allow: false,
    },
    {
      name: 'dot-dot out of own',
      tool: 'Read',
      input: { file_path: `${own}/../../OTHER/tool-results/x.txt` },
      allow: false,
    },
    { name: 'transcript', tool: 'Read', input: { file_path: T }, allow: false },
    {
      name: 'no transcript_path',
      transcript: null,
      tool: 'Read',
      input: { file_path: `${own}/x.txt` },
      allow: false,
    },
    { name: 'Grep own dir', tool: 'Grep', input: { path: own }, allow: false },
    { name: 'Glob own dir', tool: 'Glob', input: { path: own }, allow: false },
    { name: 'Glob pattern', tool: 'Glob', input: { pattern: `${own}/*` }, allow: false },
    {
      name: 'config with slash, own',
      config: '/cfg/',
      tool: 'Read',
      input: { file_path: `${own}/x.txt` },
      allow: true,
    },
    {
      name: 'config with slash, other',
      config: '/cfg/',
      tool: 'Read',
      input: { file_path: '/cfg/projects/p/OTHER/tool-results/x.txt' },
      allow: false,
    },
    {
      name: 'worktree file',
      tool: 'Read',
      input: { file_path: '/work/run-1/src/a.ts' },
      allow: true,
    },
  ]
  const phases = ['spec', 'plan', 'build', 'verify', 'title', 'rephrase', 'help']
  const cases = phases.flatMap((phase) => rows.map((row) => ({ phase, ...row })))
  it.each(cases)('$phase: $name', ({ phase, config, transcript, tool, input, allow }) => {
    const verdict = decide(
      { tool_name: tool, tool_input: input },
      {
        ...ctx(phase, null),
        configDir: config ?? '/cfg',
        ...(transcript === null ? {} : { transcriptPath: transcript ?? T }),
      },
    )
    expect(verdict.allow).toBe(allow)
  })

  it.each(['get_task', 'list_projects', 'list_tasks', 'read_task'])(
    'allows %s in help, and still denies Bash and Edit',
    (tool) => {
      expect(
        decide({ tool_name: `mcp__board__${tool}`, tool_input: {} }, ctx('help', null)),
      ).toEqual({ allow: true })
      for (const denied of ['Bash', 'Edit'])
        expect(decide({ tool_name: denied, tool_input: {} }, ctx('help', null)).allow).toBe(false)
    },
  )

  it.each(['lookup_package', 'lookup_runtime'])('allows %s in help (AC12)', (tool) => {
    expect(decide({ tool_name: `mcp__board__${tool}`, tool_input: {} }, ctx('help', null))).toEqual(
      { allow: true },
    )
  })

  it('keeps HELP_TOOLS the same as the help phase’s tools', () => {
    expect([...HELP_TOOLS].sort()).toEqual([...PHASES.help.tools].sort())
  })
})

describe('the guard and the Verify files, on Linux', () => {
  const RUN_DIR = '/home/runs/run-1'
  const T = '/cfg/projects/p/S.jsonl'
  const rows: {
    name: string
    tool: string
    input: Record<string, unknown>
    allow: boolean
    reason?: string
  }[] = [
    ...['verify.diff', 'test-output.txt'].flatMap((file) => [
      {
        name: `Read of ${file}`,
        tool: 'Read',
        input: { file_path: `${RUN_DIR}/${file}`, offset: 5, limit: 1000 },
        allow: true,
      },
      {
        name: `Grep of ${file}`,
        tool: 'Grep',
        input: { pattern: '^diff --git ', path: `${RUN_DIR}/${file}` },
        allow: true,
      },
      {
        name: `Edit of ${file}`,
        tool: 'Edit',
        input: { file_path: `${RUN_DIR}/${file}` },
        allow: false,
        reason: 'this path is outside the worktree',
      },
      {
        name: `Write of ${file}`,
        tool: 'Write',
        input: { file_path: `${RUN_DIR}/${file}` },
        allow: false,
        reason: 'this path is outside the worktree',
      },
    ]),
    {
      name: 'sed and cut on verify.diff',
      tool: 'Bash',
      input: { command: `sed -n '12p' ${RUN_DIR}/verify.diff | cut -c 2001-4000` },
      allow: true,
    },
    {
      name: 'Read of a saved tool result',
      tool: 'Read',
      input: { file_path: '/cfg/projects/p/S/tool-results/x.txt' },
      allow: true,
    },
    {
      name: 'Read of pr.diff',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr.diff` },
      allow: false,
      reason: 'pr.diff is for a pull request review only',
    },
  ]
  it.each(rows)('verify: $name', ({ tool, input, allow, reason }) => {
    const verdict = decide(
      { tool_name: tool, tool_input: input },
      { ...ctx('verify', null), runDir: RUN_DIR, configDir: '/cfg', transcriptPath: T },
    )
    expect(verdict.allow).toBe(allow)
    if (reason !== undefined) expect(JSON.stringify(verdict)).toContain(reason)
  })
})

describe('the guard and pr.diff, on Linux', () => {
  const RUN_DIR = '/home/runs/help-1'
  const rows: {
    name: string
    phase: string
    tool: string
    input: Record<string, unknown>
    allow: boolean
  }[] = [
    {
      name: 'Read of pr.diff',
      phase: 'help',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr.diff`, offset: 1, limit: 1000 },
      allow: true,
    },
    {
      name: 'Grep of pr.diff',
      phase: 'help',
      tool: 'Grep',
      input: { pattern: 'x', path: `${RUN_DIR}/pr.diff` },
      allow: true,
    },
    {
      name: 'Read of another file in the run directory',
      phase: 'help',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/linked.json` },
      allow: false,
    },
    {
      name: 'Read of events.ndjson',
      phase: 'help',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/events.ndjson` },
      allow: false,
    },
    {
      name: 'Read of a path that only starts like pr.diff',
      phase: 'help',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr.diff.bak` },
      allow: false,
    },
    {
      name: 'Glob of the run directory',
      phase: 'help',
      tool: 'Glob',
      input: { pattern: '*', path: RUN_DIR },
      allow: false,
    },
    {
      name: 'Edit of pr.diff',
      phase: 'help',
      tool: 'Edit',
      input: { file_path: `${RUN_DIR}/pr.diff` },
      allow: false,
    },
    {
      name: 'Write of pr.diff',
      phase: 'help',
      tool: 'Write',
      input: { file_path: `${RUN_DIR}/pr.diff` },
      allow: false,
    },
    {
      name: 'Read of pr.diff from Verify',
      phase: 'verify',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr.diff` },
      allow: false,
    },
    {
      name: 'Read of pr.diff from Build',
      phase: 'build',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr.diff` },
      allow: false,
    },
    {
      name: 'Read of pr-test-output.txt',
      phase: 'help',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr-test-output.txt`, offset: 1, limit: 1000 },
      allow: true,
    },
    {
      name: 'Grep of pr-test-output.txt',
      phase: 'help',
      tool: 'Grep',
      input: { pattern: 'x', path: `${RUN_DIR}/pr-test-output.txt` },
      allow: true,
    },
    {
      name: 'Edit of pr-test-output.txt',
      phase: 'help',
      tool: 'Edit',
      input: { file_path: `${RUN_DIR}/pr-test-output.txt` },
      allow: false,
    },
    {
      name: 'Write of pr-test-output.txt',
      phase: 'help',
      tool: 'Write',
      input: { file_path: `${RUN_DIR}/pr-test-output.txt` },
      allow: false,
    },
    {
      name: 'Read of pr-test-output.txt from Verify',
      phase: 'verify',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr-test-output.txt` },
      allow: false,
    },
    {
      name: 'Read of pr-test-output.txt from Build',
      phase: 'build',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr-test-output.txt` },
      allow: false,
    },
    {
      name: 'Read of a path that only starts like pr-test-output.txt',
      phase: 'help',
      tool: 'Read',
      input: { file_path: `${RUN_DIR}/pr-test-output.txt.bak` },
      allow: false,
    },
    {
      name: 'Read of a source file in Build',
      phase: 'build',
      tool: 'Read',
      input: { file_path: '/work/run-1/src/a.ts' },
      allow: true,
    },
  ]
  it.each(rows)('$name', ({ phase, tool, input, allow }) => {
    expect(
      decide({ tool_name: tool, tool_input: input }, { ...ctx(phase, null), runDir: RUN_DIR })
        .allow,
    ).toBe(allow)
  })
})

/**
 * The canonical form of a path on a disk: the folders that exist, as the disk holds them, found in
 * any case where the platform ignores it, with aliases (a short name, a symlink) mapped to the
 * folder they reach.
 */
function diskOf(
  platform: NodeJS.Platform,
  folders: readonly string[],
  aliases: Record<string, string> = {},
) {
  const fold = (p: string) => (foldsCase(platform) ? p.toLowerCase() : p)
  const held = new Map(folders.map((f) => [fold(f), f]))
  const realpath = (path: string): string => {
    let long = path
    for (const [alias, real] of Object.entries(aliases))
      if (fold(long).startsWith(fold(alias))) long = real + long.slice(alias.length)
    const found = held.get(fold(long))
    if (found === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return found
  }
  return (path: string) => canonicalPath(path, { platform, realpath })
}

type Os = 'win32' | 'darwin' | 'linux'
const WIN_WT = 'D:\\wt\\run-1'
const DISKS: Record<
  Os,
  { worktree: string; folders: string[]; migrations: string; aliases: Record<string, string> }
> = {
  win32: {
    worktree: WIN_WT,
    folders: ['D:\\', 'D:\\wt', WIN_WT, `${WIN_WT}\\src`, `${WIN_WT}\\db`, 'D:\\elsewhere'],
    migrations: `${WIN_WT}\\db\\migrations`,
    aliases: { 'D:\\wt\\RUN-1~1': WIN_WT },
  },
  darwin: {
    worktree: '/Users/u/wt',
    folders: ['/', '/Users', '/Users/u', '/Users/u/wt', '/Users/u/wt/src', '/Users/u/wt/db'],
    migrations: '/Users/u/wt/db/migrations',
    aliases: {},
  },
  linux: {
    worktree: '/home/u/wt',
    folders: ['/', '/home', '/home/u', '/home/u/wt', '/home/u/wt/src', '/home/u/wt/db'],
    migrations: '/home/u/wt/db/migrations',
    aliases: {},
  },
}

/** A Build on `platform`'s disk, its worktree there, and `db/migrations` there when asked. */
const onOs = (
  platform: Os,
  over: {
    allowedFiles?: string[]
    approvedMigrations?: { path: string; content: string }[]
    migrationsExist?: boolean
    folders?: string[]
    aliases?: Record<string, string>
  } = {},
) => {
  const disk = DISKS[platform]
  const folders = [
    ...disk.folders,
    ...(over.migrationsExist === true ? [disk.migrations] : []),
    ...(over.folders ?? []),
  ]
  const fold = (path: string) => (foldsCase(platform) ? path.toLowerCase() : path)
  const there = new Set(folders.map(fold))
  return {
    phase: 'build',
    allowedFiles: over.allowedFiles ?? ['src/a.ts'],
    approvedMigrations: over.approvedMigrations ?? [],
    paused: false,
    cwd: disk.worktree,
    worktree: disk.worktree,
    canonical: diskOf(platform, folders, { ...disk.aliases, ...over.aliases }),
    exists: (path: string) => there.has(fold(path)),
    platform,
  }
}
/** A worktree-relative path as `platform`'s disk holds it. */
const at = (platform: Os, path: string) => pathOf(platform).join(DISKS[platform].worktree, path)
const writeOf = (file_path: string, content = 'x\n') => ({
  tool_name: 'Write',
  tool_input: { file_path, content },
})
const reasonOf = (verdict: ReturnType<typeof decide>) => (verdict.allow ? '' : verdict.reason)
const SECRETS = '.env files hold secrets'

// AC3: a secrets file in any spelling the OS writes as one.
describe('the guard and secrets files, by OS', () => {
  it.each<{ platform: Os; path: string; refusal: string | null }>([
    { platform: 'win32', path: '.ENV', refusal: SECRETS },
    { platform: 'win32', path: '.Env.local', refusal: SECRETS },
    { platform: 'win32', path: 'src\\.ENV.production', refusal: SECRETS },
    { platform: 'win32', path: '.env ', refusal: SECRETS },
    { platform: 'win32', path: '.env.', refusal: SECRETS },
    { platform: 'win32', path: '.env::$DATA', refusal: 'cannot be resolved' },
    { platform: 'win32', path: '.envrc', refusal: null },
    { platform: 'darwin', path: '.ENV', refusal: SECRETS },
    { platform: 'darwin', path: '.Env.local', refusal: SECRETS },
    { platform: 'darwin', path: '.envrc', refusal: null },
    { platform: 'linux', path: '.ENV', refusal: null },
    { platform: 'linux', path: '.env', refusal: SECRETS },
  ])('$platform: a Write of `$path`, refused: $refusal', ({ platform, path, refusal }) => {
    const verdict = decide(writeOf(path), onOs(platform, { allowedFiles: [path.trim()] }))
    if (refusal === null) expect(verdict).toEqual({ allow: true })
    else expect(reasonOf(verdict)).toContain(refusal)
  })
})

// AC4: a migration is one in any case the OS ignores, and is written in the approved case.
describe('the guard and migrations, by OS', () => {
  const APPROVED = 'export const up = 1\n'
  const approval = [{ path: 'db/migrations/003_new.ts', content: APPROVED }]
  it.each<Os>(['win32', 'darwin'])(
    '%s: a new migration in another case asks for approval by its disk path',
    (platform) => {
      const verdict = decide(
        writeOf('db/Migrations/003_new.ts'),
        onOs(platform, { allowedFiles: [], migrationsExist: true }),
      )
      expect(reasonOf(verdict)).toContain('creating the migration `db/migrations/003_new.ts`')
      expect(reasonOf(verdict)).toContain('kind migration')
    },
  )
  it.each<Os>(['win32', 'darwin'])(
    '%s: the approved migration, named in another case of an existing folder, is written',
    (platform) => {
      const verdict = decide(
        writeOf('db/MIGRATIONS/003_new.ts', APPROVED),
        onOs(platform, { allowedFiles: [], approvedMigrations: approval, migrationsExist: true }),
      )
      expect(verdict).toEqual({ allow: true })
    },
  )
  it.each<{ platform: Os; path: string }>([
    { platform: 'win32', path: 'db/MIGRATIONS/003_new.ts' },
    { platform: 'win32', path: 'db/migrations/003_NEW.ts' },
    { platform: 'darwin', path: 'db/MIGRATIONS/003_new.ts' },
    { platform: 'darwin', path: 'db/migrations/003_NEW.ts' },
  ])(
    '$platform: `$path`, with no folder yet to give it the approved case, is refused',
    ({ platform, path }) => {
      const verdict = decide(
        writeOf(path, APPROVED),
        onOs(platform, { allowedFiles: [], approvedMigrations: approval }),
      )
      expect(reasonOf(verdict)).toContain('`db/migrations/003_new.ts`')
      expect(reasonOf(verdict)).toContain('in that case')
    },
  )
})

// AC5: every spelling Windows and Git Bash give one file is that file.
describe('the guard and the worktree, on Windows', () => {
  it.each<{ path: string; refusal: string | null }>([
    { path: 'src/a.ts', refusal: null },
    { path: '/d/wt/run-1/src/a.ts', refusal: null },
    { path: 'd:/WT/run-1/src/a.ts', refusal: null },
    { path: 'D:\\wt\\RUN-1~1\\src\\a.ts', refusal: null },
    { path: '/d/wt/run-1/src/b.ts', refusal: '`src/b.ts` is not in the plan' },
    { path: '/d/elsewhere/a.ts', refusal: 'outside the worktree' },
    { path: 'D:\\wt\\run-10\\src\\a.ts', refusal: 'outside the worktree' },
  ])('an Edit of `$path`, refused: $refusal', ({ path, refusal }) => {
    const verdict = decide(edit(path), onOs('win32'))
    if (refusal === null) expect(verdict).toEqual({ allow: true })
    else expect(reasonOf(verdict)).toContain(refusal)
  })
})

// AC6 (AIDP-126): saved results are judged at their canonical place, so another case, a short
// name or a symlink reaches no other session's files.
describe('the guard for saved results, by OS', () => {
  const CONFIGS: Record<Os, { config: string; link: string; root: string[] }> = {
    win32: {
      config: 'C:\\Users\\u\\.claude',
      link: 'C:\\link',
      root: ['C:\\', 'C:\\Users', 'C:\\Users\\u'],
    },
    darwin: { config: '/Users/u/.claude', link: '/tmp/link', root: [] },
    linux: { config: '/home/u/.claude', link: '/tmp/link', root: [] },
  }
  const savedCtx = (platform: Os) => {
    const { config, link, root } = CONFIGS[platform]
    const p = platform === 'win32' ? '\\' : '/'
    const projects = `${config}${p}projects${p}p`
    const folders = [
      ...root,
      config,
      `${config}${p}projects`,
      projects,
      `${projects}${p}S`,
      `${projects}${p}S${p}tool-results`,
      `${projects}${p}OTHER`,
      `${projects}${p}OTHER${p}tool-results`,
    ]
    return {
      ...onOs(platform, { folders, aliases: { [link]: `${projects}${p}OTHER` } }),
      allowedFiles: null,
      configDir: config,
      transcriptPath: `${projects}${p}S.jsonl`,
    }
  }
  it.each<{ name: string; platform: Os; path: string; allow: boolean }>([
    {
      name: "another session's file, the config folder in another case",
      platform: 'win32',
      path: 'c:\\users\\U\\.CLAUDE\\projects\\p\\OTHER\\tool-results\\x.txt',
      allow: false,
    },
    {
      name: 'its own file in another case',
      platform: 'win32',
      path: 'c:\\users\\u\\.Claude\\Projects\\P\\s\\Tool-Results\\x.txt',
      allow: true,
    },
    {
      name: 'its own file in Git Bash spelling',
      platform: 'win32',
      path: '/c/Users/u/.claude/projects/p/S/tool-results/x.txt',
      allow: true,
    },
    {
      name: "another session's file through a link",
      platform: 'win32',
      path: 'C:\\link\\tool-results\\x.txt',
      allow: false,
    },
    {
      name: "another session's file, the config folder in another case",
      platform: 'darwin',
      path: '/users/U/.CLAUDE/projects/p/OTHER/tool-results/x.txt',
      allow: false,
    },
    {
      name: 'its own file in another case',
      platform: 'darwin',
      path: '/users/u/.Claude/Projects/P/s/Tool-Results/x.txt',
      allow: true,
    },
    {
      name: "another session's file through a symlink",
      platform: 'darwin',
      path: '/tmp/link/tool-results/x.txt',
      allow: false,
    },
    {
      name: "another session's file through a symlink",
      platform: 'linux',
      path: '/tmp/link/tool-results/x.txt',
      allow: false,
    },
    {
      name: 'its own file',
      platform: 'linux',
      path: '/home/u/.claude/projects/p/S/tool-results/x.txt',
      allow: true,
    },
  ])('$platform: a Read of $name, allowed: $allow', ({ platform, path, allow }) => {
    const verdict = decide(
      { tool_name: 'Read', tool_input: { file_path: path } },
      savedCtx(platform),
    )
    expect(verdict.allow).toBe(allow)
  })
})

// The guard fails closed: a path it cannot place is refused by every rule that reads one.
describe('the guard and a path with no canonical form, on Linux', () => {
  const none = { ...ctx('build', null), canonical: () => null }
  const linked = [{ key: 'ZLC', repo_path: '/repos/zlc', path: '/w/linked/ZLC' }]
  it.each<{ name: string; tool: string; input: Record<string, unknown>; over: object }>([
    {
      name: 'a Read, with saved results',
      tool: 'Read',
      input: { file_path: '/x/a' },
      over: { configDir: '/cfg', transcriptPath: '/cfg/projects/p/S.jsonl' },
    },
    {
      name: 'a Grep, with saved results',
      tool: 'Grep',
      input: { path: '/x' },
      over: { configDir: '/cfg', transcriptPath: '/cfg/projects/p/S.jsonl' },
    },
    {
      name: 'a Read, with linked projects',
      tool: 'Read',
      input: { file_path: '/x/a' },
      over: { linked },
    },
    {
      name: 'a Read by a helper',
      tool: 'Read',
      input: { file_path: '/x/a' },
      over: { phase: 'help' },
    },
    { name: 'an Edit', tool: 'Edit', input: { file_path: '/x/a' }, over: {} },
    {
      name: 'a Read in Verify, beside a run directory',
      tool: 'Read',
      input: { file_path: '/home/runs/run-1/pr.diff' },
      over: { phase: 'verify', runDir: '/home/runs/run-1' },
    },
  ])('refuses $name', ({ tool, input, over }) => {
    const verdict = decide({ tool_name: tool, tool_input: input }, { ...none, ...over })
    expect(reasonOf(verdict)).toContain('cannot be resolved')
  })
})

const HOOK = 'commit-msg hook'
const PUSHING = 'agents never push'
const RESETTING = 'git reset --hard is not allowed'
const RM_RF = 'rm -rf is not allowed'

// AC3, AC8: a command's secrets file and git, in the spellings each OS runs.
describe('the guard and commands, by OS', () => {
  it.each<{ platform: Os; command: string; refusal: string | null }>([
    { platform: 'win32', command: 'cat .ENV', refusal: SECRETS },
    { platform: 'win32', command: "cat 'D:\\wt\\.env'", refusal: SECRETS },
    { platform: 'darwin', command: 'cat .ENV', refusal: SECRETS },
    { platform: 'darwin', command: "cat 'D:\\wt\\.env'", refusal: SECRETS },
    { platform: 'linux', command: 'cat .ENV', refusal: null },
    { platform: 'win32', command: 'git.exe commit --no-verify -m x', refusal: HOOK },
    {
      platform: 'win32',
      command: '"C:\\Program Files\\Git\\cmd\\git.exe" commit -n -m x',
      refusal: HOOK,
    },
    { platform: 'win32', command: '/mingw64/bin/git commit --no-verify -m x', refusal: HOOK },
    { platform: 'win32', command: 'GIT commit -n -m x', refusal: HOOK },
    { platform: 'win32', command: 'git.exe push', refusal: PUSHING },
    {
      platform: 'win32',
      command: '"C:\\Program Files\\Git\\cmd\\git.exe" push origin HEAD',
      refusal: PUSHING,
    },
    { platform: 'win32', command: 'GIT reset --hard', refusal: RESETTING },
    { platform: 'win32', command: 'git.exe reset --soft HEAD~1', refusal: null },
    { platform: 'win32', command: 'git.exe commit -m "add -n flag"', refusal: null },
    { platform: 'darwin', command: 'GIT commit -n -m x', refusal: HOOK },
    { platform: 'darwin', command: 'GIT push', refusal: PUSHING },
    { platform: 'linux', command: 'bash -c "git push"', refusal: PUSHING },
    { platform: 'linux', command: 'echo $(git push)', refusal: PUSHING },
    { platform: 'linux', command: '(git reset --hard)', refusal: RESETTING },
    { platform: 'linux', command: 'GIT push', refusal: null },
  ])('$platform: `$command`, refused: $refusal', ({ platform, command, refusal }) => {
    const verdict = decide(bash(command), onOs(platform))
    if (refusal === null) expect(verdict).toEqual({ allow: true })
    else expect(reasonOf(verdict)).toContain(refusal)
  })
})

// git's global options between `git` and the command, as a plain call, quoted and in a subshell.
describe('the guard and git global options, by OS', () => {
  const refusedOn = (platform: Os, refusal: string, commands: string[]) =>
    commands.map((command) => ({ platform, command, refusal }))
  const allowedOn = (platform: Os, commands: string[]) =>
    commands.map((command) => ({ platform, command, refusal: null }))

  it.each<{ platform: Os; command: string; refusal: string | null }>([
    ...refusedOn('linux', PUSHING, [
      'git -C . push',
      'git -C ../wt push',
      'git -c user.name=x push origin HEAD',
      'git --no-pager push',
      'git --git-dir .git --work-tree . push',
      'git --git-dir=.git -P push --force',
    ]),
    ...refusedOn('linux', RESETTING, [
      'git --no-pager reset --hard',
      'git -C . reset --hard HEAD~1',
      'git -c k=v reset -q --hard',
    ]),
    ...allowedOn('linux', [
      'git -C . reset --soft HEAD~1',
      'git -C . reset HEAD -- src/a.ts',
      'git -C . reset HEAD && echo --hard',
    ]),
    // One row for each global option that takes a value, and for each that does not.
    ...refusedOn(
      'linux',
      PUSHING,
      [
        '-C',
        '-c',
        '--git-dir',
        '--work-tree',
        '--namespace',
        '--config-env',
        '--attr-source',
        '--super-prefix',
        '--shallow-file',
      ].map((option) => `git ${option} x push`),
    ),
    ...refusedOn(
      'linux',
      PUSHING,
      [
        '-p',
        '--paginate',
        '-P',
        '--no-pager',
        '--bare',
        '--no-replace-objects',
        '--no-optional-locks',
        '--literal-pathspecs',
      ].map((option) => `git ${option} push`),
    ),
    ...allowedOn('linux', ['git -C push status']),
    // A value is one shell word, an empty one too.
    ...refusedOn('linux', PUSHING, [
      'git -C "my dir" push',
      "git -C 'my dir' push",
      'git -c user.name="A B" push',
      'git -C my\\ dir push',
      'bash -c "git -C \'my dir\' push"',
      'bash -c "git -C \\"my dir\\" push"',
      'git -C "" push',
    ]),
    ...refusedOn('linux', RESETTING, [
      'bash -c \'git -c user.name="A B" reset --hard\'',
      "git -C '' reset --hard",
    ]),
    // Quotes and subshells.
    ...refusedOn('linux', PUSHING, [
      'bash -c "git -C . push"',
      'echo $(git -C . push)',
      'echo `git -C . push`',
    ]),
    ...refusedOn('linux', RESETTING, [
      "sh -c 'git --no-pager reset --hard'",
      '(git -c a=b reset --hard)',
    ]),
    // Every git word, not only the first of a command.
    ...refusedOn('linux', PUSHING, [
      'git status\ngit -C . push',
      'git status & git -C . push',
      'echo git; git -C . push',
      'bash -c "git -C . status; git -C . push"',
    ]),
    ...refusedOn('linux', RESETTING, [
      'git log && git -C . reset --hard',
      'git -C . status\ngit -C . reset --hard',
    ]),
    // The spellings of the git word.
    ...refusedOn('win32', PUSHING, [
      'git.exe -C . push',
      '"C:\\Program Files\\Git\\cmd\\git.exe" -C D:\\wt push',
    ]),
    ...refusedOn('win32', RESETTING, ['GIT --no-pager reset --hard']),
    ...refusedOn('darwin', PUSHING, ['GIT -C . push']),
    ...refusedOn('linux', PUSHING, ['/usr/bin/git -C . push']),
    ...allowedOn('linux', ['GIT -C . push']),
    // Only global options are stepped over: the next word is the subcommand.
    ...allowedOn('linux', [
      'git -C . log --grep push',
      'git -C . stash push',
      'git --no-pager log -p',
      'git -c push.default=simple status',
      'git -C push log',
      'git -C . commit -m "add -n flag"',
      'bash -c "git -C . stash push"',
      'bash -c "git -C . log --grep push"',
    ]),
  ])('$platform: `$command`, refused: $refusal', ({ platform, command, refusal }) => {
    const verdict = decide(bash(command), onOs(platform))
    if (refusal === null) expect(verdict).toEqual({ allow: true })
    else expect(reasonOf(verdict)).toContain(refusal)
  })

  it.each(['spec', 'plan', 'build', 'verify', 'title', 'rephrase'])(
    'refuses a push behind a global option in %s',
    (phase) => {
      const verdict = decide(bash('git -C . push'), { ...onOs('linux'), phase })
      expect(reasonOf(verdict)).toContain(PUSHING)
    },
  )

  const LONG = `git ${'-c a=b '.repeat(10_000)}`

  it('allows a long run of options before another command', () => {
    expect(decide(bash(`${LONG}status`), onOs('linux'))).toEqual({ allow: true })
  }, 5_000)

  it('refuses a push after a long run of options', () => {
    expect(reasonOf(decide(bash(`${LONG}push`), onOs('linux')))).toContain(PUSHING)
  }, 5_000)
})

// AC7: a linked project's working copy, in every spelling Windows and Git Bash give it.
describe('the guard and linked projects, on Windows', () => {
  const ZLC = { key: 'ZLC', repo_path: 'D:\\repos\\zlc', path: 'D:\\wt\\run-1-linked\\ZLC' }
  it.each<{ command: string; refused: boolean }>([
    { command: 'cat /d/repos/zlc/package.json', refused: true },
    { command: 'git -C D:/repos/zlc log', refused: true },
    { command: 'cat d:\\REPOS\\zlc\\a.ts', refused: true },
    { command: 'ls "/d/repos/zlc/src"', refused: true },
    { command: 'ls "D:\\\\repos\\\\zlc"', refused: true },
    { command: 'D:\\repos\\zlc', refused: true },
    { command: 'cat /d/repos/zlc-other/x', refused: false },
    { command: 'cat D:/repos/zlcx', refused: false },
  ])('`$command`, refused: $refused', ({ command, refused }) => {
    const verdict = decide(bash(command), { ...onOs('win32'), linked: [ZLC] })
    if (refused) expect(reasonOf(verdict)).toContain(ZLC.path)
    else expect(verdict).toEqual({ allow: true })
  })
})

// AC9: cmd and PowerShell remove a tree as `rm -rf` does, and are refused as it is.
describe('the guard and tree deletions, on Linux', () => {
  const PHASES_WITH_BASH = ['spec', 'plan', 'build', 'verify', 'title', 'rephrase']
  const refused = [
    'cmd /c rmdir /s /q build',
    'cmd //c rd //s //q build',
    'rd /S /Q dist',
    'cmd.exe /c del /s /q *.log',
    'powershell -c "Remove-Item -Recurse -Force out"',
    'pwsh -Command rm -r out',
    'powershell -c "erase out -rec"',
    'pwsh -c "ri out -Recurse:$true"',
    'rmdir /q/s build',
    'rd //q//s build',
    'rd/s/q build',
    'del /q/s build',
    'pwsh -c "cd out; Remove-Item -Recurse x"',
    'powershell -c "gci out | Remove-Item -r"',
  ]
  const allowed = [
    'rmdir build',
    'del notes.txt',
    'Remove-Item a.txt',
    'rd /q build',
    'pwsh -c "Remove-Item a.txt"',
    'rm -r build',
  ]
  it.each(PHASES_WITH_BASH.flatMap((phase) => refused.map((command) => ({ phase, command }))))(
    '$phase: refuses `$command`',
    ({ phase, command }) => {
      expect(reasonOf(decide(bash(command), ctx(phase, null)))).toContain(RM_RF)
    },
  )
  it.each(allowed)('allows `%s`', (command) => {
    expect(decide(bash(command), ctx('build', null))).toEqual({ allow: true })
  })
})

describe('the guard and .claude/ in Build', () => {
  const SKILL = '.claude/skills/x/SKILL.md'
  const sent = { allow: true, send: true }
  const outOfPlan = (path: string) => ({
    allow: false,
    reason: `\`${path}\` is not in the plan. If the work needs it, call request_approval with kind out_of_plan, the files, and why. Then end your turn.`,
  })
  const closed = (file: string) => ({
    allow: false,
    reason: `\`${file}\` is not written by a run; the owner edits it by hand.`,
  })
  const cases: {
    name: string
    phase: string
    allowed: string[] | null
    call: { tool_name: string; tool_input: Record<string, unknown> }
    expected: unknown
  }[] = [
    ...['Edit', 'Write', 'MultiEdit'].map((tool) => ({
      name: `${tool} on a listed skill file`,
      phase: 'build',
      allowed: [SKILL],
      call: edit(`${CWD}/${SKILL}`, tool),
      expected: sent,
    })),
    {
      name: 'a directory entry lists a hook',
      phase: 'build',
      allowed: ['.claude/hooks/'],
      call: edit(`${CWD}/.claude/hooks/gate-review-prompt.py`),
      expected: sent,
    },
    {
      name: 'a path outside .claude/',
      phase: 'build',
      allowed: ['src/a.ts', '.claude/hooks/'],
      call: edit(`${CWD}/src/a.ts`),
      expected: { allow: true },
    },
    {
      name: 'Bash in build',
      phase: 'build',
      allowed: ['.claude/hooks/'],
      call: bash('ls .claude'),
      expected: { allow: true },
    },
    ...['spec', 'plan'].map((phase) => ({
      name: `${phase} phase`,
      phase,
      allowed: ['.claude/hooks/'],
      call: edit(`${CWD}/${SKILL}`),
      expected: { allow: true },
    })),
    {
      name: 'no plan yet',
      phase: 'build',
      allowed: null,
      call: edit(`${CWD}/${SKILL}`),
      expected: { allow: true },
    },
    {
      name: 'an unlisted skill file',
      phase: 'build',
      allowed: [SKILL],
      call: edit(`${CWD}/.claude/skills/y/SKILL.md`),
      expected: outOfPlan('.claude/skills/y/SKILL.md'),
    },
    ...['.claude/settings.json', '.claude/settings.local.json'].flatMap((file) =>
      ['Edit', 'Write'].map((tool) => ({
        name: `${tool} on listed ${file}`,
        phase: 'build',
        allowed: [file, '.claude/'],
        call: edit(`${CWD}/${file}`, tool),
        expected: closed(file),
      })),
    ),
    {
      name: 'a settings.json in a subdirectory',
      phase: 'build',
      allowed: ['.claude/hooks/settings.json'],
      call: edit(`${CWD}/.claude/hooks/settings.json`),
      expected: sent,
    },
  ]
  it.each(cases)('$name', ({ phase, allowed, call, expected }) => {
    expect(decide(call, ctx(phase, allowed))).toEqual(expected)
  })

  it('writes an allow output only for a marked allow', () => {
    expect(JSON.parse(allowOutput())).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
  })

  // AC6: on a platform that folds case, with a canonical form that follows a symlink.
  const folding = (links: Record<string, string>) => ({
    ...ctx('build', ['.claude/', '.claude/skills/x.md']),
    platform: 'darwin' as const,
    canonical: (path: string) => links[path] ?? path.replace(/\/\.CLAUDE\//i, '/.claude/'),
  })
  it.each([
    { name: 'a differently cased settings.json', path: `${CWD}/.CLAUDE/Settings.json`, links: {} },
    {
      name: 'a symlink to settings.json',
      path: `${CWD}/link.md`,
      links: { [`${CWD}/link.md`]: `${CWD}/.claude/settings.json` },
    },
  ])('refuses $name', ({ path, links }) => {
    expect(decide(edit(path), folding(links))).toEqual(closed('.claude/settings.json'))
  })
  it('refuses a symlink out of the worktree', () => {
    expect(
      decide(edit(`${CWD}/.claude/out.md`), folding({ [`${CWD}/.claude/out.md`]: '/etc/passwd' })),
    ).toEqual({ allow: false, reason: 'this path is outside the worktree' })
  })
  it('allows a symlink to a listed file under .claude/', () => {
    expect(
      decide(edit(`${CWD}/note.md`), folding({ [`${CWD}/note.md`]: `${CWD}/.claude/skills/x.md` })),
    ).toEqual(sent)
    expect(decide(edit(`${CWD}/.CLAUDE/skills/x.md`), folding({}))).toEqual(sent)
  })
})

// R1, R2, R4: a planned path named in another case than the plan spells it.
describe('the guard and a planned path in another case, by OS', () => {
  interface Case {
    name: string
    allowed: string[]
    /** What the disk holds beside the worktree and `src`. */
    held?: string[]
    path: string
    tool?: string
    /** The spelling the refusal gives; null when the call is allowed. */
    planned: string | null
  }
  const CASES: Case[] = [
    {
      name: 'a Write of a planned new file',
      allowed: ['src/retry.ts'],
      path: 'src/Retry.ts',
      planned: 'src/retry.ts',
    },
    {
      name: 'an Edit of a planned new file',
      allowed: ['src/retry.ts'],
      path: 'src/Retry.ts',
      tool: 'Edit',
      planned: 'src/retry.ts',
    },
    { name: 'the plan’s spelling', allowed: ['src/retry.ts'], path: 'src/retry.ts', planned: null },
    {
      name: 'a folder that is not there yet',
      allowed: ['src/new/retry.ts'],
      path: 'src/New/retry.ts',
      planned: 'src/new/retry.ts',
    },
    {
      name: 'the folder of a / entry',
      allowed: ['src/new/'],
      path: 'src/New/Other.ts',
      planned: 'src/new/Other.ts',
    },
    {
      name: 'the template',
      allowed: ['.env.example'],
      path: '.ENV.EXAMPLE',
      planned: '.env.example',
    },
    {
      name: 'a file the disk holds in another case than the plan',
      allowed: ['src/Retry.ts'],
      held: ['src/retry.ts'],
      path: 'src/retry.ts',
      tool: 'Edit',
      planned: null,
    },
    {
      name: 'a folder the disk holds in another case than the plan',
      allowed: ['Src/new.ts'],
      path: 'src/new.ts',
      planned: null,
    },
    {
      name: 'a new name in the wrong case under such a folder',
      allowed: ['Src/new.ts'],
      path: 'src/New.ts',
      planned: 'src/new.ts',
    },
    {
      name: 'an empty folder a command made in another case',
      allowed: ['src/new/retry.ts'],
      held: ['src/New'],
      path: 'src/New/retry.ts',
      planned: null,
    },
  ]
  const judged = (platform: Os, row: Case, path: string) =>
    decide(
      { tool_name: row.tool ?? 'Write', tool_input: { file_path: path, content: 'x\n' } },
      onOs(platform, {
        allowedFiles: row.allowed,
        folders: (row.held ?? []).map((held) => at(platform, held)),
      }),
    )
  describe.each<Os>(['win32', 'darwin'])('%s', (platform) => {
    it.each(CASES)('$name: `$path`', (row) => {
      const verdict = judged(platform, row, row.path)
      if (row.planned === null) {
        expect(verdict).toEqual({ allow: true })
        return
      }
      expect(verdict.allow).toBe(false)
      expect(reasonOf(verdict)).toContain(`\`${row.planned}\``)
      expect(reasonOf(verdict)).toContain('at exactly that path')
      expect(reasonOf(verdict)).not.toContain('not in the plan')
      expect(reasonOf(verdict)).not.toContain('request_approval')
      expect(judged(platform, row, row.planned)).toEqual({ allow: true })
    })

    // R9
    it('sends the allow of a planned `.claude/` file the disk holds in another case', () => {
      const verdict = decide(
        edit('.claude/rules/x.md'),
        onOs(platform, {
          allowedFiles: ['.claude/rules/X.md'],
          folders: ['.claude', '.claude/rules', '.claude/rules/x.md'].map((p) => at(platform, p)),
        }),
      )
      expect(verdict).toEqual({ allow: true, send: true })
    })

    // R7: a `/` entry covers no template in any case.
    it('refuses the template in another case under a / entry', () => {
      const verdict = decide(
        writeOf('config/.ENV.EXAMPLE'),
        onOs(platform, { allowedFiles: ['config/'] }),
      )
      expect(reasonOf(verdict)).toContain('not in the plan')
    })
  })

  it('refuses another case as not in the plan on Linux', () => {
    const verdict = decide(
      writeOf('src/Retry.ts'),
      onOs('linux', { allowedFiles: ['src/retry.ts'] }),
    )
    expect(reasonOf(verdict)).toContain('not in the plan')
  })
})

// R5: the guard lets every rename the files gate asks for through.
describe('the guard and the files gate’s rename commands', () => {
  const RENAMES = [
    { path: 'src/Retry.ts', planned: 'src/retry.ts' },
    { path: 'src/New/a.ts', planned: 'src/new/a.ts' },
    { path: '.ENV.EXAMPLE', planned: '.env.example' },
    { path: 'docs/A b.md', planned: 'docs/a b.md' },
  ].flatMap((row) => [
    { ...row, tracked: true },
    { ...row, tracked: false },
  ])
  describe.each<Os>(['win32', 'darwin'])('%s', (platform) => {
    it.each(RENAMES)('allows renaming `$path`, tracked: $tracked', (row) => {
      const reason = 'named in another case than the plan' as const
      const report = formatViolations([{ ...row, reason, committed: false }], 'a'.repeat(40))
      const commands = [...report.matchAll(/`((?:git )?mv [^`]+)`/g)].map((m) => m[1] ?? '')
      expect(commands).not.toEqual([])
      for (const command of commands)
        expect(decide({ tool_name: 'Bash', tool_input: { command } }, onOs(platform))).toEqual({
          allow: true,
        })
    })
  })
})
