# Contributing

The conventions this project shares with its siblings come from the `charter` package and are
not restated here. After `npm install`, or the first `./run`, which does it, they are in
`node_modules/charter/`. `charter.json` says which of its modules each workspace takes.
Everything below is this repository's own.

## Layout

`platform/`, `server/`, `runner/` and `web/` are npm workspaces. `platform/` (`@board/platform`)
holds what the server and the runner both need to know about the OS they run on: how a program
and a project's shell are found. It is one TypeScript file with no relative imports, which every
loader here takes as source. The root package is `./run`'s: `scripts/run.ts` holds its logic and
`scripts/run-part.ts` the launcher each part of the board starts through, and the root's
`package.json` declares what they use, charter and `@board/platform`. Plain Node loads both
`platform/src/index.ts` and these two by type stripping, so they keep to erasable syntax, write
every type-only import as one, and import nothing relative at run time (`platform/tsconfig.json`
and the root's `tsconfig.json` check the first two). The server follows the kit's backend layout;
tests sit in each workspace's `tests/{unit,integration}/`, `./run`'s in the root's
`tests/{unit,integration}/`, and the browser journeys, which drive the whole product, in the
root's `tests/ui/`.

## Where web behaviour is proved

A press, a focus move, an ARIA state, a handler call with its arguments and an announcement call
are proved by a `*.dom.test.tsx` file in `web/tests/unit/`, which a builder runs by file with
`npx vitest run tests/unit/<file>.dom.test.tsx` in `web`. It renders the real component kit in
jsdom and presses with Testing Library's `fireEvent`. The journeys in `tests/ui/` keep what needs
the whole product, a real layout (contrast, position, scrolling) or the server.

## The runner's copy of the wire types

`runner/src/contract.ts` repeats the shapes the server's runner and MCP endpoints accept. The
scenario tests in `runner/tests/integration/` run the runner against the real server, and they
are what catches the two drifting apart. Change both in the same commit.

## The runner suite's test files run in parallel

- The test files run in parallel, at most half the cores at once (`maxWorkers: '50%'` in each
  project of `runner/vitest.config.ts`).
- A test file makes its own temporary directories and listens on port 0, never on a fixed port.
- A test file gets its own `BOARD_HOME` from the setup file, `runner/tests/setup-board-home.ts`:
  a new directory inside the suite's temporary home. Never read or write `~/.aidp`.
- A scenario file, in `runner/tests/integration/scenarios/`, takes its database from the shared
  harness there: `useScenarioBoard` copies it from a migrated template in the one Postgres
  container the global setup starts. A new scenario group is a new file, never a second group in
  an existing one.
- Only a run that includes a scenario file needs Docker, so one unit file runs without it.

## The server suite's test files run in parallel

- The test files run in parallel, half of the cores at once, at least 1 and at most 8
  (`server/tests/workers.ts`).
- Each integration file works on its own copy of one migrated template, which
  `server/tests/setup-file.ts` makes before the file loads. Take its URL from `getTestDb()`,
  `testConfig()` or `fileDatabaseUrl()`, never from another file's.
- No test file connects to the template, which refuses connections.
- A test file gets its own `BOARD_HOME` from the setup file: a new directory inside the suite's
  temporary home. It makes its own temporary directories. Never read or write `~/.aidp`.
- A server or app under test listens on port 0, never on a fixed port.
- No file is made to run alone. A test that fails only in parallel is fixed in its file: with
  resources of its own, or a longer limit for that test.

## Tests that run on every OS

The suites and the journeys are written to pass on Windows, macOS and Ubuntu; the README says how
far each is checked. Four habits keep them there:

- **A fake program goes through `runner/tests/fake/programs.ts`.** The runner starts only an
  `.exe` on Windows, so there `fakeProgram` copies a launcher built from
  `runner/tests/fake/launcher.cs`, which reads its program and leading arguments from a
  `.target` file beside it. .NET Framework's `csc.exe` builds it, and every Windows 10 and 11
  install has one. Elsewhere it writes a `#!/bin/sh` script. `fakeClaude()` and `fakeGh()` are
  the fake Claude Code and `gh`.
- **A stand-in is JavaScript**, written with `scriptProgram` and run by Node, never a shell
  script: Git Bash, started from Windows, re-reads its arguments.
- **A test links folders only, with `symlinkSync(target, path, 'junction')`.** A junction needs
  no Developer Mode on Windows, and the type is ignored elsewhere. A junction to a file reads
  as missing.
- **A test repository has `core.autocrlf` off**, set by `git clone -c core.autocrlf=false` or by
  `git config` after `git init`. Git for Windows turns it on for every user, and it would
  rewrite what a test compares.

A path a test compares against git's output goes through `realpathSync.native`, since the temp
directory is an 8.3 short name on Windows, and through `asGitWrites` in
`runner/tests/integration/target-repo.ts`.

Rows skipped on Windows, because it has no process groups, signals or execute bits: the signal
rows of `runner/tests/integration/board-cli-wrapper.test.ts` (AC3, AC11) and the POSIX block of
`platform/tests/unit/executable.test.ts`. `long-paths.test.ts` runs on Windows alone.

## Checks in CI

`.github/workflows/check.yml` runs `./run check:all` on every push, and on demand, on GitHub's
`ubuntu-latest`, `windows-latest` and `macos-latest` runners. A job failing on one OS does not
stop the others, and each job has 60 minutes. The workflow uses no secret: it reads the git
dependencies (`charter`, `@zellige/core`, `@zellige/react`), locked as `git+ssh` URLs, over
HTTPS, which works while their repositories are public.

After a push to `main` passes the Ubuntu job, a `publish` job pushes the board's image to
`ghcr.io/<owner>/<repo>` with the tags `<sha>` and `main` (`:main` only while that commit is the
head of `main`), using the run's own token. Ubuntu is its own job; Windows and macOS are another.
Branch protection names the jobs, so the owner updates the required checks.

The suites need a real PostgreSQL, never a mock. They get one from
`server/tests/test-database.ts`. When `TEST_DATABASE_URL` is unset or blank, the helper
starts a `postgres:16-alpine` container, as on the owner's machines and on Ubuntu in CI. When
`TEST_DATABASE_URL` names a PostgreSQL server, the helper makes a database there for the run
instead (`aidp_test_` and 32 hex digits, UTF-8 with the C locale, as the container's sorts) and
drops it at the end. In CI that server is PostgreSQL 17, preinstalled, on Windows, and PostgreSQL
16 from Homebrew on macOS: those runners cannot run a Linux container. charter's database-test
rule allows both, since 3.9.0.

One test does not use the helper. The root suite's `tests/integration/run-db-ready.test.ts`
starts a `postgres:16-alpine` container of its own, to check `./run`'s readiness command while
the image initialises. It is skipped when `TEST_DATABASE_URL` is set, so in CI only Ubuntu
runs it.

To run the checks against a server of your own, set `TEST_DATABASE_URL` in the environment
(`.env` is not read for the checks) to a URL whose user may create databases, for example
`postgres://postgres:secret@localhost:5432/postgres`. `./run check`, `test`, `test:ui` and
`check:all` then need no Docker. A run that is killed leaves its `aidp_test_…` and
`aidp_copy_…` databases behind; drop them by hand. Use a server of its own for this, not the board's database server.

## Reviewing at the board's gates

`.claude/skills/gate-review/` says how a session reviews a task waiting at a gate (a spec, a
plan, open questions, approvals or a pull request) and hands back the note to act on. The
skill is marked `disable-model-invocation`, so no session lists it. The `UserPromptSubmit` hook
in `.claude/settings.json` puts the skill's text into the owner's session whenever a prompt asks
for such a review, and the owner can load the skill by hand with `/gate-review`. The hook does
nothing in a board run's sessions, where `BOARD_RUN_ID` is set.

The hook is a Node script, `.claude/hooks/gate-review-prompt.mjs`. Claude Code runs its command,
which has no `args`, through `sh` on macOS and Ubuntu and through Git Bash on Windows. Write such
a command in POSIX sh, and start its program with `node`, never with an interpreter the README
does not ask for. The session-start hooks in the checked-in `.claude/settings.json` files (the
root's, `server/`'s, `runner/`'s and `web/`'s) are in exec form, `node` with `args`, and need no
shell; `charter init` writes them. `runner/tests/integration/gate-review-prompts.test.ts` runs the
gate-review command as it is written there. The hooks the runner writes into a board run's
worktree are exec form too, as `docs/architecture.md` describes.

## Placing tasks by priority

`.claude/skills/board-priority/` says what a task's priority is (its place in Backlog, between two
neighbours), the order of the groups AIDP's Backlog runs in, and how a session places a task it
adds. It is marked `disable-model-invocation` like the gate-review skill, so board runs' agents
do not list it; the Findings rule in `CLAUDE.md` sends every session that adds a task to it, and
the owner can load it by hand with `/board-priority`. When the owner's order stops matching its
groups, change the list there.

## Commit scopes

`db`, `server`, `mcp`, `runner`, `platform`, `run` for `./run` and its logic, `web`, `ui` for the browser journeys, `deps`. Omit the scope
when the change is repository-wide.

## Before committing

`./run check` — types, formatting, the web app's lint, the root's suite and every workspace's. It needs
Docker running, unless `TEST_DATABASE_URL` is set (see "Checks in CI"), which it checks first. `./run` starts the same way from bash, Git Bash and PowerShell;
from cmd it is `.\run check`, and `node run check` works from any shell. Every step runs whatever the earlier ones returned, and a failed run ends with a `Failed steps:` block and the first failed step's exit code. A change to the web app also runs `./run test:ui`, the browser journeys; `./run check:all`
runs both, the journeys whatever the check returned, and is what `npm test` runs. The journeys run on three workers, each with its own database, server, runner and repositories, so each journey sets up its own state: import `test` from `./fixtures`, and register the project a journey names.

A workspace's own commands, for a change that touches one workspace:

- the type check: `npx tsc --noEmit` at the root, in `platform`, `server`, `runner` and `web`. A
  server change also runs it in `runner`, whose tests import server code, and a `platform` change
  at the root, whose `./run` imports it;
- web's lint: `npm run lint` in `web`;
- the formatting check of the files you added or modified: `npx prettier --check <files>`, for
  example from `git diff --name-only --diff-filter=d <base>`, never a deleted file;
- one test file of a suite: `npx vitest run tests/unit/<file>.test.ts` in that workspace, or at
  the root for `./run`'s.

A board run's builder uses these commands, and runs `./run check` only when it changed a shared
file: the root `package.json`, `package-lock.json`, `run`, `.prettierignore`, a `tsconfig` file or
`web/.oxlintrc.json`. The run's test stage stands in for the whole check before committing.
