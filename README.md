# AI Delivery Platform

A Jira-style board where Claude carries out each task through Spec → Plan → Build → Verify. The
owner approves every spec, answers the questions a run cannot settle itself, and sees every step
and token a run spent. Every run ends in a pull request a person reviews, or, on a machine with
neither a GitHub token nor the GitHub CLI, in a pushed branch a person opens one from.

It runs on the owner's machine: a web app and API server over PostgreSQL, and a runner daemon
that drives Claude Code in git worktrees of the owner's repositories.

## Status

**The MVP's three slices are built:** one task from the board to a pull request; runs that pause
on a question, wait in Blocked when interrupted, and resume; and specs drafted by a spec-writer
from the task's description, its questions answered on the board. The MVP's exit gate is met. It
asked for 10 real tasks across at least two target repositories to reach Review with a pull
request, each showing the cost of every step on the card, with the board's computed cost within
2% of what Claude Code reported, and at least one of them pausing on an approval request and
resuming correctly from the answer. On 2026-12-17, 146 tasks across four repositories had a pull
request and every phase compared within 2% (7 more had a phase outside it or a model with no
price), and by 2026-11-13, 29 delivery runs had resumed from an answered approval. What the board
does today is in [docs/architecture.md](docs/architecture.md).

## Running it

The board runs on Windows 11, macOS and Ubuntu, natively: on Windows it runs as Windows programs,
not inside a WSL distribution, though Docker Desktop, which it needs for PostgreSQL, runs its own
engine on WSL 2 (or Hyper-V). Every one of them needs:

- Node 26;
- git;
- Docker with Compose v2: Docker Desktop on Windows and macOS, Docker Engine with the Compose
  plugin on Ubuntu, usable without `sudo`;
- Claude Code 2.1.295 or later, signed in (`claude update` brings an older one up to date);
- for pull requests, a github.com credential that git holds, a GitHub token, or, optionally, the
  GitHub CLI, signed in (`gh auth login`).

The board and the runner reach GitHub through its REST API. The runner takes `BOARD_GITHUB_TOKEN`
(a personal or fine-grained token) from `.env` or its environment, else git's credential for
github.com, else `gh`. The server takes the token saved on the project's Settings page, else, in
`local` mode, git's credential, else `gh`. Saving a token there needs `SECRETS_KEY` in `.env`, the
key it is encrypted with; make one with

    node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"

With neither a token nor `gh` the board still drafts specs and builds tasks, and a delivery run
still pushes its branch, but no pull request is opened: the run stops in Review, you open the pull
request yourself and then attach it on the card's PR tab or mark the card done. A runner without
`gh` says in one line when it starts that pull requests need a credential or
`BOARD_GITHUB_TOKEN`. Setting the runner's `GH_BIN` to a program that is not there is still an
error. `GITHUB_API_URL` names another compatible API, and is for tests.

The runner's clone, fetch and push never open a sign-in window. Sign in to GitHub once outside the
board, for example by running a `git fetch` of the repository in a terminal. Over HTTPS the runner
signs in as the repository's owner when git holds that account. When another account is the one to
use (an organisation's repository, say), name it in the repository, or with `--global` for every
repository and for isolated runs:

    git config credential.https://github.com.username <account>

The first `./run` installs the `charter` and `@zellige/*` packages from GitHub, which are
public, through `git+ssh` URLs: git needs to reach GitHub for them, with an SSH key or with
`git config --global url."https://github.com/".insteadOf "ssh://git@github.com/"`.

For a project started from an empty repository ("Start the project" on its board), the server also
calls the public registries npm (`registry.npmjs.org`), PyPI (`pypi.org`) and crates.io
(`crates.io`), and the release lists of Node (`nodejs.org`), Python (`www.python.org`) and Rust
(`static.rust-lang.org`), to read current versions and deprecations while the spec is written and
reviewed.

On Windows it also needs Git for Windows, whose bash runs each project's setup and test commands,
and the runner takes Claude Code and the GitHub CLI only as `.exe` files: Claude Code's native
installer gives `claude.exe`, and the GitHub CLI's installer `gh.exe`. A `.cmd` shim, as an npm
install of either leaves, is refused. When Git for Windows is installed somewhere the runner does
not find, set `CLAUDE_CODE_GIT_BASH_PATH` to its `bash.exe`. Long paths need nothing from you for
git: the runner gives git `core.longpaths=true` on Windows. That covers git only, not other tools
a project's commands run.

How far each is checked: CI (`.github/workflows/check.yml`) runs `./run check:all` on every push
on GitHub's Windows, macOS and Ubuntu runners, with the fake `claude` and `gh`, and on Windows and
macOS against a native PostgreSQL instead of Docker; it never runs `./run dev` or real Claude
Code. It first passed on all three on 2026-12-14. By hand, `./run check:all` ran on Windows 11 and
on Ubuntu 22.04 under WSL on 2026-12-11, and `./run dev` and `./run stop` ran on both on
2026-12-08. A real task, with real Claude Code, has run only on macOS, before the port to Windows,
and `./run dev` on native Ubuntu with Docker Engine has not been tried.

`./run` is a Node script, the same on every OS. Start it as `./run` from bash, zsh, Git Bash or
PowerShell; from cmd as `.\run`, or as `run` where cmd searches the current directory (it does
unless `NoDefaultCurrentDirectoryInExePath` is set); or as `node run` from any shell. In cmd and
PowerShell, `run.cmd` beside it starts it. `npm test` runs `node run check:all` from any shell.
Where PowerShell's execution policy is `Restricted`, which refuses npm's `npm.ps1`, run
`npm.cmd test`, or `.\run check:all`.

`npm run --workspace runner daemon` starts the runner alone, from any shell, but reads no
`.env`: only `./run` does. Set its values in the session first; in PowerShell, from the
repository's root:

    Get-Content .env | Where-Object { $_ -match '^[^#].*=' } | ForEach-Object { $k, $v = $_ -split '=', 2; Set-Item "env:$k" $v }
    npm run --workspace runner daemon

    ./run dev            # PostgreSQL, the server, the web app and the runner
    open http://127.0.0.1:5174

`./run dev --bg` starts the same in the background, its logs in `.run/`: `.run/<part>.log`
holds the current start, beginning with its start line, and `.run/<part>.log.1` to
`.run/<part>.log.5` the five starts before it, newest first. Either reports success
only once the server answers `/api/health`, the web app answers, and the runner is claiming —
within 60 s, or it stops what it started and shows the end of the failing log. Neither starts
beside a board already running from this checkout, or while something holds port 4100 or 5174:
it names each process it found and stops none of them. `./run stop` stops the board `./run dev`
started, in either mode: the runner first, asked through its stop request and given up to 30 s to
block its run and exit, then the server and the web app, giving each up to 30 s before SIGKILL on
macOS and Ubuntu. On Windows each part is ended with `taskkill /T /F`, which misses a process
whose parent has already exited (AIDP-280). A process `./run dev` did not record is yours to end
by hand; the refusal names it, with the command that ends it. On Windows, a `.run/<part>.pid`
written by the bash `./run` of earlier versions is removed without ending anything, and `stop`
notes what holds the board's ports.

A project runs one task at a time unless its Settings page sets "Runs at once" above 1. Each new
run of such a project is then isolated: a clone of its own and a Linux container of its own, where
the agent and the project's setup and test commands run. That needs, on the runner's machine,
Docker with Linux containers that may run privileged (Docker Desktop, or Docker Engine on Ubuntu)
and `BOARD_CLAUDE_TOKEN` in `.env`, a token made with `claude setup-token`; restart the runner
after setting it. The first such run builds the board's default image, which takes several
minutes. A project's own image must be built `FROM aidp-run-default`, and rebuilt when the board
rebuilds that one. The variables a project lists for its containers take their values from the
runner's environment. See "Isolated runs" in `docs/architecture.md`.

Register a repository on the Projects page by the absolute path of its clone on this machine (a
`C:\…` path on Windows), and give it a setup command, such as `npm ci`, if the repository needs its
dependencies installed in each run's fresh checkout.

A project whose clone moved — a renamed folder, or a board moved to another machine with its
database — is pointed at the new clone on the Projects page with Edit repository path. Clone the
repository there first; then cancel, from its card, any run of the project that is paused or
blocked, since a path cannot change while a run or help of the project is in flight; then edit the
path. Start a cancelled task's run again from its card. In this repository
`npm test` runs `node run check:all`, the full check (Types, Lint, Formatting and the suites)
followed by the browser journeys, every step run whatever the earlier ones returned, so the project's default test command, `npm test`, covers all
of them; `./run check` is the check without the journeys, and `./run test` runs the suites
alone. A run of this project needs Docker running, unless `TEST_DATABASE_URL` is set (CONTRIBUTING, "Checks in CI"), and Chromium installed
(`npx playwright install chromium`). A project with a slower suite sets `TEST_TIMEOUT_MS` in
`.env`; the default is 30 minutes. A new
project starts with the test command `npm test`; its test commands
are added, changed and chosen on its settings page, linked from its board. Then record the price of each model the phases
use, from Anthropic's price list, in USD per million tokens — a help that answers a waiting question
(suggest, suggest all, explain) runs on Sonnet, a help on a decision of the card on Opus
(`claude-opus-5-5`), every other phase, the spec-writer included, on Sonnet, Claude Code's own calls on Haiku:

    ./run price:set <model id> <input> <output> <cache read> <cache write> <cache write 5m>

The Cost tab names any model that still has no price. `<cache write>` is the one-hour cache-write
rate and `<cache write 5m>` the five-minute one: Verify and help sessions write five-minute entries,
every other phase one-hour entries. On Haiku 5.5 (`claude-haiku-5-5`) give both the same rate.

On a card, write the task's description and press **Draft spec**: the spec-writer reads it and
the code, asks its questions in the card's Approvals tab, and leaves a spec in Spec review. Or
write the spec yourself in the Spec tab. Either way, Approve starts the run.

The runner restarts itself after a pull that changes its code (`.ts` files under `runner/src`
and `platform/src`, the helpers it shares with the server, and `runner/bin/board-cli.mjs`), once
no run is in hand; a phase in flight is blocked as "runner code
check", and Resume continues it. Editing the runner's code in the main checkout has the same
effect. After this change first lands, restart the runner by hand once: a daemon from before it
never sets `BOARD_RUNNER_CODE`, so the guard refuses every call.

Stopping the runner's daemon mid-run — SIGINT or SIGTERM, as Ctrl-C at its terminal sends, a
Ctrl-Break on Windows, or a file named `runner.stop` written into `BOARD_HOME` (`~/.aidp`) —
blocks the run it was carrying out rather than failing it: start the runner again and press
Resume on the card. The timings that govern
pauses and blocks have defaults, and can be set in `.env`:

| Setting             | Default            | What it is                                                                                                         |
| ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `SWEEP_MS`          | 60 000             | How often the server looks for lost runners and old questions                                                      |
| `PAUSE_GRACE_MS`    | 60 000             | How long a paused `claude` has to end its turn                                                                     |
| `STOP_GRACE_MS`     | 10 000             | How long an interrupted `claude` has before its tree is ended                                                      |
| `MARKER_POLL_MS`    | 500                | How often the runner looks for the paused marker                                                                   |
| `BOARD_PROJECT_KEY` | AIDP               | The board's own project; a run on any other keeps the board out of its repository                                  |
| `GIT_CLONE_BASE`    | https://github.com | Where a clone the board keeps is made from, as `<base>/<owner>/<name>.git`; the server and the runner both read it |

    ./run check          # types, lint, formatting, every suite, each run whatever the earlier ones returned (needs Docker, unless TEST_DATABASE_URL is set)
    ./run check:all      # check, then, whatever it returned, the browser journeys with one retry (needs Chromium too); a failure ends with a Failed steps block
    ./run test:ui        # the browser journeys, with a fake claude, on three workers each with its own database, server and runner
    ./run smoke          # one real task against a throwaway repository; spends tokens
    ./run smoke --draft  # the same, its spec drafted: you answer and approve on the board

The smoke run needs a GitHub repository you can throw away, cloned locally with `main` pushed,
and the board running (`./run dev --bg`). Name both in `.env`:

    SMOKE_REPO_PATH=/path/to/the/clone
    SMOKE_GITHUB_REPO=owner/name

It opens a real pull request there. With Claude Code signed in to a Claude subscription, its
phases count against the subscription's usage rather than per-token billing.

### Moving a run to another machine

On a local board a run stays with the runner that claimed it, which has its worktree, its commits
and its Claude session: only that runner resumes it or cleans it up, and while it is offline the
card says so. To move the run, press **Cancel run** on its card and then **Re-run with this plan**
or **Re-run and plan again**: any connected runner takes the new run. What that leaves behind:

- Unpushed commits and the Claude session stay on the old machine.
- The plan is kept only if one was accepted on the approved spec version.
- A cancelled send-back returns to Review: send it back again.
- A cancelled spec run is drafted again.
- The old machine removes its worktree when its runner next connects. Until then, or with no limit
  if it never does, the cleanup stays queued.
- While it stays queued, the project's repository path cannot be changed.

A runner's id is `RUNNER_ID`, or else the one it made once and keeps in `<BOARD_HOME>/runner-id`.
**Changing `RUNNER_ID`, or setting it for the first time, strands the runs held under the old id:**
their resumes, cleanups and worktree helps wait until the old id is set again or the run is
cancelled and re-run, and a cancelled run's cleanup still waits for the old id.

### A hosted board

By default the board runs in `local` mode: one owner, no accounts, no sign-in. With
`AUTH_MODE=hosted` each person signs in to an account of their own and sees only the projects they
belong to. There is no open sign-up: an account comes from the operator, who makes it from the
server's shell as `price:set` records prices, or from a project's owner, who invites the person.

1. Set `AUTH_MODE=hosted` in `.env`, then restart the board: `./run stop`, then `./run dev`.
2. Make an account with `./run user:add <email>`. It prints a one-time password, once; give it to
   the person.
3. They sign in with it, and must choose a password of their own, 12 characters or more, before
   the board shows anything else.
4. Give the projects an owner. Every project made in `local` mode belongs to the built-in owner,
   which cannot sign in, so nobody sees it until `./run project:hand-over <email> [key...]` makes
   a user its owner (with no key, of every project the built-in owner holds). The owner then adds
   other people on the project's Settings page, under Members. A person who already has an account is
   added by email. For someone with none, the owner creates an invitation link there, which is shown
   once: it works for 7 days and one use, a newer link for the same email replaces it, and the owner
   can revoke it. The person opens it, sets a password of 12 characters or more and joins that
   project. Opening the link is limited to 10 failed attempts per address in 15 minutes.

A hosted board reaches GitHub only with the token each project's owner saves on its Settings page,
never with the server machine's git credential or `gh` login, so set `SECRETS_KEY` (above).

The three commands run on the board's local database, like `price:set`:

    ./run user:add <email>                      # prints a one-time password, once
    ./run user:reset <email>                    # a new one-time password; ends the user's sessions
    ./run project:hand-over <email> [key...]    # the user owns the projects (default: all the built-in owner holds)

A forgotten password is replaced with `./run user:reset`. To go back to `local` mode, set
`AUTH_MODE=local` (or remove it) and restart: the accounts and memberships stay in the database,
unused.

### On one small server

The repository ships a stack for one small VPS: the board, its PostgreSQL and Caddy, which gets
the HTTPS certificate. Only Caddy publishes ports (80 and 443); the board and the database are
reachable only inside the stack.

1. Point a DNS record at the server and open ports 80 and 443.
2. On the server, with Docker, copy `deploy/.env.example` to `deploy/.env` and fill it in:
   `SITE_ADDRESS` (the DNS name), `PUBLIC_URL` (`https://` and that name), the three secrets
   (the file says how to generate each) and at least one sign-in provider.
3. Register the OAuth apps with their redirect addresses, `<PUBLIC_URL>/api/auth/oidc/callback`
   for an OpenID Connect provider and `<PUBLIC_URL>/api/auth/github/callback` for GitHub, and put
   their client ids and secrets in `deploy/.env`. With a provider configured, passwords are off.
4. From `deploy/`, run `docker compose up -d`. The image is built on the server.
   CI also publishes it, after each push to `main` that passes the Ubuntu check, as
   `ghcr.io/<owner>/<repo>:<sha>` and `ghcr.io/<owner>/<repo>:main`; this stack does not use it.
5. Make the first account, then sign in with a provider whose verified email is that address:

       docker compose exec server npm run user:add -w server -- you@example.com

   The one-time password it prints is not needed once a provider is set. Further people join
   through an invitation on the Settings page, which they open and then sign in with a provider
   whose verified email is the one invited. Nobody else can sign in.

What this stack does and does not do:

- The first account makes the projects. `project:hand-over` applies only to a restored local
  database whose projects the built-in user owns; a fresh stack has nothing to hand over.
- A project is made from its GitHub repository only: the board keeps the clone under
  `BOARD_HOME`. The container holds no git credential, so a private repository fails with
  `clone_failed`, and no other way exists yet. A path on the server is refused.
- The stack runs no agent itself: each user's tasks are carried by that user's own machine,
  registered as a runner (below). Until one is connected, a queued task waits and its card says so.
- Failed sign-ins and failed provider callbacks are limited to 10 per address in 15 minutes.

### Your machine as a hosted board's runner

A runner carries the runs you started, from Spec to pull request, with your machine's Claude Code
login and git credentials. It needs what a local install needs: Node, git, Claude Code, and the
programs your projects' commands run.

1. On the hosted board, open the Runners page and add a runner: give it a name and the projects it
   serves. A runner runs the setup and test commands of those projects on your machine, and any
   member of a project can change them, so register a runner only for projects whose members you
   trust.
2. Use a checkout of this repository that serves no local install. Copy `.env.example` to `.env` and
   set the two lines the page shows once, `BOARD_URL` (the board's https address) and `RUNNER_KEY`.
3. Run `./run runner`, or `./run runner --bg` to leave it in the background; `./run stop` stops it.
   No database, server, web app or Docker is started.

It keeps its own clones, runs and worktrees under `~/.aidp/boards/<host>` (`BOARD_HOME` overrides
it). Removing the runner on the Runners page stops its key at once and fails its unfinished runs.

**Two machines, one database.** A project's repository path is kept per machine, in the
`project_paths` table, under the server's `MACHINE_ID` (default: the host name). Machines that share a
database must set different `MACHINE_ID`s; a machine with no path for a project uses the board's
clone under its own `BOARD_HOME`.

**Backup.** Two named volumes hold state: `db-data` (the database) and `board-home` (the kept
clones, at `BOARD_HOME`). Dump the database with
`docker compose exec db pg_dump -U board board > board.sql` and copy the `board-home` volume
(for example with a throwaway container that tars `/data`). Keep `.env` too: losing `SECRETS_KEY`
makes the saved GitHub tokens unreadable.

## Conventions

This repository follows the shared `charter` package, at `v3.9.0`: `charter.json` records which
of its modules each workspace takes, and `CONTRIBUTING.md` holds this repository's own
conventions. The web app's widgets come from the zellige component kit.
