# Architecture

What the board does today. This document is authoritative; a task's spec, on the board, is a
decision record and says why, not what.

The board runs on Windows 11, macOS and Ubuntu. The README says what each needs and how far each
is checked; CONTRIBUTING says how the tests stay portable.

## The parts

| Part     | Where         | What it does                                                                                                                                                                                                                                |
| -------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server   | `server/`     | One Fastify process on 127.0.0.1: the REST API under `/api`, the board MCP server at `/mcp`, server-sent events at `/api/stream`, the PR poller, the report's pull request reading, the sweeper, and the built web app                      |
| Runner   | `runner/`     | `node runner/bin/board-cli.mjs daemon` claims work and carries a run out in stages — a spec run's or a delivery run's — each phase one Claude Code session; `board-cli.mjs event` and `board-cli.mjs guard` are the hooks its processes run |
| Web      | `web/`        | The board, the card and its tabs, on the zellige component kit; built into `server/public/`                                                                                                                                                 |
| Database | PostgreSQL 16 | Every record; `LISTEN/NOTIFY` on channel `board` carries change notices                                                                                                                                                                     |

## `./run`

**The entry.** `run` is a Node script, plain JavaScript with `#!/usr/bin/env node`, the same on
Windows, macOS and Ubuntu. Bash, zsh and Git Bash start it by its shebang; cmd and PowerShell
start `run.cmd` beside it (`@node "%~dp0run" %*`), which PowerShell finds for `./run` and `.\run`
and cmd for `run` and `.\run`; `node run` works from any shell. The root `npm test` and `npm run
check` are `node run check:all` and `node run check`. The entry moves to the real path of its own
directory (`realpathSync.native`, so a Windows drive Git Bash spelt `d:` becomes `D:`); runs
charter's bootstrap when `node_modules/charter/core/lib.mjs` is missing (`npm install` as the
running Node with npm's `npm-cli.js`, from `npm_execpath` else beside Node, with `GITHUB_TOKEN` or
the GitHub CLI's login), stopping with a `✗` line and a hint, never a stack trace, when npm's
script is not there or the install leaves no core; imports `charter/core/lib` and loads `.env` with
its `loadEnvFile`; and hands over to `scripts/run.ts`. `AIDP_RUN_PRINT_CWD` makes it print
its working directory and exit, for a test.

**The logic** is `scripts/run.ts`, the root package's, which plain Node loads through type
stripping before anything else of the repository is built: erasable syntax only (the root's
`tsconfig.json` has `verbatimModuleSyntax` and `erasableSyntaxOnly`, so tsc refuses what Node
cannot strip), no relative imports, and `@board/platform` by the package's own name, which Node
resolves through its `exports`. The root's `package.json` declares both packages the logic and
its launcher load, `@board/platform` and charter. Everything it touches outside its files comes in as a `Machine`: charter's core
(typed there by what is used of it, so a dataset stubs no more than that), the process host,
the clock, the signals, the part starts and the HTTP and port checks; its datasets inject them.
Every program a scenario starts goes through the core: `run` for a step on the terminal, `ask`
for a question (`pg_isready`), so npm and npx start as the running Node with npm's own script
and anything else by the path `PATH` gives. Three starts do not: each part's launcher and
Chromium's probe are the running Node itself, and `@board/platform`'s helpers start `taskkill`,
`netstat`, PowerShell, `ps` and `lsof` themselves. A failing step ends the scenario with its
status, as `set -e` did.

**The parts.** `./run dev` starts the server, the web app and the runner, in that order, each
through a launcher: `node scripts/run-part.ts <part>`, started detached and hidden, its
output appended to `.run/<part>.log`, which is rotated first (the five earlier logs kept as
`.1` to `.5`, the new one beginning `── ./run dev started <UTC time> ──`). The launcher starts the
server and the web app through their npm scripts (`npm run --workspace server dev`, `web dev`)
through the core, and the runner as `node runner/bin/board-cli.mjs daemon`, never through npm, so
the daemon's own environment holds none of what `npm run` adds; it starts each with `windowsHide`
and exits with the part's code. It is there for Windows: a detached process
has no console, and npm starts each script's `cmd.exe` without hiding it, so npm started
detached would open a console window per part. Started by the launcher, npm gets one hidden
console that everything under it shares. On 2026-12-08 on Windows 11 each part's tree was the
launcher, then npm, then its `conhost.exe` and `cmd.exe`, then the part's Node, and no process
of the three trees had a window. On macOS and Ubuntu the launcher leads the part's process
group. Being detached, the parts outlive `./run` after `--bg`, and a terminal's Ctrl-C reaches
`./run` alone.

**A part's record**, `.run/<part>.pid`, is `{"pid":<launcher>,"startedAt":"<ISO 8601>"}`, the
start time being the one `describeProcess` gives right after the start, never `./run`'s clock;
null when the OS no longer knows the pid, which fails the start check at once. A file holding
digits alone was written by the bash `./run` before AIDP-266, and holds a process-group id: a
bash record. Anything else is broken, passed over and removed by `stop`. A record names its part
when the pid is alive and is the part's program, started within 2 s of the recorded time (`ps`
rounds start times to the second): on macOS and Ubuntu the command line ends
`run-part.ts <part>`; on Windows, which names only the program, it is `node.exe`, and the start
time alone tells a reused pid apart. A bash record names its part on macOS and Ubuntu while its
group is alive and its leader carries the title npm gives itself (`npm run dev`, `npm run
daemon`); on Windows its number is not a Windows pid, and it never does.

**Refusing a second board.** `./run dev` refuses while a record names its part, or while
anything listens on the server's port (`PORT`, 4100) or the web app's (5174). The holders of a
port are `portHolders` in `@board/platform`: `netstat -ano` for TCP and TCPv6 on Windows, whose
listening rows it tells by their remote address (`0.0.0.0:0`, `[::]:0`), since Windows translates
the state word; `lsof` on macOS; `lsof`, else `ss`, on Ubuntu. A port that answers a connection on
127.0.0.1 or ::1 while the OS names nobody is reported alone. The refusal lists each pid with
how it was found (`recorded server`, `port 4100`) and its command (`describeProcess`, so only the
program name on Windows), and stops nothing. Its hint: `./run stop` when everything found is the
recorded board, a port holder of a recorded part's port counted as that part's; the command that
ends the rest otherwise (`kill <pids>`, or `taskkill /T /F /PID <pid> …` on Windows); and "Free
port <port>" for a port whose holder the OS does not name.

**The runner alone.** `./run runner [--bg]` starts only the runner part, from the environment and
`.env`, for a board hosted elsewhere: no database, server, web app or Docker, and no migration. It
never writes a `RUNNER_KEY`: a blank one ends the command, naming it. It refuses while a runner it
recorded is still up.

**Stopping**, by `./run stop` and at the end of a foreground `dev`, takes the runner, then the
server, then the web app, and ends only a part its record still names, so a reused pid is never
ended. The runner is asked first: `./run` writes `runner.stop` into the runner's home (see "A
hosted board's runners") and waits up to 30 s,
looking every 200 ms (every second on Windows, where each look starts PowerShell), while the
runner is still the part: its group is alive on macOS and Ubuntu; on Windows its pid is still
`node.exe` started within 2 s of the record. A runner that exits gets nothing more. One still
there gets `endTree` with a 5 s grace, and the server and the web app get it with 30 s: SIGTERM
to the group, then SIGKILL, on macOS and Ubuntu; `taskkill /T /F` on Windows, which misses a
process whose parent has already exited (AIDP-280). `./run` then waits up to 5 s for the part to
be gone; one still there fails `stop`, naming it, with `ps -g <pid>` or `tasklist /FI "PID eq
<pid>"`, and keeps its pid file. Every other pid file is removed. On Windows a bash record is
removed without ending anything, and `stop` notes what holds the two ports. `stop` says
"Stopped" when it ended anything, else "Nothing was running in the background". On 2026-12-08,
with an idle runner, the runner exited by itself 28 s after its request on Windows (its claim
long-poll, AIDP-42 in AIDP-178) and within 4 s on Ubuntu; no `endTree` was needed for it.

**Starting and the foreground.** After the refusal check, PostgreSQL (`docker compose up -d db`,
then `pg_isready -h 127.0.0.1` inside the container once a second for up to 60 s; over TCP,
because the image's temporary init server on an empty volume answers on the socket only) and the
migrations, `./run dev` starts the parts and checks them every 500 ms for up to 60 s: the server's
`/api/health` answers 2xx, the web app answers at all, and `.run/runner.log` says `claiming from`.
A part that is no longer running fails at once. A part that fails stops everything started, then
names the part and shows the last 20 lines of its log. With `--bg` it then reports "Running in
the background". In the foreground it shows each log from its start, every line prefixed
`[server]`, `[web]` or `[runner]`, looking every 250 ms, until every part has exited (exit 0) or
a signal comes (exit 130). Whether a part is running, the start check and the foreground ask of
the pid its record holds, read anew on each look: on Windows only whether that pid exists, which
starts no process; on macOS and Ubuntu whether the part's group is alive. A part whose pid file
is gone, or whose record is not one `./run` wrote with a start time, counts as gone. The
foreground checks every part on each look, and one once seen gone stays gone. On Windows a pid
that another process takes within one look of the part's exit still reads as the part, so `./run`
waits for a signal instead of ending by itself; the stop that follows still ends nothing that is
not the part. The signals are SIGINT, SIGTERM and SIGHUP on macOS and Ubuntu; SIGINT, SIGBREAK and
SIGHUP on Windows. Its own output closing counts as one, as when `./run dev | tee` ends: a write
then fails with EPIPE, which would otherwise end `./run` and leave the board running. Either way
it stops the board as `stop` does. From cmd, `run.cmd` then asks "Terminate batch job (Y/N)?"
after the board has stopped; nothing follows in the batch file, so either answer ends it. Closing
the console window on Windows raises SIGHUP, and Windows ends the process about 10 s later,
before the runner's 30 s are over: the runner has its request, so it still blocks its run, but a
part left running keeps its pid file, the next `./run dev` refuses naming it, and `./run stop`
ends it.

## A task's life

Backlog → (Draft spec, or the owner saves a spec) → Spec draft → Spec review → (Approve) → Ready
→ (the runner claims) → Running → Review → (the pull request merges, or the owner marks it done)
→ Done. A task in Backlog, Spec review or Failed goes straight to Done on Mark done, or on
`PATCH /api/tasks/:id` `{ state: 'done' }`, with no pull request involved: a fix made outside a run.
A Ready card goes to Done the same way: its queued delivery runs end as cancelled in the same
transaction, so no runner claims one. A Ready card whose queued run continues a pull request (a
sent-back card) is refused with `409`, so no pull request is left open; the task view's
`continuing_pr` is true there and the card hides Mark done.

**Approving without a run.** The approve body also takes an optional boolean `queue_run`; any other
type answers `400 validation_error` naming `queue_run`. With `queue_run: false` the version is
approved, the note is stored as above and the card moves to Ready, but no run is queued and the
response's `run_id` is null. Without the field, or with `true`, one delivery run is queued. Such a
card is idle: the task view carries `awaiting_start`, true for a card in Ready with no queued
delivery run. `POST /api/tasks/:id/actions/start-run` queues one delivery run of the latest
approved version for an idle Ready card and leaves the card in Ready, for the runner's claim to
move; the run reads the version's approval note. It locks the task row first and answers `409`
for any other card or one with a queued, running, paused or blocked delivery run. The spec gate
offers "Approve spec, start no run" beside Approve spec; an idle Ready card offers Start run and
Mark done, and not Cancel run.

- Backlog → Spec draft on **Draft spec**, which needs a description; Spec review → Spec draft on
  **Redraft**, which needs a note. Spec draft → Spec review when the spec run ends having saved a
  version. A spec run that fails, saves nothing or is cancelled sends its card back where it came
  from: Spec review if the task has a version whose latest is a draft, Backlog if it has none.
  Failed → Spec draft on **Redraft spec** (the same action and note rules as from Spec review), and
  Failed → Spec review when the owner saves a spec by hand. A redraft from Failed starts from the
  approved version, so when its run fails, is cancelled or saves nothing (`drop_draft`) the card
  returns to Failed, because the task's latest version is approved; a run that saved a version
  first leaves a draft, and the card goes to Spec review.
- Spec review → Ready on **Approve spec**, which takes an optional note for the planner (below);
  both Approve spec and Redraft are decided on the Approvals tab (see "The spec gate").
- Running or Spec draft → Needs approval when an agent asks, or the plan gate stops a plan its
  planner was not confident of; Needs approval → Running, or Spec draft for a spec run, when the
  owner answers.
- Running or Spec draft → Blocked when the runner is lost, a `git` or pull-request step fails, or the
  daemon is stopped; Needs approval → Blocked when a question waits 48 hours. Blocked → Running,
  or Spec draft, on Resume, or — for an expired question — on its answer.
- Running → Failed when a phase fails, a failed Verify ends the run (attempt 3, or 4 after a runner-started Build), or the owner cancels; Ready,
  Needs approval and Blocked → Failed on Cancel of a delivery run. Failed → Ready on Re-run,
  which has two choices (below).

**Approve's note.** `POST /api/specs/:id/approve` takes an optional body `{ note }`, a string of at
most 4,000 characters, checked by hand against a TypeBox schema with `additionalProperties:
false`, so a missing body is valid. An unknown field or a longer note answers `400
validation_error` naming the field. The note is stored trimmed in the nullable column
`specs.approval_note` of the approved version (migration 016); a note blank after trimming is
stored as null, and no other version changes. `SpecView` carries `approval_note` for every
version. Every delivery run of that version gets the note, a Re-run that plans again included: the
claim's `spec` holds `approval_note` beside `version`, `body_md` and `criteria`. It reaches three
phases. The Plan, Build and Verify handoffs of every attempt, a send-back's included, carry a
non-null note in one escaped `<approval_note>` element (beside `<rerun_note>` on a Re-run that
plans again); no other phase's handoff does. The planner's prompt says it is the
owner's points for planning: the plan keeps each or names it and says why the spec or the code
rules it out; it is not a criterion, never overrides the spec, and loses to a conflicting plan-gate
answer. For a `review_plan` help `get_question` also returns `approval_note` (the note on the spec
version the asking run works to, or null), and the helper raises a dropped or partly taken point
as a blocker quoting it. The builder keeps each point the plan keeps and each point the plan never
mentions; only a point the plan names, saying why the spec or the code rules it out, is left out,
because there the plan wins. The note is not a criterion and never overrides the spec, and a point
that needs a file the plan does not list goes through an `out_of_plan` request. The verifier judges
each point in `save_report`'s `notes` (below). `get_spec` never returns the note.
The spec gate's words field is the "Note for the planner" while Approve spec is chosen, and the Spec
tab shows "Note for the planner:" with the note wherever it shows an approved version that has one.
Approve spec and Approve plan both take words: the planner reads the spec's note, and the builder
and the verifier read the plan's (see "The plan gate"). The plan gate's words field is the "Note
for the builder" while Approve plan is chosen, and "Changes to ask for" with no option chosen.

Every move runs in a transaction: `moveTask` takes only a `Transaction`, locks the task row with
`for update` before it checks the move is legal, and holds the lock to the commit, so a move that
conflicts with one committed meanwhile waits and then fails with a `409 conflict` instead of
overwriting it. The same transaction settles the task's decision helps (`settleHelps`). This holds
for the PR poller's merge and close and for the owner's drag to Done and Mark done as for every
other move; the poller logs a `ConflictError` on one card ("the PR poller could not move a card",
with the task's id, its key and the move) and goes on to the next card in the tick. Each tick reads
only each Review card's latest delivery run: a card whose latest delivery run opened no pull request
is not polled, whatever an earlier run's pull request says, and a newer title, rephrase, help or
spec run does not hide a delivery run's.

Every move goes through `server/src/modules/tasks/transitions.ts`, a pure table; nothing else
writes `tasks.state`. Where a destination depends on the latest run's kind or on whether the task
has a spec, the caller reads those facts (`moveFacts`) and the table picks the state. The
description can change only in Backlog and Spec review.

## Prioritising the board

The board head has a **Prioritise** button, after the New task form. `POST
/api/projects/:key/tasks/reorder` takes no body (an empty object is accepted; any field answers 400
`validation_error`) and renumbers every column, Done, Blocked and Failed included, to the positions
1, 2, … n, keeping each column's order by position and then by task number. The rule is the pure
`renumber` in `server/src/modules/tasks/task.reorder.ts`. It runs in one transaction that first
locks the project row, so a task being created is numbered too, then the project's task rows
`FOR UPDATE`. It writes `position` and `updated_at` only on the rows whose position changes, and
never writes `state`. It publishes `task.updated` for each changed row inside
the transaction, so the notices go out at commit and never after a rollback, and answers
`{ "reordered": n }`, the number of rows changed. An unknown project answers 404.

The button sends no confirmation and sets `busy` while the request runs; it is always enabled and
focus stays on it. The outcome goes to the board's status region: "n tasks reordered.", "1 task
reordered.", "The tasks were already in order.", or "The board could not be reordered. Try again.";
the board is refetched either way. With no cards it sends nothing and says "There are no tasks to
reorder."; before the board has loaded it says "The board has not loaded yet.". Each of these is
announced again on a repeated press: the region is emptied, stays empty across two animation
frames, and is then refilled, with at most one write pending and the board's own writes cancelling
it. `web/src/announce.ts` is the one place this rule lives, shared with the Spec tab. The refill
fills the region only if it is still empty, so a message written in between is never overwritten.

## The delivery report

`GET /api/projects/:key/report` answers what the project delivered. It takes optional instants
`from` and `to`, ISO 8601 with an offset; a dated thing is in the range when `from <= time < to`,
and an absent end is open. A value that is no instant, `from` not before `to` and any other
parameter answer 400 `validation_error`; an unknown project 404, which in `hosted` mode a
non-member gets too. Serving it reads nothing from GitHub. The arithmetic is in
`server/src/modules/reports/report.figures.ts`, which reads no database.

**Pull request results.** Table `pull_results` (migration 029) holds one final result per project
and pull request number: `merged` or `closed`, with GitHub's `merged_at` or `closed_at`.
`pull-results.ts` reads them in the background, apart from the PR poller: a pass as the server
starts and then every `PR_POLL_MS`, never two at once. A pass takes each pair of project and number
that a delivery run holds, of a card in any state, and that has no stored result, and reads it
once, with the project's own credential. A final answer is stored and that pull request is not read
for the report again; an open one is read again on a later pass, as is one whose read failed, which
does not stop the others. A final answer with no time is a failed read. Which ones the latest read
found open is kept in memory only, so after a restart an open pull request reads as unknown until
the first pass reaches it. A pull request with no stored result is **open** when its latest read
answered open and **unknown** otherwise. An unknown one is counted beside the rate it could not
enter, dated by the latest `ended_at` of a delivery run holding it (by the latest such run's
`created_at` when none has ended).

**Definitions.**

- A **merged task** has a pull request stored as `merged`; its merge time is the earliest such
  time. A card moved to Done without a merge is not merged. Every per-task figure covers the merged
  tasks whose merge time is in the range, each over its whole history.
- **Pull request merge rate:** pull requests merged in the range ÷ those merged or closed unmerged
  in it, each dated by GitHub's time. Open and unknown ones are in neither count.
- **Task delivery rate:** delivered tasks ÷ tasks whose delivery ended in the range. A merged task
  is delivered and ends at its merge time. A task with a delivery run, no merged and no open pull
  request, whose card is in Failed or Done, has ended undelivered, at the latest of its delivery
  runs' `ended_at`, their final failure rows' `created_at` and its pull requests' close times; with
  an unknown pull request it is counted as unknown instead. A task with no delivery run, one with
  an open pull request and none merged, and a card in another state are in neither count.
- **Send-back:** each delivery run with `continues_run`, and each pull request closed unmerged that
  a later delivery run of the task, not continuing it, followed. The report gives the mean per
  merged task and the share of merged tasks with none. A failed run before the first pull request
  is not one.
- **Spec redrafts** are spec runs with a note; **plan change requests** are answered `plan`
  requests whose option is not `approve`; a `question` request counts 1 **question** and a
  `questions` batch the number it holds, answered or not. Each is a mean per merged task.
- **Time to merge:** the median over merged tasks of merge time minus the first `approved_at` of
  the task's specs; a task with no approved version is left out.
- **Waiting on questions and gates:** per task, `answered_at - created_at` over its answered
  requests, each at most 48 hours, where the run is Blocked. An unanswered one adds nothing.
- **Waiting at the spec gate:** per task, the spans from the card coming to Spec review to Approve
  spec or Redraft. A span opens, if none is open, when a spec run ends while the task's latest
  version is not approved, or a version is saved by hand; with no version yet none opens. It closes
  at the next `approved_at` or the next redraft run's `created_at`.
- **Waiting on pull request review:** per task, the spans from the end of a delivery run that
  leaves the card in Review (one that succeeded, or a continuing run that failed or was cancelled)
  to the first of the next delivery run's `created_at` and that pull request's merge or close. A
  span not ended, or ending no later than it starts, adds nothing.
- The waiting figures are the medians over merged tasks of each line and of each task's total of
  the three, a line never waited on counting as zero. Time spent Blocked is not counted.
- **Cost per merged pull request:** the cost of every run of the merged tasks, of any date, ÷ the
  number of their merged pull requests. **Total spend:** the cost of the events in the range of
  every run of the project, those with no task included. Both are priced as a task's total is and
  marked incomplete when a model has no price.
- **Failed runs:** spec and delivery runs, once each, by cause: the final failure row's cause;
  `other` for a run with no final row that failed, or succeeded with a `failure_reason`;
  `pr_closed` for the latest delivery run holding a closed pull request, when it succeeded with no
  final row and no reason. A run is dated by its final row, else by that close, else by
  `ended_at`, else by `created_at`. **Cancelled** runs (cause or status `cancelled`) are counted
  apart and are not failed.
- A rate, mean, median or cost per pull request with nothing to divide by is null, never zero;
  each rate comes with both its counts.

**The page** is `/p/:key/report`, reached by the board head's `Report` link. Its `h1`,
`<KEY> report`, takes focus on arrival. From and To are date fields, filled with the last 30 days
in the reader's zone, both inclusive: the page sends the local start of From and of the day after
To, and nothing for a cleared field. A range is applied by the `Apply` button or Enter, never while
a date is typed. A From after To, or a half-typed date, is an error on the field, which takes
focus, and nothing is requested. An applied change makes one request and is announced once its
figures show. The figures are text and tables; a null shows as `—`, and a time of a day or more in
days and hours.

## Spec lessons

The owner keeps a short list of standing corrections per project, which every spec run and spec
review of that project is given. They live in `project_lessons`, in the order added (an edit keeps a
lesson's place), and go with their project's row. A lesson is 1 to 500 characters after trimming,
line breaks inside it kept; a project holds at most 30, counted and inserted in one transaction
holding the project's row. `GET /api/projects` gives each project `lessons`, a list of `{ id, text }`.
`POST /api/projects/:key/lessons` with `{ text }` answers 201 with `{ id, text }`, `PATCH
/api/projects/:key/lessons/:id` answers 200 with the lesson, and `DELETE` on that path answers 204. A
blank or over-long text is a 400 `validation_error` naming `text`; a 31st lesson is one with details
`{ field: "text", reason: "lesson_limit" }`; an unknown project or lesson id, or another project's,
is a 404. A hosted board refuses a non-member as it does for the project's other routes. Only the
owner curates them: no agent tool writes a lesson.

On the Projects page each project has a section, closed at first, headed `Spec lessons of <KEY>
(<count>)`: the lessons numbered, or "No spec lessons", each with `Edit lesson <n> of <KEY>` and
`Remove lesson <n> of <KEY>`, above the field `New spec lesson for <KEY>` and `Add lesson`. At 30 a
sentence saying the limit is reached replaces the field and its button. An add keeps focus in the
emptied field, and the one that reaches 30 moves it to the new lesson's Edit button; Save and Cancel
return it to the lesson's Edit button; a removal moves it to the Edit button, or the open edit
field, of the lesson now in that position, else of the one before, else to the add field. The page's
status region announces an add, a save and a removal. A refused text is marked on its field; a failed
request is an alert that takes focus and leaves the typed text.

A spec run's claim carries `lessons`, the texts in order as they stand at the claim; no other kind
of run carries them, and a claim without the field, from an older board, means none. Its Spec
handoff then holds `<lessons>`, one escaped `<lesson>` each, directly after `<task>` and before
`<description>`. The spec-writer is told to follow them, that a lesson never overrides the task's
description, the note, the owner's answers, the spec template or a standing check, and that they
apply to the whole of a first draft. `get_decision` for a `spec_review` help in `review` mode
carries `lessons`, as they stand at the call, when the project has any. The helper judges the spec
against them and reports each breach as a finding of the fitting kind (else `risk`) that quotes the
lesson, with the usual destinations.

## Linked projects

A project can link to the projects it references, so the agents of its runs can read their code.
A link goes one way: AIDP → ZLC says nothing about ZLC → AIDP. It lives in `project_links`
(`project_id`, `linked_project_id`, `note`, `created_at`; primary key the pair; a check refuses a
project linking to itself; both keys cascade on delete, so deleting a project removes every link
from or to it and nothing else). `GET /api/projects` returns each project with `links`, ordered by
key, each carrying `key`, `name` and `note`. `POST /api/projects/:key/links` with
`{ target, note }` answers 201, or `400 validation_error` on `target` (itself, unknown, already
linked) or on `note` (blank, over 500 characters); an unknown `:key` is 404.
`DELETE /api/projects/:key/links/:target` answers 204, or 404 for a link that does not exist. A
note is changed by removing the link and adding it again.

`POST /api/projects` with a `repo_path` checks that it is a git repository and that one of its
remotes points at `github_repo` (see "A clone the board keeps" for the registration that omits
it); it does not check that the base branch exists on origin, nor what the clone holds, so a
project with nothing pushed can be registered. A run's fetch of the base finds out (see
"Blocks"), and "Start the project" reads origin to offer a project with no code its start.

The Projects page lists each project's links — key, name, note, and a "Remove link to <KEY>"
button — above an Add a link form: a `Select` of every other project not yet linked, a required
Note field, and Add link. An empty or too-long note, or a refused target, marks its field invalid
and focuses it; the page's status region announces "<KEY> now links to <TARGET>." and "<KEY> no
longer links to <TARGET>.". After a removal focus moves to the form's `Select`.

A claim's work, for a start or a resume of either kind of run, carries `links`: the projects the
task's project links to, with `key`, `name`, `note`, `repo_path`, `github_repo` and `base_branch`.
In `prepare`, both kinds of run run `git fetch origin <base>` in each linked `repo_path` and make
a detached worktree of `origin/<base>` at `~/.aidp/worktrees/<run>-linked/<KEY>`, outside the run's
own worktree, so it never shows in its status or diff. The checkouts, with the note and the
checkout path, are written to `linked.json` in the run directory; the run's links are fixed
there, and a failed fetch or worktree blocks the run as `step_failed`. A run that ends with any
outcome but `released` removes each checkout and then the `<run>-linked` directory, and so does a
cleanup claimed after a Cancel; a paused run keeps them. A resume past `prepare` makes any
checkout that is missing again, fetching only for that (`runner/src/linked.ts`). A resume in
the Plan stage, or in a spec run's `spec` stage, does not restore: the refresh (see "The plan
gate" and "A spec run") remakes the checkouts from the claim's current `links`, so a link added since the run began gets one, a link
removed since loses its, and `linked.json` lists exactly the current links.

Every `claude` process of every phase, first or resumed, gets one `--add-dir <checkout>` per
checkout in `linked.json`, which is how Claude Code lets it read outside its worktree. The handoff
then carries a `<linked_projects>` element, ordered by key, with one `<project key name
github_repo base_branch path>` per checkout and the escaped note as its text, and its
`<constraints>` line says the linked checkouts may be read and never changed. With no links the
handoff is as before. Pushing and the pull request use only the task's own project; nothing
commits, pushes or opens a pull request in a linked repository.

## Reading the board from a run

The spec writer, the planner and the helper can read the whole board, every project and not only
the task's own and its linked ones, with three tools. The builder has two of them, `list_tasks`
and `read_task`; the verifier has all three, so that it reads the board's project keys. They only read: no row is written and nothing is published.
Their tokens (run tokens and helper tokens alike) reach them; the title writer and rephraser do
not have them. The tool lists, besides Read, Grep, Glob and (planner, verifier) Agent, are:

- spec writer: `get_task`, `get_spec`, `list_projects`, `list_tasks`, `read_task`,
  `propose_task`, `list_proposals`, `save_spec`, `log_step`, `request_approval`;
- planner: the same with `save_plan` for `save_spec`;
- builder (with Edit, Write, Bash): `get_task`, `get_spec`, `list_tasks`, `read_task`,
  `propose_task`, `list_proposals`, `log_step`, `request_approval`, `save_build_report`, `stop_build`;
- verifier (with Bash): `get_task`, `get_spec`, `list_projects`, `list_tasks`, `read_task`, `propose_task`,
  `list_proposals`, `save_report` (with `proofs`, below), `log_step`, `request_approval`.

The spec writer of a Start task and the helper reviewing its spec also get `lookup_package` and
`lookup_runtime` (see "Start the project"); the runner lists them for both phases, and the server
registers them on those tokens alone.

- `stop_build` takes `check` (1 to 300 characters), `result` (1 to 2,000) and `why` (1 to 1,000),
  each trimmed and refused when blank, in a strict schema that refuses an unknown field. It saves
  one `build_report` artifact in the running Build phase whose `data` is
  `{ "stop": { check, result, why } }`, with no `tests` or `base_runs`, so no handoff's
  `<build_reports>` and no proof or base run ever reads it. It adds no artifact kind. Outside a
  delivery run's Build phase it saves nothing and answers `stop_build belongs to a delivery run’s
Build phase; nothing was saved.`. The builder calls it only when the spec itself says the build
  stops with no change when a check fails and that check failed.
- `list_projects` takes no input and returns `[{ key, name }]`, ordered by key.
- `list_tasks` takes `project`, a project key, and an optional `filter`. It returns
  `[{ key, title, state }]` for every task of the project in every state, ordered by number; a
  project with no tasks gives `[]`. The filter is trimmed; when it is then not empty, only tasks
  whose title or description contains it as a case-insensitive, literal substring are kept (`%`,
  `_` and `\` match only themselves; the match is `lower(...) LIKE lower(...)` with an explicit
  escape character on a bound parameter). An absent or blank filter keeps every task.
- `read_task` takes `key`, a task key matching `^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$` once
  upper-cased. It returns `key`, `title`, `state`, `description_md` and `spec`: the task's
  highest spec version as `{ version, status, body_md }`, with the stored status (`draft`,
  `approved` or `superseded`), or `null` when it has no spec.

- `save_build_report` takes two optional arrays, `tests` (0 to 100 entries) and `base_runs` (0 to 20). Each test entry is one of two kinds. A failing run is
  `{ name, command, way, failing_line, stubs?, changed_assertions? }`: `name` is the test's file
  and title (1 to 500 characters), `command` 1 to 4,000, `way` is `before_code` or `against_base`,
  `failing_line` 1 to 2,000, and each stub is `{ file, name?, kept, removed? }` with `kept` `stubbed`,
  `whole` or `partial`; `removed` (1 to 500 characters, the code taken out of the file) is required
  for `partial` and refused for the other two. A reason is `{ name, reason, why, changed_assertions? }`, with `reason` `guards_base`,
  `refactor` or `cannot_run` and `why` 1 to 2,000 characters. Unknown fields are rejected. Outside
  the running Build phase of a delivery run it saves nothing and answers `save_build_report belongs
to a delivery run’s Build phase; nothing was saved.`. Each failing run is checked against the
  running phase's own `Bash` `tool_call` events, ignoring ANSI escape sequences and the space at the
  ends of `command` and `failing_line`: a line that is empty once so trimmed is refused first, with
  "the failing line is blank", since every output contains it; then a line that shows only a load failure (after at most one
  runner marker among `FAIL`, `×`, `✗` and `❯`, it begins `Error: Cannot find module`, or begins
  `SyntaxError: The requested module` and contains `does not provide an export named`) is refused
  with "the failing line shows only a load failure; a test is seen failing only once every
  file and name it imports has loaded, so stub the missing file or name, as your instructions say,
  and run the test again"; then a line that is a source line of a code frame (an optional `>` or `❯` marker, then digits and a `|` or `│`, as in `108|     throw new X()`, or a line of only `|`, `│`, `^` and spaces) is refused with "the failing line is a source line of a code frame, not the error message; quote the error line itself" (the full text names the `GitError: …` and `AssertionError: …` lines as examples); then a command no event ran is refused with "no Bash call in this Build
  phase ran the command" (matching is exact; when the saved command with one leading `cd <path> &&` removed equals a call's trimmed command, the text is instead "no Bash call in this Build phase ran the command: the saved command begins with a `cd … &&` the Bash call did not have; save the command exactly as the Bash call ran it"), and a command that ran, but none of whose kept output holds the line, with
  "the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that
  succeeded, about the first 10 KB of one that failed) does not contain the quoted failing line; a command that fails keeps only its start, so run a failing command with long output again as `f=$(mktemp); <command> > "$f" 2>&1; s=$?; tail -c 8000 "$f"; rm -f "$f"; exit $s` and save that whole line as the command"
  (Claude Code cuts a failing call's output to its start before the hook sees it). A reason is not checked against events. Two entries are saved but earn a notice, one line `- <name>: <notice>` after the unchanged first line of the success reply `Build report saved: N tests and M base runs.`, computed by `noticesOf`: a failing line that begins `TypeError:` (after at most one runner marker) and contains `is not a function`, which Verify is likely to read as a missing name or method and so as no proof unless the code under test threw it, and a `cannot_run` reason, which Verify counts as no proof. A refused save gives refusals only, never notices. When any entry is
  refused nothing is saved, and the error reply starts `The build report was not saved:`, with one
  line `- <name>: <reason>` per refused test entry and then one line `- base run <criterion>:
<reason>` per refused base run. A call with no entry in either array saves nothing and answers
  `save_build_report needs at least one entry in tests or base_runs; nothing was saved.`; the phase
  check comes first. A base run is `{ criterion, command, base_commit, runs, passed, failed,
quoted_lines }`: `criterion` 1 to 20 characters, `command` 1 to 4,000, `base_commit` 7 to 40
  lowercase hex characters, the three counts integers from 0 to 10,000, and `quoted_lines` 1 to 20
  lines of 1 to 2,000 characters; unknown fields are rejected. It is refused, first reason only, in
  this order: "the spec has no criterion <criterion>" (against the run's frozen spec); "the counts
  do not add up: runs must be at least 1 and equal passed plus failed"; "quoted line <n> is blank",
  for a line empty once ANSI-stripped and trimmed, which every output would contain; "the quoted
  lines hold no tally: one of them must be exactly `runs <n> passed <n> failed <n>`, printed by the
  command", where a tally line is, ANSI-stripped and trimmed, lowercase words, single spaces and whole
  numbers; "quoted line <k> is a tally that does not give the counts: it must read `runs R passed P
failed F`, with R, P and F the entry's counts", for the first tally line whose numbers are not the entry's counts; "no Bash call in this Build phase ran the command", or, when the saved command with one leading `cd <path> &&` removed equals a call's trimmed command (exact matching is unchanged), the same text followed by ": the saved command begins with a `cd … &&` the Bash call did not have; save the command exactly as the Bash call ran it";
  "the command ran in this Build phase, but the output kept from it (the last 64 KiB of a call that
  succeeded, about the first 10 KB of one that failed) does not contain quoted line <n>", where
  each quoted line is looked for only in the output of the calls whose trimmed command equals the
  entry's, and for a tally line the same message with "has no line that is exactly quoted line <k>, a
  tally" in place of "does not contain", since a tally must be a whole output line (`xruns 3 passed 2
failed 1` and `runs 3 passed 2 failed 12` are not); "the runner recorded no base commit for this Build phase: a base run is saved once the Build
  resumes or its next attempt starts"; and "the base commit begins none of the commits the runner
  recorded for this Build phase: <c1>, <c2>", listing the recorded commits in full. The server
  reads those commits from the `base_commits` of every `phase_start` event stored for the running
  Build phase (in stored order, without duplicates; no other phase's events), and checks last that
  the entry's hash begins one of them. A hash printed by any Bash call, `git merge-base` included,
  does not count, and a phase with no recorded commit refuses every base run. A save that is not refused stores one
  `build_report` artifact on the phase, with `{ tests, base_runs }` as its `data` (each an array,
  empty when the call gave none) and a Markdown rendering as its `body_md`, and answers `Build
report saved: <n> tests and <m> base runs.`. Storage is append-only; the runner folds a run's
  `build_report` artifacts: by Build phase in save order, a later entry with the same `name` in
  the same phase replacing the earlier, and a later base run for the same `criterion` replacing the
  earlier, Builds that share an attempt folded together, groups ordered by attempt; an artifact
  saved before base runs existed (its `data` has no `base_runs`) folds as having none and marks its
  attempt's group `legacy`. A command longer than the hook's 4,096-character cut cannot be proved, and an event
  still buffered by the runner can cause a `no Bash call` refusal that a retry after another tool
  call clears. A failing command's run counts as proof once its `tool_call` event is on the board,
  whether the call succeeded or exited non-zero (the runner records both; see the events passage
  in "What the runner reports"). The card shows the saved reports in two places: the PR tab, in a
  `Build proofs` section after the Verify report and the Owner's notes, and each Build band of the
  Timeline, after its summary. The web folds the saves with `buildReportGroups`
  (`web/src/card/buildReports.ts`), which mirrors the runner's fold: a later entry with the same
  test name or criterion replaces the earlier within a Build phase, phases of one attempt are
  folded together in the order of their first save, groups run by attempt, and a malformed entry
  is skipped. Each attempt is a table captioned `Build <n>` (columns Test, Proof, Evidence; the
  proof a badge reading `before code`, `against base`, `guards base`, `refactor` or `cannot run`,
  and the evidence the command, the failing line, the stubs, or the reason, then `Assertions
changed` when set) and, when it has base runs, a second table captioned `Build <n> base runs`
  (Criterion, Counts, Evidence). The PR tab shows the latest delivery run's groups only: with none
  it says `No Build of this run saved a build report.`, and when an earlier delivery run exists it
  adds that the earlier run's proofs are on that run's Timeline. On a continuing run the verifier
  also judged the earlier runs' tests; the PR tab does not show those, and each earlier run's
  Timeline does. A Build band shows only its own phase's entries, or `No build report saved.`.

The tools fold case: `project` and `key` are upper-cased before they are checked, so `zlr` finds
ZLR, and every key in a reply is upper case. The HTTP routes do not fold case: `GET
/api/projects/zlr/tasks` is still a 404. An error reply (`isError`) names the upper-cased key and,
for a project that does not exist, lists the valid project keys. `read_task` answers with an error
for a malformed key, an unknown project, and a number the project has no task for.

**Saved results.** Claude Code saves a tool result that is large enough, such as a long spec from
`read_task`, to a file under `<config dir>/projects/.../<session id>/tool-results/` and answers
with the file's path. `<config dir>` is `CLAUDE_CONFIG_DIR` when it is set and not empty, and
`~/.claude` otherwise (`runner/src/phases/config-dir.ts`, used by both rules below). The run
directory's `settings.json` carries a `permissions.allow` rule for it,
`Read(//<config dir>/projects/**/tool-results/**)` (and the `.claude/` rules of the Build lift, below); on Windows the directory is written in the
POSIX form Claude Code matches rules in, with a lowercase drive, so `C:\Users\u\.claude` gives
`Read(//c/Users/u/.claude/projects/**/tool-results/**)` (`rulePath`). The guard narrows the rule in every phase to
the calling session's own results: the directory comes from the hook input's `transcript_path`
(its directory, the transcript's name without `.jsonl`, then `tool-results`). A Read inside it is
allowed, in a help too; a Read elsewhere under `<config dir>/projects/` is refused, as is
every Read under `<config dir>/projects/` when the hook input has no `transcript_path`. Claude
Code 2.1.287 saves a result in one of two forms. `toolu_….json` holds the MCP content array as
JSON, with the result's text as one escaped string on a single line. `mcp-board-<tool>-….txt`
holds the result's text itself, over several lines. Only Read reaches saved results: a Grep or
Glob whose path (or a Glob's absolute pattern) lies under `<config dir>/projects/` is refused.
AIDP-187 is where that refusal is weighed again. The call's path, the `projects` directory and
the session's own directory are compared in canonical form (see "Paths by the OS's rules"), so
another case, a short name or a symlink reaches no other session's results, and a path with no
canonical form is refused. A subagent's saved results are not covered.

The spec writer's and planner's instructions tell each to search the board with `list_tasks`
over the task's own project, every project in `<linked_projects>` and every project key the
description names, and to name related tasks: the spec writer in `## Context` with the projects
searched, the planner in its summary, saying whether the plan takes each in or leaves it out. The
helper's instructions tell it to settle whether a task exists from the board, not to report it as
unsure.

No run releases its project. The spec writer, planner and builder are told that releasing is the
owner's act, after the merge: no requirement, criterion, plan step or commit bumps the version,
writes a `chore: release` commit or makes a tag. This holds even when another task waits on the
release, and even when the repository's own rules say how a release is cut. The spec writer says
in `## Out of scope` that the owner releases when another task waits on it. A planner or builder
handed a spec or plan that asks for a release asks the owner through `request_approval` instead
of carrying it out.

## Proposing a finding

A finding outside the task, such as a bug noticed on the way past or a document that has drifted,
reaches the board as a **proposal**. No agent creates a task: the owner settles each proposal, and
only then does a task exist. A proposal comes from a task's run, and is settled on its card, or
from an ideas request on a project, and is settled on the project's Ideas page (see An ideas
request, which says where an idea differs). The spec writer, planner, builder and verifier have two
tools for it, registered for run tokens only (never for a helper's, the title writer's or the
rephraser's).

Their prompts, and `propose_task`'s description, give the **filing test** (`FILING_TEST` in
`runner/src/phases/agents.ts`, the same test as `CLAUDE.md`'s Findings rule): a finding is
proposed only when it does harm now that the agent can show, with the evidence in its Impact, and
leaving it costs more over a month than one run to fix it. A finding that fails is listed under
"Not proposed" where the agent names its proposals. Nothing on the board checks the test; it is
prompt text only.

A proposal has a **kind**: a `finding` (something wrong) or an `improvement` (something outside
the task that is not wrong but could be better, such as a simpler design, a missing capability or a
cheaper way to run). An improvement passes its own **improvement test** (`IMPROVEMENT_TEST` in
`runner/src/phases/agents.ts`, repeated in `propose_task`'s description): its gain can be shown,
with the evidence in its Benefit, and the gain over a month is more than one run to make the change.
One that fails is listed under "Not proposed". Like the filing test it is prompt text only.

- `propose_task` takes `project`, `title`, `kind` (required: `finding` or `improvement`; any other
  value or none is refused, the reply naming both, and nothing is saved), `description_md`, `related`, and optionally
  `bearing_md`, `workaround_md` and `platforms` (an array of `windows`, `macos` and `ubuntu`: the
  platforms the task is specific to, left out when it concerns them all; any other value is refused,
  the reply naming the three, and nothing is saved or paused). `project` is the task's own project or one it links to in
  `project_links`, read when the call is made, with case folded as `list_tasks` folds it; any other
  key is an error reply naming the upper-cased key and the allowed keys, ordered by key. The title
  is trimmed and must then be 1–200 characters. The description of a finding must carry the labels
  Where, Found, Problem and Impact, and that of an improvement Where, Found, Idea and Benefit, either `**Where:**` or `**Where**:`, case-sensitive, each at the start of the
  description or of a line after at most one list marker; the reply names each missing label and
  the expected form. With the proposed-by line added the description may not pass 100,000
  characters. A title equal (trimmed, case-insensitive) to a task of the target project in any
  state, to a proposal of this run to it whatever its outcome, or to an open proposal of another
  run to it, an open idea included, is refused, naming the task's key and state or the proposal,
  its outcome and run (`Draft n`, `Run n` or `Ideas run n`, with the task key for another task
  run's). A dismissed idea does not hold its title.
- `bearing_md` (at most 2,000 characters after trimming) says how a related finding bears on this
  task, and is required then; for an unrelated finding it says why it came up, is optional, and is
  stored as null when blank. `workaround_md` (1–10,000 characters) belongs to a related proposal.
- Nothing is saved when no phase of the run is running, the run is neither a spec, a delivery nor
  an ideas run, the running phase is none of spec, plan, build and verify (for an ideas run, not
  `ideas`), or the rules above refuse.
  `related` is refused in build and verify: every finding proposed there is unrelated, and a
  blocker goes through `request_approval`. A delivery run never waits on a filed task once Plan
  has ended. A run makes at most 10 proposals, counted whatever their outcome; the 11th is refused
  with a reply that tells the agent to list the remaining findings and improvements in its report
  or summary. Findings and improvements share the cap and one numbering. An improvement is always
  unrelated: `related: true` with `kind: improvement` is refused in every phase, before the phase
  check, with a reply saying so; it carries no `workaround_md`.
- `list_proposals` takes no input and returns the task's proposals as the HTTP route gives them
  (below), for every spec and delivery run of the task, whatever the state of the run's phases.

**Storage.** `proposals.kind` (migration 019) is text, not null, with every earlier row set to
`finding`; one check allows only `finding` and `improvement`, another that an improvement is not
related. Its down step refuses while an improvement exists. `ProposalView`, the HTTP route,
`list_proposals` and the proposal decision's `get_decision` carry `kind`. `proposals.platforms`
holds the proposal's platforms (see Platforms); the HTTP route and `list_proposals` return them,
the Proposals tab shows them as badges under the card's rule, and a settle as `file` or
`workaround` creates the task with them. A proposal of a task's run has a `task_id` and a
`phase_id`; an idea has no task, so migration 023 made both columns nullable, with a check that a
proposal with no task is unrelated and has no approval and no workaround.

**Two sorts of proposal, by pause.** An _unrelated_ proposal leaves the run running and holds nothing back: Approve,
Approve plan, the pull request, Mark done and the drag to Done behave as they do without it, and it
can be settled in any task state, Done included, after its run has ended. A _related_ proposal is
opened through `openApproval`, in the same transaction, as an approval of kind `proposal` whose
question is the title: the phase, the run and the card pause (Needs approval), the reply is the
paused reply, and the one-open-request rule holds in both directions. After 48 hours the sweeper
expires it and the card goes to Blocked with cause `approval_expired`; settling it from Blocked
resumes the run as answering an expired question does. Cancel withdraws its approval and the
proposal stays open.

**Settling.** `POST /api/tasks/:id/proposals/:proposalId/settle` with `{ "variant": … }` (strict
body; `file`, `workaround`, `wait` or `dismiss`). A proposal of another task is 404; a settled one
409 `settled`; a variant the proposal does not offer now, `wait` always, 409 `not_offered`; a
`file` or `workaround` whose title now equals a task of the target project 409 `duplicate`, naming
its key and state. An unrelated proposal offers File and Dismiss. A related one offers File, then
Use the workaround and file when it has a `workaround_md`, then Dismiss, while its approval is open
or expired; once Cancel has withdrawn the approval it offers File and Dismiss. The outcome `wait`
is in the vocabulary and the schema and is not offered yet.

The settle is one transaction: the numbering bump and the new task in the target project's
Backlog, at the bottom (`TaskRepository.insert` joins the caller's transaction), the proposal's
outcome, `settled_at` and filed task, a declared `message` event, for a related proposal with an
open or expired approval the approval answered, the card moved and a resume queued, and the
settling of the proposal's helps. Its notices (`task.updated` for the new and the proposing
task, `run.event`, `run.queued`, `help.updated`) go out at commit, never after a rollback. The
filed task's description is the proposal's text, a blank line and `Proposed by <task key>, <run
label>, <phase>; filed by the owner.` (for `workaround` the line ends `filed by the owner, and
<task key> goes on with a workaround.`). An improvement's line reads `Improvement proposed by
<task key>, <run label>, <phase>; filed by the owner.` The resume message tells the agent what was filed
(`The owner filed KEY-n: <title>. Go on with the task unchanged, and name KEY-n in your
summary.`), what was filed with the workaround to carry into the spec or plan, or that the
proposal was dismissed. Proposing and settling each write a declared `message` event on the
proposal's run and phase (`Proposed: <title>`, `Filed KEY-n: <title>`, `Filed KEY-n with the
workaround: <title>`, `Dismissed: <title>`); the settle events have no agent. The Timeline shows
them and `get_phase_record` returns them to a helper. They do not count toward the cap.

**Lock order.** One order serves the proposal tools, the settle and Cancel: the proposal row, the
target project's row, the proposing task's row, the run row; each takes those it needs. `propose_task`
locks the project, the task and the run before it reads the cap or the titles, so two concurrent
calls cannot pass the cap or save one title twice. A settle locks the proposal, then for `file` and
`workaround` the project, then for a related proposal the task and the run. Cancel locks the task
then the run, as it always did, and Prioritise locks the project before its tasks, which this order
keeps. These take the project `FOR NO KEY UPDATE`. A change of a project's path takes it `FOR
UPDATE`, first; the inserts of runs and helps take it `FOR KEY SHARE` after their task's lock (see
"A project's repository path"), which conflicts with the change alone, so they never wait on
Prioritise, a proposal or a settle, nor those on them. Every other lock (the approval row, the phase row, `moveTask`'s task row, the helps rows)
comes after these.

**HTTP.** `GET /api/tasks/:id/proposals` returns every proposal of the task's spec and delivery
runs, newest run first and then by number: `id`, `run` (`{ kind, number }`), `phase`, `number`,
`project`, `title`, `description_md`, `related`, `bearing_md` (null when none), `workaround_md`,
`offered` (empty once settled), `outcome` (null while open), `filed_task` (`{ id, key, title }` or
null), `created_at` and `settled_at`. An unknown task is 404. `POST /api/approvals/:id/answer` on a
`proposal` approval is 409 `settle_proposal`; the approval counts as not current for the question
decision, so it offers no question helps, and `POST /api/approvals/:id/helps` on it is 409
`not_offered`. The task view's `approval` still names it.

**The verifier and a task on the board.** A criterion that requires a task on the board passes when
`list_tasks` finds a matching task in the target project, or `list_proposals` shows a matching
proposal of any run of the task that is open or filed (outcome `file` or `workaround`). A dismissed
proposal never counts, and with neither the criterion fails. The four prompts say to propose, never
to file; to search with `list_tasks` and read `list_proposals` first; to use `propose_task` rather
than the HTTP API, the `curl` line in the repository's Findings rule being for sessions outside a
run; to name each proposal in the summary or report; and to list the remaining findings there once
the cap refuses one. The spec writer and planner are told a related proposal pauses the run and to
give a workaround when there is one. The builder and verifier are told every finding is unrelated. All four are told an improvement is
always unrelated and given the improvement test; the advise helper reads the proposal's `kind` and
judges an improvement's Benefit evidence and payoff.
A fix that must land first is the owner's to arrange: cancel the run and use Re-run and plan again,
whose Plan starts from the current base.

**The card.** The Proposals tab follows Approvals. It lists one `h3` per run (`Draft n` or `Run n`)
and under it a card per proposal labelled by its `h4`: a `finding` or `improvement` badge, a `related` or `unrelated` badge, an outcome
badge (`open`, `filed`, `filed with workaround`, `dismissed`), `To <KEY> · proposed in <phase>`, a
link to the filed card, `How it bears on this task:` (related) or `Why it came up here:`
(unrelated) with the text, a `Description` and a `Proposed workaround` disclosure, and for an open
proposal the buttons `File in <KEY>`, `Use the workaround and file in <KEY>`, `Dismiss` and `Suggest
how to settle`, each described by the `h4`. The `h4` has `tabIndex` -1 and takes focus only by
script, after a settle. A settle button is busy while its request runs; on success the buttons go,
focus moves to the `h4`, and the status region says `Filed KEY-n: <title>.`, `Filed KEY-n with the
workaround: <title>.` or `Dismissed: <title>.`. A proposal arriving while the card is open is
announced once as `New proposal: <title>.`. An error goes into the problem region, which takes
focus, and the list is refetched: `This proposal was settled meanwhile; its latest state is shown.`,
`<KEY-n> (<state>) already has this title. Dismiss the proposal, or file the task by hand under
another title.` or `That did not work. Try again.`. With no proposals the tab shows `No proposals`.
A card waiting on a `proposal` approval opens on this tab, and the Approvals tab shows it as one
paragraph, `<agent> proposed a task: <title>. Settle it on the Proposals tab.`, with no form.

**Help.** Settling is a decision control. The decision `proposal` has the one mode `advise`; it is
offered for each open proposal, its subject is `{ proposal_id }`, and it stands while that proposal
is open. `POST /api/tasks/:id/helps` takes `proposal_id`, required with `proposal` and refused with
any other decision (400, naming `proposal_id`); a settled or unknown proposal is 409 `not_offered`,
and a press while that proposal's help is in flight answers with it. Settling stops its queued and
running helps and retires its succeeded one in the settle's transaction. The helper works from the
base checkout (`Decision: proposal. Mode: advise.`), reads `get_decision` (the proposal, its run,
the proposing phase and `offered`) and the newest 300 entries of the proposing phase from
`get_phase_record`, searches the target project with `list_tasks`, and saves `variant` (one the
proposal offers now), `reasoning` and `unsure` with `save_help_result`. The result shows under
`Suggested settlement`, with `Suggested:`, `Why:` and `Unsure about:`.

**Storage.** Migration 012 creates `proposals` (cascading from run, phase and task; the target
project and filed task are restricted) with checks that tie the outcome to `settled_at` and to the
filed task, a related proposal to its approval and bearing, and a workaround to a related
proposal, and rewrites the three `helps` checks to add the decision. Its `down` refuses while any
proposal or proposal help exists.

## An ideas request

The owner asks a project for new tasks from its Ideas page. A Claude session reads the project's
code and Backlog and proposes **ideas**: proposals with no task, which the owner files or
dismisses.

**The run.** `POST /api/projects/:key/ideas` with `{ "note"?: … }` (strict body; the note is
trimmed, stored null when blank, and over 1,000 characters is 400 naming `note`) queues a `runs`
row of kind `ideas`, numbered per project from 1, with `started_by` the requester. Such a run
belongs to a project: it has `project_id` and no `task_id`, and a check holds that every run has
exactly one of the two. One ideas run per project is queued or running at a time: a second request,
two simultaneous ones included, is 409 `conflict` with `reason: "in_flight"` and the run's view. The
project's row lock serializes requests and a partial unique index backs it. The run has one phase,
`ideas`. Migration 023 adds all of this; its down step refuses while an ideas run, a project-level
help or an idea exists.

**The lane.** The runner carries ideas runs in its help lane: they share its three slots with
helps, so they never hold up a spec or delivery run, and the main claim never takes one. Their routes are under `/api/runner/ideas/`: `claim` (the oldest queued ideas run, woken by
`run.queued`), `heartbeat`, `ended`, and `:id/tokens`, `:id/fail` and `:id/release`. The claimed
work names the project, its linked projects, the note and the run. A run whose process stops
heartbeating is failed by the sweeper with `the runner was lost`, and a restart or stop of the
runner fails it with its reason; it is never resumed.

**The session** works from a detached checkout of the project's base branch with the linked
checkouts, made as a decision help's is and removed when the run ends, whatever the outcome. It
runs on Sonnet at high effort with Read, Grep, Glob and the board's `list_projects`, `list_tasks`,
`read_task`, `propose_task`, `list_proposals` and `log_step`. Its first message names the project,
the run, the owner's note and the linked projects. It is told to search `list_tasks` and
`list_proposals` first, never to repeat an earlier idea, dismissed ones included, to apply the
filing and improvement tests, and to name what it left out under "Not proposed".

**Proposing.** `propose_task` accepts the project itself and the projects it links to. `related:
true` and `workaround_md` are refused; `bearing_md` says why the idea came up. The cap of 10 and
the other checks are a task run's. On an ideas run `list_proposals` returns every idea of the
project whatever its outcome, newest request first.

**Settling.** `POST /api/projects/:key/ideas/:proposalId/settle` with `{ "variant": "file" |
"dismiss" }`. An idea of another project is 404, a settled one 409 `settled`, `workaround` or
`wait` 409 `not_offered`, and a title that now equals a task of the target project 409
`duplicate`; the task route answers 404 for an idea. It is one transaction, as a task's settle is,
and files at the bottom of the target's Backlog. The filed task ends with `Improvement proposed by
an ideas request on <KEY>, Ideas run <n>; filed by the owner.` (a finding's line begins `Proposed
by an ideas request on`). Proposing and settling write `Proposed:`, `Filed KEY-n:` and
`Dismissed:` messages on the run's phase.

**Reading and notices.** `GET /api/projects/:key/ideas` returns `{ requests, ideas, helps }`: the
ideas runs newest first (`number`, `status`, `note`, `reason`, `created_at`, `ended_at`), every
idea of them as a `ProposalView` whose `run` is `{ kind: "ideas", number }`, and their helps. A
change publishes `ideas.updated` with the project's key, which in `hosted` mode reaches members
only. A run with no task publishes no `run.event`. In `hosted` mode such a run belongs to its
project, so it is reached by members only.

**The page** is `/p/:key/ideas`, reached by the board head's `Suggest ideas` link. It has a
`Focus (optional)` field and a `Suggest ideas` button, which is disabled while a request is in
flight, and a status region that says how the request is going. Below, each request is an `h2`
(`Ideas run <n>`) with a card per idea under an `h3`: the Proposals tab's card (a shared component),
with the buttons `File in <KEY>`, `Dismiss` and `Suggest how to settle`.

**Help.** The decision `proposal` in its mode `advise` is offered for each open idea through `POST
/api/projects/:key/ideas/:proposalId/helps`; an unknown, settled or foreign idea is 409
`not_offered`. It queues a help run of the project with no task, wakes the help lane with a
`help.queued` that names no task, and publishes `ideas.updated` where a task's help publishes
`help.updated`. The helper gets `get_decision` (the idea, its ideas run and note, `offered`),
`get_phase_record` (the newest 300 entries of the ideas run's phase), the board's reading tools
and `save_help_result`, and no `get_task` or `get_spec`.

## Mockups

A project's owner asks a session to draw 2 or 3 static variants of a screen, with no task, spec
or branch, compares them, asks for changes round after round, and keeps, dismisses or files the
mockup as a task. The Mockups page is `/p/:key/mockups`, reached from the `Mockups` link on the
board head after `Suggest ideas`; a mockup's page is `/p/:key/mockups/:number`.

**Storage.** Migration 033 adds `mockups` (per project `number` from 1, `title`, `brief`, `kit`,
`state` of `open`, `kept`, `dismissed` or `filed`, the picked variant, the filed task),
`mockup_rounds` (per mockup `number`, `note`, the variant it was based on, its run),
`mockup_variants` (`label`, `html`, `states`, `kit_gaps`, `approximates`) and `kit_suggestions`.
It adds `projects.mockup_kit` (the default kit; null means the session finds one), `tasks.mockup_id`
and, on `runs`, `mockup_request` (`kits` or `draw`), `mockup_note` (a kits request's focus note) and
`mockup_round_id`. Its down step refuses while a mockup or a mockup run exists.

**The run.** A run kind and phase `mockup`, with a project and no task, numbered from 1 per
project. One mockup run per project is queued or running at a time: another request, simultaneous ones
included, is 409 `conflict` with `reason: "in_flight"` and the run's view (the project's row lock
and the partial unique index `runs_mockup_in_flight`). The runner carries these runs in its help
lane, on its own routes under `/api/runner/mockups/` (`claim`, `heartbeat`, `ended`, `:id/tokens`,
`:id/fail`, `:id/release`); the main claim never takes one; a run is never isolated, never resumed,
and a lost one is failed once with `the runner was lost`. A run that ends with nothing saved fails
with `the session saved nothing`. A mockup run in flight blocks changing its project's repository
path. The session is Sonnet at high effort, on a detached checkout with the linked checkouts, with
`Read`, `Grep`, `Glob`, `list_projects`, `list_tasks`, `read_task`, `log_step`, `lookup_package` and
`lookup_runtime`, and `save_kit_suggestions` (a `kits` run) or `get_mockup` and `save_mockup` (a
`draw` run). The lookup tools also reach a help of the decision `mockup` and a spec run of a task
with `mockup_id`.

**Routes.** `POST /api/projects/:key/kit-suggestions` (`{ note? }`, at most 1,000 characters) queues
a kits run. `GET /api/projects/:key/mockups` answers `{ kit, requests, suggestions, mockups, helps }`.
`POST /api/projects/:key/mockups` (`{ brief, kit? }`, the brief 1 to 4,000 characters) creates a
mockup with its round 1 and queues a `draw` run; a kit choice is `plain`, `auto` or a `suggestion` of
the newest succeeded kits run (else 409 `not_offered`). `PUT /api/projects/:key/mockup-kit` stores
the project's default as a copy. `GET .../mockups/:number` answers the mockup with its rounds and
variants without their pages, and `GET .../mockups/:number/variants/:variantId` one page.
`POST .../mockups/:number/rounds` (`{ note, variant_id? }`) draws round n+1 from the picked variant
(409 `no_pick` when some round has variants and none is picked; with no variant anywhere the round
redraws from the brief), `.../pick` records a pick, and `.../settle` with `keep`, `dismiss` or `file`
settles: `file` needs a pick and creates a Backlog task titled with the mockup's title, with `mockup_id`
set and a provenance line. A settled (`dismissed` or `filed`) mockup is 409 `settled`. Every change
publishes `mockups.updated` with the project's key; in `hosted` mode only members reach these routes.

**Tools.** `save_kit_suggestions` takes 1 to 5 kits; the server looks each registry up itself and
stores the latest version and the deprecation, refusing a package that is not found. `save_mockup`
takes the kit and 2 or 3 variants; every page goes through `checkPrototype`, the kit is compared by
name, registry and source, and a later call of the run replaces the round's variants. `approximates`
is stored as the call says for a project's or a linked project's kit, always true for a suggested
one and always false for plain HTML. One call holds at most 180,000 characters of pages, 3 variants of
60,000 (`MOCKUP_CALL_MAX_CHARACTERS`); the server's 5 MiB body limit admits that. `get_mockup` gives
a draw run its brief, kit, note, earlier rounds and base variant, and a spec run of a filed task the
picked variant.

**From mockup to spec.** A spec run of a task with `mockup_id` carries `mockup` in its claim; the
runner writes `mockup.html` in the run directory and the handoff holds a `<mockup>` element with
the states and kit gaps, never the page. The spec-writer starts the prototype from it.

**Help.** The decision `mockup` has the mode `advise`: it recommends a variant to pick, or `keep`,
`dismiss` or `file` (only with a pick) for a mockup, and a suggestion or `plain` for kits.
`POST .../mockups/:number/helps` and `POST .../kit-suggestions/:runNumber/helps` queue it; the
helper reads the offered variants through `get_decision` and `save_help_result` refuses a
recommendation not on that list. Asking for another round retires the mockup's advice, and stops a
help of it still in flight (`settleProjectHelps`).

**The pages.** A saved page is shown by `PageFrame` (a sandboxed frame under the prototype's
policy, with a width choice), shared with the spec gate's prototype. A round whose variants
approximate a kit shows one notice above them. A round's variants are shown and offered once its run
has ended, though `save_mockup` stores them before; `Suggest how to settle` is offered while the
latest round is a succeeded one. The status region announces what starts and ends,
and a failed run goes to the problem region, which takes focus.

## Start the project

For a repository with no code, the owner describes the project on its board and a task, a **Start
task**, suggests the stack, packages and commands. The owner approves them at the spec gate and
receives a scaffold as a pull request. Migration 024 adds `tasks.start` (boolean, false for every
other task), `tasks.start_settings` (the project's setup command and test commands as they were
when the task was started) and `tasks.start_result` (what became of writing the new commands); its
down step removes the three. A task view carries `start` and `start_result`.

**The offer.** `GET /api/projects/:key/start` answers `{ state, branches, task, unpushed }`
(`server/src/modules/projects/start.service.ts`, `start-git.ts`). The first rule that applies gives
`state`:

- `open_task`: the project has a Start task in any state but Done; `task` is its key.
- `unknown`: origin, or a clone the owner keeps, cannot be read.
- `no_base`: origin has branches but not the base; `branches` lists their names, sorted.
- `has_code`: origin's base holds code, which is any file other than root files named
  `.gitignore`, `README` or `LICENSE` (the last two with or without an extension, in any case).
- `unpushed_code`: the clone is one the owner keeps and it holds unpushed code (below).
- `offered`: everything else, that is origin has no branch, or its base holds no code.

It reads origin at the time of the request, with `git ls-remote --heads` and, for what it must
look into, fetches into private refs under `refs/aidp/` that it removes afterwards. The fetches
pass an empty `--refmap=`, so no `origin/*` ref moves, and no local branch, index or working tree
changes. A missing kept clone is made again first. An unknown project is 404.

_Unpushed code_ is looked for only in a clone the owner keeps. It is a local branch, or a detached
`HEAD`, whose commit is on no branch of origin and whose tree holds code (branches under `board/`
are the board's own and are skipped), or a file never committed that holds code: untracked, or
staged or changed against `HEAD`, and not git-ignored; a deletion alone does not count.
`unpushed` is `{ branches, paths, more }`, at most 5 of each, sorted, `HEAD` naming a detached
one, and `more` true when any was left out. Stashes and other worktrees are not looked at.

**Starting.** `POST /api/projects/:key/start` takes the strict body `{ description_md }`, not
blank and at most 100,000 characters (else 400 naming `description_md`). When the state is not
`offered` it answers `409 conflict` with `reason: "not_offered"` and the fields of the read.
Otherwise, in one transaction holding the project's row, it creates a task titled `Start the
project`, moves it to Spec draft and queues its spec run, and answers 201 with the task, whose
maker and the run's starter are the requester. Of two simultaneous requests one creates a task and
the other gets the 409. The request pushes nothing.

**On the board page** the read is its own query, outside the board's, so the columns do not wait
for it and no board event repeats it; it is read when the page loads and after a refused start.
When offered, a section `Start the project` holds the field `What is this project for?` and its
button; a success moves focus to the page's heading and announces `<KEY-n> is drafting its spec.`.
For `unpushed_code`, `no_base` and `unknown` it says why the project is not offered; for
`has_code` and `open_task` it shows nothing. It is not a decision control: it submits the owner's
own words, and everything suggested is decided at the spec gate and the pull request.

**The claim** of a Start task's run carries `start: true`; a runner reads an absent value as
false.

**The first commit.** In the `prepare` of a Start task's spec run, before the checkout, an origin
with no branch gets a commit with the empty tree, no parent and the message `chore: start the
repository`, pushed to `refs/heads/<base>` without force. This is the one time the board pushes to
a base branch. An origin that has the base gets nothing; one with other branches only blocks the
run as `step_failed`, naming them. A push refused because the base appeared meanwhile goes on from
origin's base; any other refusal blocks as `step_failed` with git's output, and Resume tries
again.

**The spec.** The Spec handoff of a Start task holds `<start_project/>`, under which the
spec-writer asks what the description does not settle (language and runtime first, then what
depends on it, including whether the programs are installed on the runner's machine), takes
versions from the lookup tools, and asks before adding a `CLAUDE.md`, shared package or component
kit. The spec holds a section `## Project commands` of list items only: `` - Setup: `command` ``
or `- Setup: none`, exactly one, and `` - Test <name> (default): `command` `` or
`` - Test <name>: `command` ``, at least one, exactly one default, names of 1 to 40 characters,
unique ignoring case, commands of 1 to 500 characters. A missing section or a broken rule is a
lint finding in every lint the board computes for that task's spec, so Approve refuses it
(`server/src/modules/specs/project-commands.ts`). Other tasks' specs are not checked for it.

**The lookup tools.** `lookup_package { registry: npm | pypi | crates, name }` answers `found`,
`latest_version`, `deprecated` (`not_reported` for crates.io) and `deprecation_message` (at most
500 characters); `lookup_runtime { runtime: node | python | rust }` answers releases newest first,
at most 30, each with version and date, and for Node its LTS name or false (for Rust, the current
stable release only). The server runs them (`server/src/modules/lookup/lookup.ts`): each request
goes to one fixed host after the name passes that registry's pattern, carries an identifying
`User-Agent`, follows no redirect to another host, and has a time limit (10 s) and a size limit
(10 MiB). An unknown package answers `found: false`; any other failure is an error reply naming
the source. They are registered only on the token of a Start task's spec run and of a `review`
help at its spec gate. For that help `get_decision` carries `start_project: true`, and the helper
checks each version and deprecation, each linked project's package against its checkout, and the
`## Project commands` section against the requirements.

**The commands of a Start run.** Every delivery run of a Start task takes both commands from the
approved spec version it carries: the test command is the section's default, the setup command the
section's Setup (none for `none`). The task's chosen command and the project's settings are not
used; `PATCH /api/tasks/:id` with `test_command_id` answers 409, and the card shows `Test command:
the default of the spec’s Project commands`. A spec run runs no setup command. A delivery run's
tree has no code yet, so:

- `prepare` runs no setup command and no test-command check. It checks instead, before Plan, that
  the first word of the Setup command (of the test command when Setup is none) resolves in the
  project's shell; a word holding `/`, or one not readable as a program name, passes. Otherwise it
  blocks as `step_failed` with ``No command `<word>` resolves on the runner's machine: install it,
then Resume.`` An isolated run looks in its container, and the block says instead that the
  container's image lacks the program and to set a project image built FROM `aidp-run-default`.
- Setup runs only immediately before a run of the test command: in the tests stage, after any
  rebase, and when a resumed Verify runs the tests again, never in prepare, plan, build, a refresh
  or a remade worktree. The build's uncommitted paths are undone first, and what setup leaves is
  recorded as the runner's. A failing setup command is acted on as a failing test command is (back
  to Build within the attempt limit, then `step_failed` at `tests`), named as the setup command.
- A Verify session continued after its worktree was made again runs setup and the test command
  before it goes on.

**Writing the commands.** When the PR poller or the merge action moves a Start task from Review to
Done, one transaction holding the task's row, then the project's row and its test commands' rows,
compares the project's setup command and test commands with `start_settings`
(`server/src/modules/projects/start-result.ts`). Equal, it writes the approved spec's: the setup
command (none clears it); the default entry takes the spec default's name and command and keeps
its id, except that an entry already holding that name takes the command and becomes the default;
every other spec test is added, or set on the entry of the same name; none is removed; and
`project.updated` is published. Changed, it writes nothing. A move to Done by hand from Review
reads the pull request of the latest delivery run once (see "GitHub"), before the move's
transaction, and writes only when it is merged. `start_result` records `written`,
`settings_changed`, `not_merged`, `no_pr` or `unreadable`, once, and the card lists the commands
under a sentence for it. Mark done from Backlog, Spec review or Failed reads, writes and records
nothing. No command is checked to resolve in the clone.

## A spec run

**Draft spec** queues a spec run; **Redraft** queues one carrying the latest version and the
owner's note, which may be at most 4,000 characters: a longer one is refused with "The note is
longer than 4,000 characters." beside the field, a blank one with "Say what to change.", and focus
goes to the field. Spec runs and delivery runs are numbered apart: "Draft 2", "Run 1", and the
delivery branch `board/<KEY>-r<n>` counts delivery runs only. Claiming a spec run moves no card,
and one whose card has left Spec draft is cancelled at claim. A spec run queued from Failed has
an approved base version; its claim carries `failed_run: { run, reason }`, the number and trimmed
`failure_reason` of the task's newest delivery run (`null` when the reason is blank, and for every
other spec run; an older board's absent field reads as `null`). Every Spec handoff of that run, a
resume that restarts included, holds one `<failed_run run="<n>">` element with the escaped
reason. The spec-writer's instructions call it context on why the last delivery run failed: the
owner's note decides what changes, and the reason is never a requirement in itself.

In a redraft note, a line that begins after its indent with "Open choice, ask me:" leaves the choice
under the line before it to the owner: the spec-writer asks about it in its batch of questions,
offering the line's choices as options without the "(recommended)" mark and giving the marked one
as the question's recommendation, and never decides it. A line that begins with "Decision:" is the
owner's decision on the finding above it, and the writer follows it.

**The prototype.** For a task that changes what a user sees, the spec-writer judges from the
description and the code, saves the spec, then one static HTML page with `save_prototype` (`html` of
at most 60,000 characters, `states` of 1 to 20 labels, `kit_gaps` of 0 to 20 notes). The page is
stored in `spec_prototypes`, one row per spec version (`spec_id` primary key, deleted with its spec);
a later call of the same run replaces it, and it is refused before the run has saved a version. A
prototype belongs to its version alone: a redraft's version, a version the owner saves by hand and
an approval copy or change none. The pure `checkPrototype` (`server/src/modules/specs/prototype-check.ts`)
refuses the elements `script`, `iframe`, `object`, `embed`, `link`, `base` and `meta`, any `on…`
attribute, `javascript:`, `action` and `formaction`, and any URL that is neither `#fragment` nor
`data:image/…`. On a redraft the writer reads the earlier page with `get_prototype` (a spec run's
tool, the latest version's page) before `save_spec`, and saves again after it, changed or not, while
the task still changes a screen. A task with no screen change saves none and says so in `## Context`.
The prototype settles layout, hierarchy, wording and visual states; the spec's text settles focus
order, accessible names, announcements and every Then. `GET /api/specs/:id/prototype` answers a
version's `{ html, states, kit_gaps }`, or `not_found`. A delivery claim carries `spec.prototype`
(`null` when none). For the Plan, Build and Verify phases the runner writes the page to
`prototype.html` in the run directory, and the handoff holds a `<prototype spec_version characters
path>` element with one `<state>` per label and one `<kit_gap>` per note, never the page; each phase
reads the file only when it works on the screen. `get_decision` for `spec_review` also returns
`prototype` and `previous_version_had_prototype`, and the helper's review reports what the page
lacks against the text.

The runner (`runner/src/drafting.ts`) checks out a detached worktree of `origin/<base>` — no
branch, nothing is pushed — then runs one phase, `spec`: the spec-writer on Sonnet at high effort,
with Read, Grep, Glob and the board's `get_task`, `get_spec`, `list_projects`, `list_tasks`,
`read_task`, `save_spec`, `save_prototype`, `get_prototype`, `log_step` and `request_approval`. Its handoff carries the project's lessons when it has any (see "Spec lessons"), the task's description, and for a redraft the version and
the note, then `<base branch="<base_branch>" commit="<sha>"/>`: the worktree's full HEAD when the
handoff is built, at the first start and at a restart. Its instructions carry the Spec tab's
template word for word and tell it to ask every open question in one batch. The phase pauses,
blocks and resumes like any other.

_The scope of a redraft._ One text, held by the spec-writer's and the Review spec helper's
instructions, says that a redraft changes only what the note names, what the owner's answers in the
writing run decide, what a named change makes necessary and what a standing check (citations,
test-kind, live-code, could-fail) or the lint demands, with no rewording or tidying. The prototype
rule still applies, every change the note does not name is named in the closing paragraph, and a fix
that needs the owner's choice is still asked. On a redraft the lessons apply to the text written or
changed: a breach elsewhere is listed in the closing paragraph and left, unless that text also fails
a standing check.

_The resume refresh._ Every resume whose checkpoint stage is `spec` — the owner's answer or the
nudge after a block — first runs the Plan-stage refresh (see "The plan gate") before any
spec-writer process starts, resumes or restarts: fetch, write `spec-base.txt` if it is missing,
undo uncommitted paths, `git merge --ff-only origin/<base>`, remake the linked checkouts from the
claim's current links, run the setup command again. A failure of any step is a `step_failed`
block at `spec` with no process run. The refresh rewrites `excluded-paths.json` only because it
reuses the Plan-stage refresh; nothing in a spec run reads that file. The spec-writer has no
commits of its own, which makes the undo and the fast-forward safe. A run paused before
`spec-base.txt` existed gets it written at the refresh, from the HEAD before the fast-forward. The
spec run of a Start task runs no setup command, here or at prepare, and first gives an empty
origin its first commit (see "Start the project").

_The base-moved note._ Each time a spec-writer process starts, resumes or restarts, the runner
writes the worktree's HEAD to `spec-base.txt` in the run directory (a spec run never writes
`plan-base.txt`). When the refresh leads to continuing the spec-writer's session and HEAD differs
from that commit, the message starts with the same note the planner gets, ending "Check your
questions and your draft against these changes, and save the spec again with save_spec if it
changes."; the resume's own message follows unchanged. A session started afresh gets no note.

_The saved answer._ A resume whose message is not the nudge first writes it to
`pending-answer.json` as words, so a refresh that blocks keeps the owner's answer. A later nudge
resume delivers the saved words instead of the nudge and sends the runner `tool_call` event
`saved_answer`. The file is deleted as soon as the resume or restart returns.

`save_spec` is refused outside a spec run. A run's first save inserts the next version, linked
to the run and superseding earlier drafts; its later saves rewrite that version. It answers with
the lint in the Spec tab's words (`server/src/modules/specs/spec-lint-text.ts`), and moves no
card. The answer also lists the cited places missing from the run's worktree, read from
`runs.worktree_path`: a backtick-wrapped `path:line` or `path:start-end` in `## Context` and
`## Requirements` (headings in any case) whose file is not there or whose line is out of range.
The check is advisory: the spec is saved and approvable either way, and nothing is checked when
the run has no worktree path yet. It skips a `KEY:path:line` citation into a linked checkout,
text outside backticks, times such as `12:30`, and every other section; an absolute path, a
`..` segment, a directory and an unreadable file count as not there
(`server/src/modules/specs/spec-citations.ts`). `get_spec` in a spec run returns the latest version.

The runner ends a spec run whose phase succeeded with `run_end` `drafted`; the server moves the
card to Spec review if the run saved a version, and otherwise fails the run with "the
spec-writer saved no spec". The card's view carries a failed draft's reason until the next run.

## A title run

**Rephrase title** on the Spec tab queues a run of kind `title` for a card in Backlog or Spec
review; the card does not move, and neither does any other run's state, phase or numbering:
every lookup of "the task's latest run" (`moveFacts`, the card's approval, block and draft
failure, Cancel run, the board card's phase and PR) ignores `title` runs. Title runs are numbered
among themselves ("Title 1" in the Timeline, whose phase band and Cost row read "Title") and are
priced like any phase.

A title run has a claim lane of its own. `POST /api/runner/claim` takes an optional `kinds` list,
which defaults to `spec` and `delivery`, so a title run goes only to a claim that names it; the
daemon's main loop claims `spec` and `delivery`, and a second loop claims `title` and
`rephrase` only, so a title or rephrase run starts while another task's run is in progress. A queued title run whose card has left
Backlog and Spec review is cancelled at claim. A cleanup row goes to the loop that claims its run's kind.
Once either loop sees the runner's code move, neither sends a new claim request; the daemon waits
for each open claim request (at most the claim wait), hands on a main-loop start or resume,
carries out a cleanup, and ends a title claim failed with "the runner stopped" (a title claim is
never handed on), stops a title run in flight the same way, and exits 75. While the main loop
carries a run, a title lane that saw moved code claims nothing until the restart. The two loops
share one `Git`, which runs the steps that change a repository's remote refs or worktree list
(fetch, worktree add, prune and remove, branch delete) one at a time per repository, since two
fetches of one base collide on its ref lock; steps in different repositories still run at once.
A repository's queue is keyed by its canonical path (see "Paths by the OS's rules"), ignoring
case on Windows and macOS, so `D:\repos\pay`, `d:/repos/pay/` and `/d/repos/pay` wait in one.

### Managed projects

The board setting `board_project_key` (default `AIDP`; none is allowed), changed on the board's
Settings page or with `./run settings:set board-project`, is the key of the board's own project. The
runner reads it from `GET /api/runner/settings` before each piece of work; the variable
`BOARD_PROJECT_KEY` is ignored. A run on any other project is a managed project's: its key differs
from the setting ignoring case, which `isManagedProject` in `runner/src/managed-project.ts`
decides for the spec run and every delivery run. A change reaches the next piece of work, with no
restart. On a hosted board the route answers the key to a runner only when its owner is a member of
that project, and null otherwise.

For a managed project the repository must stay free of the board: no task key, API, project or
other board fact, no spec or plan file under `docs/superpowers/` (the spec and plan stay on the
board, which overrides a repository rule that says otherwise), while the project's own
documentation is still kept current. To say so:

- the handoff of the spec, Plan, Build and Verify phases carries
  `<managed_project base_branch="…">` before `<constraints>`, with the rule in words (the element
  `<managed_project>` is what the prompts below test for); the board's own project gets none;
- the spec writer writes no requirement that asks for a board mention or a spec or plan file; the
  planner lists no spec or plan file step; the builder writes no board mention, spec or plan file,
  copies no key, and keeps the documentation current. When Verify's failure names a commit by a
  `board mention:` evidence line, the builder rewords that commit's message without an editor
  (`git commit --amend -m`, or a rebase driven by `GIT_SEQUENCE_EDITOR` or `git rebase --exec`):
  the one exception to never rewriting history, for the commits named only; the runner pushes;
- the verifier reads the project keys with `list_projects` and the branch's diff and commit
  messages (`git log origin/<base_branch>..HEAD`). A mention counts only when it refers to this
  board (`keyboard` and `dashboard` never count); a task key counts only when its prefix is a
  project key the board returned. A mention, a key or an added spec or plan file fails the
  criterion the change serves, or the first, with evidence starting `board mention:` that names
  the file and line or the commit and does not quote the fact. The report, which is the pull
  request body, names no board fact either; the board does not check that;
- the pull request's title is the task's title alone and its body starts at the tested section,
  the Verify cuts or the `## Verify report` heading, with no key, run number or spec version, also
  when a send-back rewrites it. The local branch `board/<KEY>-r<run>` keeps its name for every project; the name sent to origin gets a numeric suffix when origin has taken it (see A delivery run).

Out of scope: text already in other repositories, a scan of the diff or report by the runner,
a key in the task's own title, and the generated-by line of a pull request.

### Run limits and claims

Each project has three settings, changed with `PATCH /api/projects/:key`, carried by every
project view and edited in the Runs section of its Settings page:

- `run_limit`, a whole number from 1 to 10, default 1: how many of the project's spec and delivery
  runs go at once;
- `run_image`: the image of an isolated run's container, or null for the board's default;
- `container_env`: at most 50 names (`^[A-Za-z_][A-Za-z0-9_]*$`) of runner variables that the
  project's containers are given. Only names are stored. Refused, ignoring case: `RUNNER_KEY`,
  `SECRETS_KEY`, `DATABASE_URL`, `PORT`, `CLAUDE_CODE_OAUTH_TOKEN`, `BOARD_*`, `ANTHROPIC_*`,
  `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `PATH`, `HOME`,
  `CLAUDE_CONFIG_DIR`, `NODE_OPTIONS`, `GIT_CONFIG_*` and `DOCKER_*`.

A spec or delivery run is **isolated** (carried in a clone and a container of its own, see
"Isolated runs") when `run_limit` is above 1 at its first claim. The mode is stored in
`runs.isolated` and kept through every resume; a run claimed before the column existed is not
isolated.

The daemon has one main loop for `spec` and `delivery` work and no limit of its own: it carries
every claim it is given at once, so no run waits in the runner for another run to end. A claim for
a run it still has in hand is carried out after the earlier carry has ended. The help lane (three
at once, helps and ideas runs together, shared by every run) and the title lane (one) are not
multiplied. A stop signal reaches every run; each run in hand is blocked as `runner_stopped` and
the daemon ends once all of them have ended. No limit applies across projects.

The server's claim holds the project's rules, so they hold for any runner: a start or resume claim
takes the oldest queued run (`queued_at`, then `created_at`) whose project has fewer than
`run_limit` spec and delivery runs `running` and, for a run that is not isolated, no other run that
is not isolated `running`. Both rules are part of the select, so a held-back run never uses up one
of the claim's attempts. After the pick the claim takes `pg_advisory_xact_lock` on a hash of the
project id (`hashtextextended(project_id::text, 0)`), held to the end of its transaction, and
checks the rules again at READ COMMITTED, so it sees a run another claim committed while it
waited; a failed check moves to the next candidate. A hash collision only makes two projects'
claims wait on each other. No `projects` row is locked. Cleanup, `title` and `rephrase` claims
skip both the rules and the lock. Which runner may take which work is under "A local board's
runners" and "A hosted board's runners". A claim subscribes to the bus before its first attempt and keeps
the subscription through its wait. A start or resume claim carries `isolation`
(`{ run_image, container_env }`, the project's current ones, or null); a cleanup claim says
whether the run was `isolated`.

A change of `run_limit` takes effect at the next claim: in its own transaction it publishes
`run.queued` and `task.updated` for each task of the project with a queued spec or delivery run.
Lowering it stops no run.

Every path that stops a spec or delivery run being `running` (the `block` and `run_end` effects,
a cancelled run included, opening an approval or a question, the sweeper's loss of a run)
publishes `run.queued`, which wakes a waiting claim, and `task.updated` for each task of the
project with a queued spec or delivery run; a claim of such a run publishes `task.updated` for
the others too. The task view carries `waiting_for`: `{ keys, one_frees }` while the claim's rules
hold back the task's queued run, else `null`. `keys` names the tasks of the runs that hold it,
longest-running first: at or over the limit all of them (except that at exactly the limit a run
that is not isolated, held also by another such run, names only that one), below it only the other
run that is not isolated. `one_frees` says that the end of any one named run lets it be claimed.
The open card shows one line below its state line: "Waiting for KEY's run to finish.", "Waiting
for one of these runs to finish: KEY, KEY." or "Waiting for runs to finish: KEY, KEY.", announced
through the status region when it appears or changes while the card is open.

A help lane carries helps beside these. Once the code has moved, the guard refuses every tool call,
the result-saving one included, so a running help could not finish: the daemon stops each running
help's process at once and reports it failed, "runner restarted", which closes its Help phase
failed and interrupted. A help claimed after the move is given back with
`POST /api/runner/helps/:id/release`, which queues it again for the new daemon's claim. Helps are
never handed on through `handoff.json`, so they cannot lose or delay a handed-on start or resume.

The runner checks out a detached worktree of `origin/<base_branch>` and runs one phase, `title`,
with the agent `title-writer` on Sonnet at medium effort. Its tools are Read, Grep, Glob and the
board's `get_task`, `suggest_title` and `log_step`: no edit, Bash, Agent or `request_approval`, so
it never asks the owner. `suggest_title` takes a one-line `title` (1–200 characters) and a
one-line `reason` (at most 300), is refused outside a running title run, and stores one artifact
of kind `title` with `data` `{ title, reason, decision: null }` that later calls in the run
rewrite. It changes no task field.

A title run is never paused, blocked or resumed. The runner ends it `suggested` when the phase
succeeded; the server then marks the run succeeded if an artifact was stored, and otherwise failed
with "the title agent suggested no title". A failed phase fails it with "the title phase failed",
a cancel ends it cancelled, a stopped daemon fails it with "the runner stopped", and the sweeper
fails a run with no heartbeat for 90 seconds with "the runner was lost". A phase a cancel or a
stop left open ends failed and interrupted with the run. None of these moves the card. A failed
run's runner learns of it in its heartbeat's cancel list and stops its process.

The task view carries `title_suggestion`, read from the latest title run: `working` while one is
queued or running, `ready` with the title and reason while its artifact is undecided, `failed`
with the reason, otherwise `null`. Four actions serve it, each answering 409 outside Backlog and
Spec review (stop-title excepted): `rephrase-title` (also 409 while a title run is queued or
running), `stop-title` (cancels a queued run at once, or asks the runner to stop a running one),
`accept-title` with `{ title }`, which sets the title to that text and the artifact's `decision` to
`accepted` in one transaction, and `discard-title`, which sets `discarded`. `PATCH /api/tasks/:id`
changes `title` only in those two states.

The Spec tab opens with a Title field above Description, with Save title and Rephrase title; in
other states the field is read-only. While a run works, Rephrase title gives way to "Suggesting a
title…" and Stop; a ready suggestion shows an editable "Suggested title" field with its reason as
the hint, Accept title and Discard. An edited, unsaved title is saved first. The status region
announces "Suggesting a title.", "A title is suggested: …", "Title saved.", "Suggestion stopped.",
"Suggestion discarded." and a failure; Rephrase title moves focus to Stop, Stop and a finished run
return it to Rephrase title, and Accept title and Discard move it to the Title field. An empty
title shows "Enter a title.", is marked invalid and takes focus.

## Isolated runs

An isolated run works in a clone on the runner's machine, and its processes run in a Linux
container of its own. Helps, title, rephrase and ideas runs are never isolated, and a run that is
not isolated is carried out as the rest of this document says, with the owner's Claude login.

**Mirrors and clones.** The runner keeps a mirror of each project an isolated run touches at
`<BOARD_HOME>/repos/<KEY>`, a project with its own path included, made from
`<GIT_CLONE_BASE>/<github_repo>.git` with the runner's git credential; a folder already there is
reused when it holds the same repository. Where another run adds a worktree, an isolated run
makes a self-contained clone (no alternates) at the same path: `origin` is GitHub,
`origin/<branch>` is as the mirror last fetched it from GitHub, and `core.autocrlf` is false. A
send-back's clone is on the continued branch, and linked checkouts are clones at their usual
paths. Nothing is written to a project's own repository path. The runner's git steps run on its
own machine with `core.hooksPath` and `core.fsmonitor` turned off, so nothing a clone's
configuration names runs there. The clone's branch is copied into the mirror at every pause, block
and end, and before the clone is removed, so unpushed commits are kept. A lost clone is made again
from the mirror, as a lost worktree is (see "A lost worktree").

**The image.** `runner/container/Dockerfile` defines the default image, `aidp-run-default`: git,
Node 26, Claude Code of the tested series, a Docker daemon, Chromium's system libraries and what
the hooks' imports resolve to, run as a user that is not root. The runner builds it when first
needed and again when its inputs change (the Dockerfile, the Claude series, the `tsx` version),
one build at a time, and labels it `board.image` with their hash. A project's `run_image` is taken
from the local store, or pulled when absent. It must be built `FROM` the current default, which
the inherited label says; one that is not is pulled once more, then blocks the run.

**The container.** Each isolated run has one privileged container, `board-run-<run id>`, with a
Docker daemon of its own, so ports published inside it never bind on the runner's machine, and the
machine's Docker socket is not mounted. It mounts the run's clone (`/board/worktree`), its linked
checkouts read-only (`/board/linked/<KEY>`), its run directory (`/board/run`), its Claude session
files (`/board/claude`), the board checkout's `runner` and `platform` code read-only and a volume
of its own for the private daemon's storage; never the checkout's root, a `.env`, a home directory
or a project's repository path. On Linux the container's user takes the runner's user and group
ids, so what it writes is the runner's to read, change and remove.

**What runs in it.** Every Claude Code process of the run's spec or delivery phases, with its
hooks and Bash calls, the setup and test commands, the command check and a Start task's program
check. The runner, its git steps and the board stay on the runner's machine. The runner's paths in
a prompt are replaced by the container's; the board keeps the runner's paths. The run directory's
`settings.json` names the container's Node and `board-cli.mjs`, and `linked.json` keeps the
runner's paths, which the hooks read as `/board/linked/<KEY>` (`BOARD_LINKED_DIR`). The hooks run
the mounted code, whose fingerprint equals the runner's.

**Environment.** A process gets the image's own environment plus a listed set, and nothing else of
the runner's. Claude Code gets the phase's board variables, its two Claude settings,
`CLAUDE_CODE_OAUTH_TOKEN` (on a local board the token of the project's Claude account, asked for
from the board before each process; on a hosted board the registered runner's own
`BOARD_CLAUDE_TOKEN`, never sent to the board) and the names in `container_env` with the runner's
values. A setup or test command gets those names, a temporary `BOARD_HOME` and, for a test
command, `BOARD_TESTS_PASSED_AT`, and never a token. A session and a setup or test command also
get `CHARTER_SKIP_PLUGINS=1`, which replaces the runner's value when `container_env` lists that
name. The values go to the launcher in the
container (`runner/src/container/launch.ts`) on stdin, so none is in a `docker` command line. A
local board ignores `BOARD_CLAUDE_TOKEN`: the runner daemon prints one line saying so, and takes
the variable out of its own environment, so it reaches no process the runner starts on its own
machine. An isolated run on a local board whose project signs in with the machine's login blocks:
it needs a Claude account. An agent's own Bash calls are part of its Claude Code process and see
the token, so an agent that prints its environment can put the token in an event; the board and
the runner write it nowhere themselves.

Commits made in the container carry the author name and email git resolves for the project's
repository on the runner's machine. The container's git configuration alone rewrites
`ssh://git@github.com/` to `https://github.com/`. The container gets no GitHub token, SSH key or
credential helper, so a private repository cannot be fetched there.

**Reaching the board.** For a board on the runner's loopback, a forwarder on the container's own
loopback takes the board's port, so the request's `Host` is unchanged. It leads to
`host.docker.internal` on Docker Desktop, and on Docker Engine to a unix socket in the run
directory that the runner serves. Neither the board nor the runner listens on any address another
machine can reach.

**Life of a container.** It is made when the run first needs it. A pause, cancel, daemon stop,
timeout or context ceiling stops it, which ends every process in it; a paused or blocked run keeps
it, stopped, with its clone, and a resume starts it again. One left running by an earlier daemon
is stopped before the run goes on. One that is gone, was made from an image other than the
run's current one, or mounts other linked projects than the run now has, is made again (keeping
the clone, the sessions and the storage volume), setup runs again and the same session continues.
What setup adds to the clone then is the runner's own; the build's uncommitted paths stay the
build's. When a run ends or is cancelled, once the board has
accepted it, the runner removes the container, its volume and the clones; the default and project
images stay. A removal that fails is logged and changes no outcome. A starting daemon stops the
running containers of this `BOARD_HOME`'s runs that it does not take over.

**When a run cannot be isolated** it blocks, naming the cause, and Resume tries again; it never
runs on the runner's machine instead. The causes: no Linux container engine, no Claude account
chosen (a hosted runner: its `BOARD_CLAUDE_TOKEN` unset), a listed name with no value, an image that cannot be built, pulled or used, a socket path
that is too long, and a mirror or clone that cannot be made.

**The container suite.** `runner/tests/integration/containers/` runs real containers with a
stand-in for Claude, as the `containers` project of the runner's tests, so `./run check` includes
it wherever a Linux container engine answers. Elsewhere it is skipped and says why, except on
Ubuntu CI, where a skip fails. It labels what it makes `board.suite` and removes all of it. Its
files run after the other projects' files, so its containers do not slow their tests.

## A rephrase run

**Rephrase description** on the Spec tab suggests a clearer description from the project's code.
`POST /api/tasks/:id/actions/rephrase` queues a run of kind `rephrase` for a card in Backlog or
Spec review; it holds the description as it stood in `runs.base_md`, is numbered among the task's
rephrase runs ("Rephrase 1" in the Timeline, whose phase band and Cost row read "Rephrase"), and is
priced and bound by `budget_usd` like any run. The card does not move, and every lookup of "the
task's latest run" reads only spec and delivery runs, as for a title run. The request is `409` in
any other state or while a rephrase run is queued or running, and `400 validation_error` with
`details.field` `description_md` when the description is blank. Queuing marks the task's pending
suggestion `replaced`.

A rephrase run uses the title lane (claim `kinds` accepts `rephrase`) and the title run's rules:
a queued run whose card has left Backlog and Spec review is cancelled at claim; the run is never
paused, blocked or resumed. The runner checks out a detached worktree of `origin/<base_branch>`
with the linked checkouts and no setup (stages `prepare`, then `rephrase`), creates no branch,
pushes nothing and removes the worktree when the run ends. It runs one phase, `rephrase`, with the
agent `rephraser` on Sonnet at medium effort in default permission mode. Its tools are Read, Grep,
Glob and the board's `get_task`, `save_suggestion` and `log_step`: no edit, Bash, Agent or
`request_approval`. The handoff carries the key, the title and `base_md` as the description. The
prompt tells it to read the code, rewrite the description clearly, add which code is involved,
what it does today and what the change touches, keep the owner's intent and decide nothing the
owner did not, say where it is unsure, suggest the description only, change no file and finish
with one sentence.

`save_suggestion` takes `body_md` (1–100,000 characters), is refused outside a rephrase run and
when its phase is not running, and writes `runs.suggestion_md`; a later call overwrites it. It
answers "Saved the suggestion." and changes no task field. The runner ends the run `suggested`
when the phase succeeds; the server then marks it succeeded with `suggestion_status` `pending`,
or fails it with "the rephraser saved no suggestion". A failed phase fails it with "the rephrase
phase failed", a cancel ends it cancelled, a stopped daemon or a failed git step fails it ("the
runner stopped", "the rephrase run could not go on: …"), and the sweeper fails a run with no
heartbeat for 90 seconds with "the runner was lost", interrupts its phase and queues a cleanup.
A phase a cancel or a stop left open ends failed and interrupted with the run, and a `run_end` that
arrives after the run has ended changes nothing. None of these moves the card.

While a rephrase run is queued or running, `draft-spec`, `redraft` and approving a spec answer
`409 conflict` with `details.reason` `rephrasing`; saving the description and saving a spec by
hand stay allowed. `POST /api/tasks/:id/actions/cancel-rephrase` cancels a queued run at once, or
sets `cancel_requested` on a running one, whose runner reports `cancelled`; it is `409` with none
in flight. `POST /api/tasks/:id/suggestion/accept` with `{ description_md }` (1–100,000
characters and not blank, the suggestion as shown, edited or not) sets the description and marks the pending
suggestion `accepted` in one transaction; `POST /api/tasks/:id/suggestion/discard` marks it
`discarded` and leaves the description. Both are `409` outside Backlog and Spec review or with no
pending suggestion.

The task view carries `rephrase`, read from the latest rephrase run: its `status`, its
`failure_reason` when it failed, and while a suggestion is pending `suggestion` with `body_md` and
`stale`, true when the description now differs from the run's `base_md`.

The Spec tab shows **Rephrase description** beside Save description in Backlog and Spec review. An
edited, unsaved description is saved first; a blank one is marked invalid with "Write a
description first; the rephraser works from it." and takes focus. While a run is in flight the
button gives way to "The rephraser is reading the code." and **Cancel rephrase**, and Draft spec on
the Spec tab, and Send answer and the step buttons of the spec gate on the Approvals tab, are
disabled and described by "Wait for the rephrase to finish, or cancel it." A pending suggestion appears beside the Description, stacking below it at narrow widths,
under the heading "Suggested description", in an editable "Suggestion text" field with **Accept
suggestion** and **Discard suggestion**, and "Written from an earlier version of your
description." when stale. Accept with the field blank sends nothing: the field is marked "Write
the text to accept, or discard the suggestion." and takes focus. A failed run shows "The last rephrase did not finish: <reason>." until
the next starts; a cancelled one shows nothing. The status region announces "A suggested
description is ready.", "Description replaced with the suggestion." and "Suggestion discarded.";
Rephrase description moves focus to Cancel rephrase, and Accept, Discard and Cancel rephrase move
it to the Description field. These controls have not been tried with a screen reader or at 200%
zoom.

## A delivery run

The runner creates a worktree under `~/.aidp/worktrees/<run>` on `board/<KEY>-r<n>` from
`origin/<base>`, and the name it sends to origin may carry a suffix, as below. It also makes a run directory under `~/.aidp/runs/<run>` holding the agents, the
hooks, the MCP configuration, the event buffer and the files Build may change. A run goes through
stages — `prepare`, `plan`, `build`, `tests`, `verify`, `push`, `pr` — with up to three Build →
tests → Verify rounds, or four when a failed Verify on attempt 3 judged a Build the runner
started. A report with no `fail` pushes the branch and opens the pull request, or takes one
already open for the branch. On a runner with neither a GitHub token nor `gh` (see "GitHub") the
`pr` stage looks for no pull request and opens none: the run ends `review` with its branch and no
`pr_number` or `pr_url`, which the board accepts (a `review` end with one of the two and not the
other is refused), and the card waits in Review on its pushed branch until the owner attaches a
pull request opened outside the run, or marks it done. The worktree is removed when the run ends.

**The name sent to origin.** The local branch and the worktree never change name; only the name
sent to origin, the remote name, can. Before the worktree is made, a run that is not continuing
lists origin's branches (`git ls-remote --heads origin`, exact names) and takes
`board/<KEY>-r<n>` when origin lacks it, else the first of `-2`, `-3`, … it lacks. When the name
differs, the runner sends a `branch_named` tool call whose target names both names, and the server
saves the remote name in `runs.branch` at once; the claim of a resumed run carries it as
`remote_branch`, so a Resume uses it for the send, the pull request lookup and the run's end. The
`push` stage first fetches the remote name: a branch absent from origin, or whose tip is the run's
own, is sent to as it stands. A tip is the run's own when it equals HEAD, or is an ancestor of HEAD
that `origin/<base>` does not already hold; any other tip is someone else's, and the runner takes a
free name as above, so a run blocked at the push on a taken name gets through on Resume. A
differing name goes out as `<local>:<remote>`; nothing a run that is not continuing sends is
forced, leased or deletes a branch. A failed listing or fetch blocks the run like any git step. A
continuing run asks for no name and sends with its lease. When the name has a suffix, the pull
request body holds one sentence saying the usual name was already taken on origin, with no key,
run number or spec version.

**The Build context ceiling.** A Build session that has grown long is ended and continued in a
fresh one, so that every message does not read an ever larger context again. The runner reads
the board setting `context_ceiling_tokens` (a positive integer, default 150000, on the board's
Settings page; the variable `CONTEXT_CEILING_TOKENS` is ignored; the other phases, helps and title
runs are never ended by it). The context of a main-session message is its `input + cache_read +
cache_write` tokens; a subagent's usage does not count. Once a message's context reaches the
ceiling, the runner reads HEAD (the reference). A later message ends the process, as a pause does
(SIGTERM, then SIGKILL after the stop grace), only when it asks for a tool (`stop_reason`
`tool_use`), HEAD differs from the reference, and the worktree holds no uncommitted path other than
those in `excluded-paths.json`: so a session ends after a commit, with a clean tree, at a message
that asks for a tool, and a closing paragraph or result is never cut. The reads are
`git rev-parse HEAD` and `git --no-optional-locks status --porcelain -z --untracked-files=all`, so
they take no lock the builder's own git calls could meet; a read that fails leaves the process
running. A resumed process follows the same rule, since no state passes between processes. A
pause, a cancel or a shutdown wins over a pending ceiling stop, and each is checked again before
the next session starts.

The next session is a new session id in the same Build phase row (same phase id and attempt, an
empty baseline, the reported costs and the interrupted flag kept; one `phase_start` with
`resumed: true` records it). Its prompt is the Build handoff built again, then a note: the commits
on the branch since the merge-base with the base branch (oldest first, at most 100), the builder's
uncommitted paths (at most 100, with a warning that the cut tool may have left them half written
or written them after the check), the ended session's last assistant text cut to its last 4000
characters, and an instruction to continue from the first plan step the commits do not cover. The
runner sends a `tool_call` event `context_ceiling` per rollover, and writes `rollover.json` in the
run directory before the checkpoint that names the new session; it is cleared when the phase ends.
When Resume finds that session gone (the runner's code moved during the ended session, or a
shutdown stopped the new session before it wrote a message) and the record names it, the runner
starts another rollover from what git shows then, and does not fail the run with `SESSION_GONE`;
a gone session with no such record fails as before. The budget (`--max-budget-usd`) is per
session, so a Build with rollovers can spend more than one budget in all.

**How the lint reads Requirements and Acceptance criteria.** Items only: a list marker at column
0 followed by text. A line that starts with whitespace continues the item above it, joined with a
newline that keeps its indentation, and ids and parentheses are read from the item's first line
only. Every other non-blank line there, a lead-in sentence or a line of a fenced block, is a
`prose_in_list` finding with the section and the line, which blocks approval. Open questions
still reads every non-blank line.

**The owner check.** A criterion that no agent in a run can check, such as one that needs a
browser, carries the word `owner` in its parentheses: `- AC5 (R3, owner): Given … Then …`. The
spec parser stores `owner: true` on it (a criterion stored without the field reads as `false`);
`owner` is not a requirement reference, so `(owner)` alone still gets
`criterion_without_requirement`. Any other token in the parentheses that is not `R<n>` — `Owner`,
`ownr`, `r1` — is an `unknown_marker` finding, which blocks approval like any lint finding; empty
tokens left by stray separators are ignored. The verifier gives every criterion one of
three verdicts here (a fourth, `withdrawn`, is below) through `save_report`: `pass` or `fail` for an ordinary criterion, and for an owner check
`fail` when it can see the work is wrong and otherwise `owner`, with the evidence of what it did
check. `save_report` refuses `owner` on an unmarked criterion (`owner_on_unmarked_criterion`)
unless its evidence, with leading whitespace removed, starts with `not checkable in a run:`
(matched exactly, in lower case), and refuses `pass` on an owner check (`pass_on_owner_check`),
saving nothing. The verifier gives that prefix, then the reason, in exactly two cases: (a) the
criterion needs something that none of these routes holds: the branch's files and diff, the test
output, a command run on the branch's tree, the build summaries and build reports, or the board through `list_tasks`
and `list_proposals` (work it can see is wrong still fails); (b) its Then depends on an outcome no
run can force, such as a flake showing, and the criterion's base-run entry in `<build_reports>`
shows that the runs the criterion asks for were made, with runs at least the number it asks for. A
case (b) criterion with no such entry, or whose entry shows fewer runs than asked for, fails, with evidence starting `no base-run
report:`; a report in a legacy Build's summary stands in for a missing entry here as below. The spec-writer is told four things about evidence: a criterion's evidence is something a
run holds while Verify runs (the branch's files and diff, the test command's output, a command run
on the branch's tree, the build's closing paragraph, or the board); a criterion that needs a run on
the base's code or the base commit says that the builder makes the run and saves it with
`save_build_report`, with the criterion id, the command, the base commit, the counts and the quoted
result lines; it never writes a criterion whose Then holds only by chance, an attempt to reproduce
one being a requirement the builder reports on, with no criterion, and the criterion going on a
deterministic proof; and it never writes a criterion on the session's review, which no run writes,
but asks for the build's closing paragraph instead. The test-kind check, one constant shared by the spec-writer, the planner and the Review spec help, adds a fifth: a criterion that names a kind of test doing an act, such as pressing a button or driving a browser, needs a test of that kind able to do the act in the workspace it names. The code shows it, as an existing test that does the act or a dependency in the workspace's package manifest or test configuration; a test of a pure helper behind the act does not prove it. When the check fails, the spec-writer moves the criterion to a test the repository can run, or asks the owner to choose between adding the test tooling as a requirement and an owner check. The Review spec help raises an `uncheckable` blocker with the lacking place as evidence. The planner, for a spec already approved, does not ask through `request_approval`: its summary names the criterion and offers the three options, at confidence below high, and asks for an answer in words at the plan gate; the revised plan withdraws the criterion by quoting that worded answer. The live-code check, a second constant shared by the same three agents, adds a sixth: the board's own processes run from the board's own checkout, never the branch under build, so a criterion whose Then can be seen only in what such a process makes or does while the run is in progress can never pass Verify by a change on the branch. The branch's code runs only in commands on its tree, such as the test command, so the criterion is settled by a test of it that the test command runs. When the check fails, the spec-writer moves the criterion to such a test, or asks the owner to choose between an owner check and dropping it, and never chooses alone. The Review spec help raises an `uncheckable` blocker with the criterion's id and the path:line where a board process makes what the Then reads. The planner, for a spec already approved, names the criterion and offers three options (a named test of the branch's code, an owner check, or drop it), asks for an answer in words at the plan gate, and withdraws the criterion in the revised plan by quoting that worded answer. The could-fail check, a third constant shared by the spec-writer and the Review spec help, adds a seventh: it asks both whether a criterion can fail, by naming the change to the code that would make its Then false and what would catch that change, and whether a correct build can meet it. The spec-writer lists in `## Context` how each criterion fails, rewrites a criterion that fails the check, and, when nothing would still catch a change, asks the owner to choose between an owner check and dropping the criterion; when no rewrite gives a criterion a correct build can meet, it asks to restate the requirement or drop the criterion. It never chooses alone. The Review spec help raises an `uncheckable` blocker, and reports a criterion the test-kind or live-code check already catches once, under that check. A report with no `fail` criterion and no
`dropped` note entry opens the pull request whether the rest are `pass` or `owner`; one `fail`, or
one `dropped` entry (a report saved by an older board, without `notes`, has none), starts the next Build round, and
a failed Verify on attempt 3 starts one more Build, attempt 4, when the Build it judged was started
by the runner (the failing report is `test_command`, `files_gate`, `base_conflict` or `no_commit`);
otherwise it ends the run `failed`, and so does any failed Verify on attempt 4, so a run never goes
past attempt 4. The reason is `verify failed on attempt <n>, after <v> Verify run: <ids>` (`runs`
when <v> is not 1), where <v> counts the distinct phases among the run's `verify_report` artifacts,
so a Verify that saved its report twice counts once, and <ids> are the failing report's criteria
whose status is `fail`, in report order (the first 20, then `, and <k> more`). When any note entry
is `dropped`, `1 note point dropped` or `<n> note points dropped` follows the ids after `; `, and
stands alone when no criterion failed. A Build round that a failed Verify started and that changed
nothing ends the run `failed` before the tests stage (conditions in "The tests stage on the current
base"), with that reason followed by `; the build on attempt <n+1> changed nothing: <summary>`, the
round's summary cut to its first 1,000 characters, or `changed nothing and gave no summary` when
the summary is empty. A build with no
commit that ends the run gives `the build made no commit on attempt <n>`. A failing test command is
not a criterion failure: see "The tests stage on the current base". The owner sees what is left to
them as a sentence — "1 criterion is yours to check: AC5." or "2 criteria are yours to check:
AC5, AC6." — before the report table in the pull request body and above the table in the card's
PR tab, which also counts `owner` note points: "1 criterion is yours to check: AC3, and 2 note
points.", or "1 note point is yours to check." when no criterion is left to the owner. There an `owner` verdict is a `warning` badge with the text `owner`. The planner's check
for an owner-check criterion names the hand check, plus whatever a run can still check. The board
records no result of the hand check.

**The proofs in the report.** `save_report` takes a `proofs` array of at most 200 entries, `{
criterion, test, proof, build_attempt?, run? }`, rejecting unknown fields and stored in the
report's `data`. It lists every test written for a criterion that the diff adds or changes. `test`
is 1 to 500 characters, the test's name as the build report names it. `proof` is `entry` or `none`:
`none` marks a test no saved entry proves under the verifier's rules, an entry that exists but is no
proof included. `build_attempt` (required with `entry`) and `run` (a run of the same task with a
smaller number than this run's) are allowed only with `entry`. In a delivery run's running Verify
phase `proofs` is required (`missing_proofs`; an empty array means the diff adds or changes no such
test); elsewhere it is optional, and a given `proofs` is always checked. The check is a pure
function, `checkProofs` in `server/src/modules/mcp/proof-check.ts`, which imports nothing from
`db/`; the tool loads the task's `build_report` artifacts and `foldSavedTests` folds them as the
runner does (a later entry for a name replaces the earlier within a Build phase; phases of one
attempt fold together). Refusals, saving nothing: `unknown_proof_criterion`;
`pass_with_unproved_test` (a `none` on a criterion with verdict `pass` or `owner`, naming the
criterion and the first such test; `fail` is accepted); `proof_not_saved` (the named run or
attempt has no entry of that name, after trimming and undoing the handoff's `&amp;`, `&lt;`, `&gt;`,
`&quot;`); `proof_is_cannot_run`. The report body adds a Tests table after the criteria table when
`proofs` is not empty.

**The owner's notes in the report.** `save_report` takes an optional `notes` array of `{ note,
point, status, evidence }`, stored in the report's `data`; a report saved without it reads as having
none. `note` is `approval` (the spec's approval note) or `plan` (the plan's note, as `planNote`
gives it); `point` quotes the point, whole or as one unbroken excerpt, with no ellipsis; `evidence`
is not empty. `kept`: the branch keeps the point. `dropped`: it does not, or keeps only part of it.
`ruled_out`: the plan names the point and says why it is ruled out, and the evidence gives the
reason; only an approval-note point gets it. `owner`: no run can check the point, and the evidence
starts `not checkable in a run:`. `save_report` reads the approval note from the spec version the
run works to, and refuses, saving nothing, with these findings, each naming the entry as
`notes[<n>]` (or the note, for the first two): `unknown_note` (an entry on a note the run lacks),
`missing_note` (a note the run has with no entry), `point_not_found` (a `point`, whitespace
collapsed, empty or absent from its note collapsed; the handoff's escaped `&lt;`, `&gt;`, `&amp;` form
matches as well as the raw one), `ruled_out_on_plan_note` and `owner_note_checkable`. The body
ends with an `Owner's notes` table (Note, Point, Verdict, Evidence; `✔ kept`, `✘ dropped`,
`⊘ ruled out`, `👁 owner`), written only when `notes` is not empty. The verifier lists every point
of both notes, judging each point the plan kept and each it never mentions. The send-back note
(`<changes_note>`) and the Re-run note stay context: their points go in the summary, with no
verdict. The card's PR tab shows the latest report's `notes` in a table captioned `Owner's notes`
under the `Verify report` table: column headers Note, Point, Verdict and Evidence, the Note cell
`Spec approval` or `Plan approval`, and a `Badge` whose text is `kept` (success), `dropped`
(danger), `ruled out` (neutral) or `owner` (warning); it adds no control or heading, and a report
without `notes` shows no such table.

**Withdrawn criteria.** When the owner drops or changes an approved criterion in words at the
plan gate, `save_plan` takes an optional `withdrawn` list of `{ criterion, answer }`, stored in
the plan's `data` (a plan saved without it reads as an empty list). `answer` quotes the owner's
words, whole or as an excerpt. The quote check collapses whitespace: every run of it, line
breaks included, becomes one space on both sides and trims them, then looks for the answer as a substring of
any worded plan-gate answer on the run's spec version, from any delivery run of the task, this
one included. `save_plan` refuses, saving nothing, with these findings: `unknown_withdrawn_criterion`
(an id the spec lacks), `duplicate_withdrawn_criterion`, `withdrawal_without_gate` (confidence
`high` with a non-empty list, since a withdrawal takes effect only once the owner approves),
`withdrawn_criterion_with_check` (a withdrawn id with a row in the checks) and
`withdrawn_answer_not_found`. A withdrawn criterion needs no check. The rendered plan ends with
`Withdrawn by the owner:` and one `- <id> — <answer>` line per entry. The verifier gives a
criterion the verdict `withdrawn` only when the run's accepted plan (the newest plan of the run
that counts as accepted, below) lists it; `save_report` refuses `withdrawn` otherwise
(`withdrawn_not_in_plan`) and refuses any other verdict on a withdrawn criterion
(`withdrawn_criterion_judged`). The server writes the report's own `withdrawn` list into its
`data`, from the accepted plan; the agent cannot supply it. The report body and the pull request
body show `⊘ withdrawn` and a block `Withdrawn by the owner at the plan gate:` with one line per
entry, after the owner sentence and before the table; the PR tab shows a `neutral` badge with the
text `withdrawn` and the same words as a paragraph and a list above the table. A report with
`pass`, `owner` and `withdrawn` verdicts and no `fail` opens the pull request.

**A project's repository path, per machine.** A path is a fact about one machine. The server
names its machine with `MACHINE_ID` (`Config.machineId`: the trimmed value, else the host name),
and table `project_paths` (`project_id`, `machine_id`, `repo_path`; primary key (`project_id`,
`machine_id`), unique (`machine_id`, `repo_path`)) holds at most one row per project and machine;
`projects` has no path column. Every project the server returns carries `repo_path` and
`repo_kept` worked out for its own machine: the machine's row and `repo_kept: false`, or, with no
row, the board's clone `<home>/repos/<KEY>` exactly as `RepoKeeper.folder` returns it (not resolved)
and `repo_kept: true`. Two machines sharing one database set different `MACHINE_ID`s, and a machine
with no row for a project needs no path typed to start working on it: its runner makes its own
clone. Migration 035 wrote one row, for the machine that ran it, for each project that kept its own
clone.

A `repo_path` is accepted when it is absolute by the rules of the
OS the server runs on (a drive or UNC path, with `\` or `/`, on Windows; a path from `/`
elsewhere), and stored as the folder's real path from Node's native `realpath`: long names instead
of 8.3 short ones, the case the disk holds, symlinks resolved, no trailing separator
(`server/src/modules/projects/repo-path.ts`; the rules are `AppDeps.paths`, so the suites inject
their own). Each refusal is a `400 validation_error` on `repo_path` with a `details.reason`:
`not_absolute`; `taken`, with `details.key` naming the project that has it; `not_a_directory`;
`not_git`. Paths are compared as folders, case-insensitively when the server runs on Windows or
macOS: a new path against each other project's view on this machine (its row, or its kept folder when it
has none), each through its real path where that still resolves and its text where it does not
(one whose clone is gone), and this comes before `not_a_directory`, so such a path is still `taken`.
Rows of other machines are not compared. A unique violation on (`machine_id`, `repo_path`) after the
check, a race lost to another request, answers the same `taken`.
At registration a remote not pointing at `github_repo` is refused on `github_repo`, with reason
`remote_mismatch`. Two paths inside one repository are not told apart (AIDP-272).

`PATCH /api/projects/:key` takes `repo_path` too, and acts on the answering server's machine only:
a path string inserts or replaces this machine's row, `null` deletes it (after making sure the
board's clone exists), and other machines' rows are never read or changed. In one transaction
holding the project's row `FOR UPDATE`, a path that is the same folder as this machine's current
one changes nothing; any other is
refused, before anything is written, with `409 conflict`, `details.reason` `run_in_flight` and
`details.task` (the first task's key, by number) while the project has a run queued, running,
paused or blocked of any kind, a run whose cleanup the runner has not claimed (`pending
'cleanup'`), or a help queued or running; also while it has an ideas run queued or running, or an
idea's help in flight, where `details.task` reads `Ideas run <n> of <KEY>` or `A help of <KEY>`;
and on `repo_path` when the new path fails the checks
above, is not a git repository (`not_git`), has no remote pointing at the project's `github_repo`
(`remote_mismatch`), or does not resolve the project's setup command (`setup_command`, unless the
same request replaces it) or any of its test commands (`test_command`, with `details.name`), or
when there is no shell to check them with (`no_shell`). A paused or blocked run is ended by Cancel
first. Every insert of a run or a help (`queueDeliveryRun`, `queueSpecRun`, `rephraseTitle`,
`rephraseDescription`, `HelpService.create`, `HelpService.createForDecision`) first takes `FOR KEY
SHARE` on its project's row (`lockProjectOfTask`), after its task's lock: a change of the path waits
for such an insert and then refuses it as in flight, or the insert waits for the change and the
run is claimed on the new path. Changing the setup command or `batch_suggest` alone is never
refused this way.

The Projects page shows each project's `Repository path: <path>` with an `Edit repository path of
<KEY>` button, which opens a form (`Repository path of <KEY>`, hinted "The absolute path of the
repository's clone on this machine.", `Save`, `Cancel`). A refusal on `repo_path` stays on the field
in one sentence per reason (`web/src/projectProblems.ts`, `repoPathProblem`; "That path cannot be
used." for a reason the page does not know) and takes focus; `run_in_flight` ("<KEY-n> has a run in
flight; let it finish, or cancel it, then change the path."), a keeper failure and, with "A clone the
board keeps" chosen, a `setup_command`, `test_command` or `no_shell` refusal on `repo_path`
(`keptSwitchProblem`: "The setup command does not resolve in the board’s clone of the base
branch.", the same for "The test command <name>", or the shell sentence) go in the form's alert,
which takes focus, as does any other failure ("The repository path could not be saved. Try
again."). A save announces
"<KEY> now uses <path>." in the page's status region. The registration form's path field shows the
same sentences.

**A clone the board keeps.** `POST /api/projects` with `repo_path` omitted registers a project
whose clone the board keeps: the server makes `<home>/repos/<KEY>` (`<home>` is `BOARD_HOME`, else
`~/.aidp`; `server/src/modules/projects/repo-keeper.ts`, injectable as `AppDeps.keeper`) with
`git clone --no-checkout <GIT_CLONE_BASE>/<github_repo>.git` (`GIT_CLONE_BASE` defaults to
`https://github.com`, and both the server and the runner read it; the clone is bounded by 300 s),
and writes no `project_paths` row: the project's path on every machine without a row is that
machine's `<home>/repos/<KEY>`, so a kept clone's path is worked out and never stored. The path, git and remote checks of a given path do not run. A
failed or timed-out clone is `400 validation_error` on `github_repo`, reason `clone_failed`, with
`details.output` (the last 2,000 characters of git's output); nothing is stored and the partly made
folder is removed. A folder already at `<home>/repos/<KEY>` is reused when it is a git repository
whose `origin` is `github_repo` or the clone URL, and refused on `key` with reason `folder_in_use`
otherwise. The clone is made before the transaction that holds a project's row, so a long clone
never holds the lock.

For a kept project a setup or test command's first word is checked in a throwaway detached
worktree, made in a temporary folder of the server's own from a private ref
(`refs/aidp/check/<random>`, fetched with `git fetch origin +refs/heads/<base>:…`, so the runner's
`origin/<base>` ref lock is never taken) and removed afterwards with `git worktree remove --force`
and `git worktree prune`. This runs at registration with a setup command, when a test command is
added or changed, when a setup command is changed, and on a switch. A kept project whose folder
is gone is cloned again first. An origin without the base is `400` on `base_branch`, reason
`base_missing`; any other failed fetch or worktree is `400` on the request's field (`command`,
`setup_command`, `repo_path`), reason `fetch_failed`, with `details.output`.

`PATCH` with `repo_path: null` switches this machine to the kept clone, as above, under the same
in-flight refusal as any path change (any run of the project on any machine counts); a path string
on a kept project switches this machine to that path (`repo_kept` false). The kept clone's own path, given while kept, changes nothing. The board never
deletes a clone: switching away leaves the folder, and switching back reuses it.

The Projects page offers the choice as a `RadioGroup` named "Where the repository lives" ("A clone
the board keeps", the default, hides the Repository path field; "A clone I keep on this machine"
shows it), and each project's edit form offers the same two, preselected from `repo_kept`. A kept
project's line ends with " (kept by the board)". The page's words for `clone_failed`,
`base_missing`, `folder_in_use` and `fetch_failed` are in `web/src/projectProblems.ts`
(`keeperProblem`); a refusal that is not on a field the form shows goes in the edit form's alert,
where `keptSwitchProblem` also words `setup_command`, `test_command` and `no_shell` for a switch to
the kept clone.

The claim's work carries `repo_kept` for the project and each link, and a decision help's work
carries `github_repo` and `repo_kept`; absent means false. Every claim answer (start, resume,
decision help, ideas, mockup) gives the row of the server's machine as `repo_path` with `repo_kept:
false` for the project and each link, and with no row `repo_path: null` with `repo_kept: true`,
where the runner puts its own clone `<its home>/repos/<KEY>`. A cleanup claim carries only the
project's `repo_path` (the row's path or null); a question help carries no path. The runner of a
machine never touches a folder named in another machine's row. Before the first git step on a kept
project's `repo_path` in a delivery or spec run (start and resume), a title or rephrase run, a
linked checkout and a decision help, the runner's `Git.ensureClone` makes the folder with
`git clone --no-checkout <GIT_CLONE_BASE>/<github_repo>.git` when it is not a git repository,
queued with the repository's other git steps. A failed clone blocks a delivery or spec run as
`step_failed`, command `git clone`; a title or rephrase run ends `failed` with git's output. The
runner never removes a folder. The guard and `readMigrationSiblings` are unchanged: a kept clone's
`repo_path` is refused like any linked `repo_path`, and the siblings are read from `origin/<base>`
with `git ls-tree`, which needs no working tree.

**The runner's git commands against origin.** `clone`, `fetch`, `ls-remote` and `push` (isolated
runs included) never prompt: each runs with `-c core.askPass= -c credential.interactive=false`,
`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and no `GIT_ASKPASS`, `SSH_ASKPASS` or
`SSH_ASKPASS_REQUIRE`. Local git commands, Claude, and setup and test commands keep their
arguments and environment.

_The account._ When the URL the command will reach (after git's `url.*.insteadOf`; the push URL
for a push) is `https://github.com/<owner>/<repo>`, names no user, and git's configuration names no
`credential.username` for it, the runner asks `git credential fill` for a password under
`username=<owner>`, once, with prompts off and a 10-second limit, and never without a username. When
git holds one, the command runs with `-c credential.https://github.com.username=<owner>`; the
password is used for nothing else. The account is left to git when none is held or the lookup times
out, when the URL or the configuration names a user, and for any other remote (SSH or another
host). A clone not yet made reads the configuration outside any repository.

_The time limit._ A command the runner stops at its limit (120 s for git) ends its output with
`The runner stopped this command: it did not finish within <n> s.`, after whatever it wrote.

_A failed sign-in._ When a command against github.com fails and its output says sign-in failed
(prompts disabled, no username or password, authentication failed, 401, 403, permission denied,
repository not found, no write access), three lines follow git's own at the end of the blocked
card's output: the repository and the account (`none named` when none, or for a token in the URL);
how to name another, `git -C "<dir>" config credential.https://github.com.username <account>`; and
that a first sign-in cannot happen inside a run, so the failed command is run once in a terminal.
In an isolated run, and for a clone not yet made, the second line is `git config --global …`; when
the remote URL names the account, it says to change the URL. The command the card names carries
none of the runner's `-c` settings.

**The setup command.** A project may carry a `setup_command` (at most 500 characters), set when
it is registered or later with `PATCH /api/projects/:key`, whose body is `setup_command` (string
or null), `batch_suggest` (`whole` or `one`), `repo_path` (above), or any of them: any other field
or value, or an empty body, is refused with 400 (a bad `batch_suggest` is a `validation_error`
naming it), and an unknown key answers 404. A null or blank `setup_command` clears it. A setup or
test command's first word is checked with `command -v` in the project's shell, as the runner runs
it (`projectShell` from `@board/platform`: `sh`, or Git for Windows' bash on Windows, found on each
check): one that does not resolve in `repo_path` is refused with `validation_error` on its field,
and one the server could not check, for want of a shell, on its field with `details.reason`
`no_shell`, which every command field shows as "No shell was found to check the commands with;
install Git for Windows.". The Projects page shows each project's setup command with an `Edit setup
command of <KEY>` button, which opens a form (`Setup command of <KEY>`, `Save`, `Cancel`). A
refusal stays on the field, which takes focus, and any other failure is written into the form's own
alert, which takes focus. Save and Cancel of either form on the page return focus to its Edit
button. The next claim carries the changed command to the runner.
In the `prepare`
stage of every spec run and delivery run but a Start task's (see "Start the project"), once the worktree is checked out, the runner runs it
with `sh -c` in the worktree (on Windows, `bash -c` with Git for Windows' bash; see "The project's
shell"), bounded by the project's `test_timeout_seconds` (Command timeout on its Settings page), before any phase starts: it is how
the repository's dependencies — and so the `charter` rules `CLAUDE.md` imports — are there when
the agents' sessions begin. It is reported as a `tool_call` event named `setup_command`, with the
test command's payload (exit code, timeout, slept time, the end of the output). A null command runs
nothing. One that exits non-zero or times out blocks the run as `step_failed`, carrying the command,
the last 4,096 characters of its output and how it ended (see "How a command ended" below); the
checkpoint stays in `prepare`, and Resume recreates
the worktree and runs the command again. On its timeout, and when the daemon stops while it runs,
the setup command and the test command are ended with everything they started (the tree end of
"Stopping a process"); 5 s later the runner stops reading their output, so a process left holding
a pipe never keeps a run waiting. A command that ends after the daemon began to stop, however it
ended, is not judged. The run is blocked `runner_stopped`; setup sends no `setup_command` event
then, and no `step_failed` block.

A delivery run, unless its task is a Start task, then checks its test command statically, still
in `prepare` and before Plan or Build, with the test command's own environment and the worktree as the working directory
(`runner/src/command-check.ts`). The command's words are its text split on whitespace. The check
passes, without looking further, when the first word is a `NAME=value` assignment, begins with
`(`, `{` or `!`, is a shell reserved word, or holds quoting or expansion (`'`, `"`, `$`, a
backtick or `\`). Otherwise the first word, cut at the first `;`, `&`, `|`, `<` or `>`, must
resolve with `command -v`, which runs in the shell project commands run in (`sh`, or Git for
Windows' bash on Windows, whose `sh` a default install leaves off PATH) with the word as an
argument, never in the script's text; the command itself never runs, and a shell that cannot
start counts the word as found. When that word is `npm`, and its second word is
`test` or `t`, or `run` or `run-script` followed by a word that does not begin with `-`, the
worktree's `package.json` must have a `scripts` entry of that name (cut at the same five
characters). The npm rule is skipped when any word is `--workspaces`, `-ws`, `--workspace`,
`--workspace=…`, `-w`, `--prefix`, `--prefix=…` or `-C`, or holds quoting or expansion. A command
that fails the check blocks the run as `cannot_run` with `missing` `command`, stage `prepare`,
`command` the test command and `message` either ``No command `<word>` resolves in the worktree.``
or ``package.json has no script `<name>`.``; the `output` is that message and the instruction to
change the task's test command on its card, or the project's in Settings, then Resume. Resume
takes the task's chosen command, else the project's default, and checks it again. The `tests`
stage runs the command as before, with no static check.

**The suites' database.** The server suite, the runner's scenarios and the browser journeys
each get a real PostgreSQL from `server/tests/test-database.ts`. The runner's scenarios take one
database from it in their global setup (`runner/tests/scenario-database.ts`), migrate it once as
a template, and each scenario file copies it into a database named after the template and the
file, which the file drops when it ends. The server suite does the same: its global setup
(`server/tests/integration/global-setup.ts`) migrates one template once per run and then refuses
connections to it (`ALLOW_CONNECTIONS false`), and `server/tests/setup-file.ts` copies it for each
integration file, into a database of at most 48 bytes named after the template and the file
(`aidp_copy_` first), which the file drops when it ends; the global teardown drops any copy still
left. The same setup file gives every test file a `BOARD_HOME` of its own inside the suite's
temporary home, and the home of an app under test lies inside it. The server's files run in
parallel, half of `os.availableParallelism()` at once, at least 1 and at most 8
(`server/tests/workers.ts`). The helper gives a `postgres:16-alpine`
container, with `fsync`, `synchronous_commit` and `full_page_writes` off, or, when `TEST_DATABASE_URL` names a PostgreSQL server, a database of their own made
on it (`aidp_test_` and 32 hex digits, UTF-8 with the C locale) and dropped when they end, its
settings left as they are. The
server suite's startup tests name their extra databases after their file's copy and drop them too, and
the tests that end connections end only their own database's, so a shared server keeps nothing
of a run and loses nothing to it. The root suite's `tests/integration/run-db-ready.test.ts`
does not use the helper: it starts a `postgres:16-alpine` container of its own, to watch the
image initialise, and is skipped when `TEST_DATABASE_URL` is set, so in CI only Ubuntu runs it.
`.github/workflows/check.yml` runs `./run check:all` on every push on GitHub's Ubuntu, Windows
and macOS runners; Ubuntu uses containers, and Windows (PostgreSQL 17, preinstalled) and macOS (PostgreSQL 16, from Homebrew) use `TEST_DATABASE_URL`,
since those runners cannot run a Linux container. Ubuntu is a job of its own, so the `publish` job
(image `ghcr.io/<owner>/<repo>`, tags `<sha>` and `main`, see "Deployment") waits for it alone. CONTRIBUTING, "Checks in CI", says more.

**`check:all` and the browser journeys.** `./run check:all` is the root `npm test`, the AIDP
project's default test command, and runs on Windows, macOS and Ubuntu (the README says how far
each is checked); CONTRIBUTING says how
the tests stay portable. It checks `needNode`, `needDeps` and, unless `TEST_DATABASE_URL` is set,
`needDocker` (as do `test` and `test:ui`; `dev`, `migrate`, `price:set`, `user:add`, `user:reset` and `project:hand-over` always check it), then
that Chromium starts (it launches and closes `chromium` from `@playwright/test`); when it does not,
the scenario exits non-zero naming `npx playwright install chromium`, before any step, so `Types`
is never printed. `./run test:ui` makes the same checks in the same order as `check:all`:
`needNode`, `needDeps`, Docker unless `TEST_DATABASE_URL` is set, then Chromium, before the plugins
and hooks checks and before the journeys' step line. The plugins check is `needPlugins`, which
installs the Claude Code plugins the project enables for the current directory: `check:all`,
`test:ui` and every other scenario that prepares skip it when `CHARTER_SKIP_PLUGINS` is exactly
`1`, as the runner sets it for a run, and make every other check; unset or any other value leaves
it made. When Chromium does not start, it exits
non-zero naming `npx playwright install chromium`, and Playwright does not run. Every step of `./run test`, `./run check` and `./run check:all` runs whatever the
earlier ones returned: the five type checks, Lint, Formatting, the five suites and, in
`check:all`, the journeys, so one round shows every layer that failed. `check` needs Docker
up front, like `check:all`, and checks it before `Types`. Each step's output still streams as it
runs and its `→ <step>` line is printed before it (`runStep` in `scripts/run.ts` pipes it
to the terminal and keeps its last lines). A failed step is recorded with its exit code by the
outermost scenario, which a nested one (`check` under `check:all`, `test` under `check`) runs
under. `check:all`
runs `npx playwright test --retries=1` under the step "The browser journeys against the whole
product" whatever check returned, then `runner/scripts/flaky-journeys.ts`, and ends with one
`Failed steps:` block when any step failed: a `- <name>: exit <code>` line per failed step in
run order, each followed by the last 30 lines of that step's output. A run that failed ends with
that block, the last thing printed, so the runner's tail of the output holds it, and exits with
the first failed step's code; a run where every step passed prints no block and exits 0. `./run check` and `./run test:ui` run
no retry, and `playwright.config.ts` keeps `retries: 0`. The config adds a `json` reporter beside
`list`, writing `test-results/report.json`. The script reads it and prints `Flaky journeys:`,
then one `- <file>:<line> › <title path>` line per test whose outcome is `flaky`, or `No journey
was flaky.`, or `No journey report was written.` when the report is missing or not JSON; it
always exits zero. The journeys' global setup runs once: it builds the web app through charter's
`startOf`, as `./run` starts `npm`, and starts one PostgreSQL through `startTestDatabase()`, whose URL
it hands to the workers in `UI_TEST_DATABASE_URL`; its teardown stops it after every worker has ended.
It starts no server, runner or repository. `playwright.config.ts` runs three workers (`workers: 3`;
Playwright's `--workers` overrides it), and `tests/ui/fixtures.ts` gives each its own stack through an
auto, worker-scoped `stack` fixture: a database made on that PostgreSQL and migrated, a server on a
port from `freePort()`, a runner with `RUNNER_ID` `ui-runner-<parallel index>-<worker index>`, the
target repositories, the clone base, `BOARD_HOME` and a fake-claude script file of its own (so its own
call counters, which for a script chosen by title are kept per task as well as per title and agent), and the price rows. Servers start as `node --import tsx server/src/server.ts` and the
runner with `fakeClaude()` and `fakeGh()` from `runner/tests/fake/programs.ts`, each leading its own
process group on macOS and Ubuntu and with no console window on Windows. Each worker's server is
given a `GH_BIN` that names no file, so it starts no `gh` of the machine's. A worker's teardown, and a
failed start, end the processes with `endTree` and then drop the databases. `runtime()` and `appUrl()`
in `tests/ui/helpers.ts` read what the worker's fixture published, not a file. Because a failed test sends the rest of its file to a new worker with an empty stack, every
journey sets up its own state: `tests/unit/ui-independence.test.ts` fails a spec file that keeps a
module-level `let` (one allow-listed), imports `test` from `@playwright/test` instead of
`./fixtures`, or names a literal project key in a path with no registration in the test or the
same-file functions it calls (one allow-listed). A journey may share a project key with other files, so
it finds its own cards by the title or key its setup made, never by count or position.
A project's `test_timeout_seconds` (1 to 86400, default 1800, carried in the claim's `project`
block) bounds its setup and test commands; a project with a slower suite sets it on its Settings
page. The variable `TEST_TIMEOUT_MS` is ignored. On 2026-11-13, on the commit "test(runner): tidy the flaky block
handoff test", `./run check` took 315 s and `./run test:ui` 238 s: 553 s together, below the
default.

**Awake time.** The limit counts only time the machine was awake, the same way on Windows, macOS
and Ubuntu and in a run's container. `runTestCommand` takes the first read of its clock once the
command has been started, so a container being made or started is neither awake nor slept time and
uses none of the limit. From then until the result is settled it reads the clock at least once a
second, on after a timeout or a stop while the command is being ended, and once more as it settles.
A stretch of more than 10 s between two reads counts as 1 s awake and the rest slept; a stretch
below zero counts as neither (`runner/src/awake-time.ts`). The command is ended when its awake time
reaches the limit. A clock that jumps forward, or a runner stalled for more than 10 s, is counted
as sleep. The duration on the command's event stays wall-clock time, slept time included, measured
from before a container is made ready. Timeouts inside the project's own command still count sleep.

**How a command ended.** The `setup_command` and `test_command` events carry `slept_ms` in their
payload, 0 when nothing was slept or the command did not run. A `step_failed` block raised on the
result of a setup or test command carries `exit_code` (an integer or null), `timed_out`,
`timeout_seconds` (the limit the command ran under) and `slept_ms`; a `cannot_run` or `refused`
block raised on such a result carries `slept_ms`. The tests stage keeps the four facts of its last
failed command in the run directory (`failed-command.json`), so that a block raised after a pause
or a Resume, such as the one for a Build that changed nothing, still has them. The server keeps
these fields on the block, refuses an event with one of the wrong type (`exit_code` an integer or
null, `timed_out` a boolean, `timeout_seconds` a positive integer, `slept_ms` an integer of 0 or
more) and leaves off one that was not sent. After a failed command with slept time, the report
Build reads holds the line `The machine slept for <duration> while the command ran.` Slept time
changes no verdict and runs no command again.

On the card, a `step_failed` block's paragraph is `This step timed out at its <duration> limit:
<command>` for a timeout whose limit the block holds, `This step failed with exit code <n>:
<command>` when it holds an exit code, and `This step failed: <command>` otherwise; the Claude
sign-in block reads as its output. A block with `slept_ms` above 0 has a second paragraph directly
under the reason, `The machine slept for <duration> while the command ran.` A `<duration>`, on the
card and in the report, is the time in whole seconds (at least 1 s) written in `h`, `min` and `s`
with zero units left out, such as `40 s`, `15 min 54 s` or `1 h 30 min`. A move to Blocked
announces the reason for a timed-out step, as for a `refused` or `cannot_run` block; for any block
with a slept paragraph it announces the reason and then that sentence, with a period between them
when the reason does not end with one.

**The affected-tests search, and the builder's journey runs.** The planner, the builder and the
Review plan helper share one paragraph, `AFFECTED_TESTS_SEARCH` in `runner/src/phases/agents.ts`:
for each name, field, value, label, visible text, route, selector and Tab or focus order a change
alters, search every kind of test (unit, integration and browser journeys, with their global
setup, helpers, fixtures and stubs); a file that asserts, stubs or saves the old behaviour is
broken by the change and the work must touch it. The planner puts each such file in a step's files
and adds one line to the plan summary naming the terms searched and the files found, or saying
none was found. Before it ends an attempt, the builder runs targeted checks: each test file the
branch adds or changes and each its search finds, one file per command; the type check and lint of
each workspace it changed (a workspace importing a changed one counts as changed); and the
formatting check of the files the branch adds or modifies, never a deleted one. It never runs a
whole suite of a workspace. When it changed a shared file (the root package manifest, the lockfile,
the repository's check or run script, a compiler, lint or formatting configuration), it runs the
repository's whole check without the browser journeys, in one command, even when that check is also
the test command; the test stage that follows every Build stands in for a repository's rule to run
the whole check before committing. A failure in a file the run allows is fixed, one its change
breaks in a file the run does not allow goes to `out_of_plan`, and one it did not cause is named in
the closing paragraph. That paragraph lists each check run with its command and result, and the
shared file whenever the whole check ran. It also runs each journey file the plan lists and
each its own search finds, one file per command (`npx playwright test tests/ui/<file>.spec.ts`)
with a Bash timeout of 600000 ms, the tool's maximum; a file that still runs past it is run by test
title. It never runs the whole journey suite, or a test command that includes the journeys, in one command, runs a
journey that fails once again before judging it, and names a file that passes on the retry as
flaky. It fixes a failing journey whose file the run allows; for one its change breaks and the run
does not allow, it asks with `out_of_plan`, naming that file and every file the failure depends on
(a fixture, a global setup), and ends its turn. Its closing paragraph names each journey file run
with its result and each it could not run, with the reason. The run's `settings.json` still sets
no `env`, so the Bash limit stays at Claude Code's.

**The steps limited to what changed.** When `BOARD_TESTS_PASSED_AT` is set and not empty, `./run
test`, `./run check` and `./run check:all` run only the steps the paths changed since that commit
reach; unset or empty, they run every step and print what they always did. The outermost
scenario chooses once, after the preflight, and prints one line: `Checking everything: commit
<sha> is not in this repository` when `git cat-file -e <sha>^{commit}` fails; otherwise it lists
the paths with `git diff --name-only --no-renames <sha> HEAD` and prints `Checking everything:
<path> is outside the path map` for the first path no rule names, or `Checking only what changed
since <sha>`. The first rule that matches a path decides: a path under `docs/` or a root `*.md`
file reaches Formatting; `platform/**`, which `./run`'s logic, `server` and `runner` import,
reaches Types (root), the root suite, Types (platform), the platform suite and everything
`server/**` reaches, the journeys unless under `platform/tests/`; `scripts/**`,
`tests/unit/**` and `tests/integration/**`, `./run`'s logic and its tests, reach Types (root),
the root suite and Formatting, and the journeys from `scripts/` alone; `server/**` reaches Types (server), the server suite, Types (runner), the
runner suite and Formatting, and the journeys unless under `server/tests/unit/` or
`server/tests/integration/`; `runner/**` reaches Types (runner), the runner suite and Formatting,
and the journeys unless under `runner/tests/unit/` or `runner/tests/integration/`; `web/**`
reaches Types (web), Lint, the web suite and Formatting, and the journeys unless under
`web/tests/`; `tests/ui/**` and `playwright.config.ts` reach the journeys and Formatting. Any
other path, every path under `.claude/` included, is outside the map, so a stale map costs time
and never a missed failure. A step no path reaches prints one line, `<step name>: unchanged since
<sha>, passed there`, in its place, and runs nothing; with no changed path every step is
unchanged. A group header (`→ Types`, `→ Tests`) and a step's own `→` line print only when a
step under them runs, and `runner/scripts/flaky-journeys.ts` runs only when the journeys do.
`Everything is clean`, `Failed steps:` and the exit code concern the steps that ran. `./run test`
on its own chooses among its five suites.

**How the stream fixtures are recorded.** The `.ndjson` files under `runner/tests/fixtures/stream/`
are real `claude` output, which the fake claude replays and the normalizer's tests read. They are
recorded on the owner's subscription, never the API, with `npm run record-stream --workspace
runner -- [slice1|pauses|specs|all]` (`runner/scripts/record-stream.ts`); its `limit` steps are
the owner's, run when an account is refused. `claude`'s output goes to a temporary directory
first, and only a copy scrubbed of the home directory reaches the repository: the home directory
as written, JSON-escaped, with forward slashes on Windows, and in Claude Code's project-directory
form, all replaced by `~`. If the user name, or the home folder's own name, is still in a
recording afterwards, on a line or split across a streamed block, the program says where and
exits 1. Windows records `slice1` and `limit` only: `term-1` and `term-2` need a graceful SIGTERM,
which Windows cannot send, and the `specs` recordings stream paths under the home directory in
pieces too small to scrub. `interrupted.ndjson` is recorded by nothing (AIDP-289).

**The web suite's two projects.** `web/vitest.config.ts` has a `unit` project, which runs every
`web/tests/unit/**/*.test.{ts,tsx}` file except `*.dom.test.tsx` in Node, and a `dom` project,
which runs the `*.dom.test.tsx` files in jsdom with a setup file that cleans up after each test.
The file name decides the project. The `dom` project has Vitest transform `@zellige/react`, so a
DOM test renders the real kit, which sets `aria-invalid` and `aria-describedby` itself, and
presses and focuses with Testing Library. `npx vitest run tests/unit/<file>` runs a file of
either kind. The older component tests still render markup in Node against a mocked kit.

**What the verifier counts as a test having run.** A passing test command is evidence for a test
inside a suite it runs, once the branch's files show the test exists, whether or not the diff
changes it; the verifier reads which suites ran from the step lines in the test output
(`./run check:all` runs the server, runner and web suites and the browser journeys in
`tests/ui/`). A suite whose step line is in neither `<test_output>` nor `test-output.txt` counts
as not run, because the runner keeps only the last 1 MiB (1,048,576 bytes) of the output. The verifier runs a test
itself only when its suite did not run or the output shows it failing or flaky, and then only
that test, citing the command and the output lines; a green command is never evidence for a test
it does not run. A test it must run and cannot gets fail, with evidence starting `not run:`. Its
summary names every test the output marks flaky.

When the test command was given a commit, the Verify handoff holds `<tests_since commit="<sha>"/>`
just before `<test_output>`; with none, no such element. A step whose `→` line is absent counts
as run and passed when the output holds `<step name>: unchanged since <sha>, passed there` and
`<sha>` is the `<tests_since>` commit, so a passing command is evidence for a test in that suite.
The same line with another commit, or with no `<tests_since>`, counts as not run, and tests of an
unchanged suite are not named as flaky.

**What the verifier counts as a test proving a criterion.** A test is evidence for a criterion
only when it would fail if the criterion's Then did not hold in the case the test sets up. A test
cannot fail when a change to the code that breaks the Then, in the case the test sets up, would
leave it passing: a test that can never fail at all, or one that can fail but not when the Then
breaks. A test that covers fewer cases than the Then is not weak for that reason alone. For each
test it cites, the verifier writes one line on what the test's assertion checks and why that
assertion would fail if the Then did not hold in the case the test sets up. When a criterion asks
for a test and that test cannot fail, the verdict is fail, with evidence starting `test proves
nothing:`, naming the test and the change to the code it would not catch. The fail extends to
every test written for the criterion, cited or not, whether or not the criterion asks for a test.
A test is written for a criterion when the plan's check for it names the test, or when a test the
branch's diff adds or changes carries the criterion's id in its name; a test the diff leaves
untouched is never written for a criterion by its name alone. A criterion asks for a test when its
own text names a test, a test suite or a test run to settle it. The one exception: a criterion
that does not ask for a test and is about the diff's own content, such as a file holding a given
text or a line staying unchanged, may still pass on a line of the diff, never with that test as
its evidence.

Each Plan, Build and Verify handoff of a delivery run carries in `<context>` the summary of every
phase of the run that succeeded with a summary, Help's excepted; the runner reads them fresh from
the board each time it builds a handoff.

**What the verifier counts as a test seen failing.** The builder writes and runs each test it adds
or changes before the code it tests, and sees it fail. It may instead see it fail once the code
exists: only after the code is committed, it puts back the base's version of the plan's code files
the test exercises, keeping the new tests (the base is `git merge-base HEAD origin/<branch>`, the
branch being the Build handoff's `<base>` element; a code file the base lacks is removed unless the
test imports it), runs the tests and sees them fail. Only a failure once every file and name the
test imports has loaded counts: an assertion failing, or an error thrown by the code under test or
by the test's use of its result. A load failure such as `Cannot find module` is not proof, in either
way. So the builder stubs a file the test imports that does not exist yet or that the base lacks,
and a name the test imports that its file does not export: the stub exports the same names and does
not do the work, and is never committed. It keeps a file or name whole only when the test does not
test it, such as a new fixture or helper. A file kept at HEAD with only the tested code taken out,
edited in place, is saved `partial`, with `removed` naming that code. It restores every file it put
back, removed or edited in place with `git restore --source=HEAD --staged --worktree -- <file>`
at once, before any further edit or commit (`git checkout` of a path from `HEAD` leaves a path HEAD lacks in the worktree and staged, so the restore never uses it; the base's version is put back with `git checkout <base> -- <path>`, and the restore removes it again). It then saves, with `save_build_report`, for each
test the branch adds or changes that no entry in `<build_reports>` already proves, the test's name,
the command, which way the run was made (`before_code` or `against_base`) and the line where it
failed, with the `stubs` it kept whole, stubbed or kept in part. A test an attempt changes is proved again in that
attempt, with `changed_assertions` set when the change touched its assertions. A later attempt
proves every such test of the branch, not only those it touches. Before it ends any attempt, the
builder runs the against-the-base way for each test that still has no proof, and saves the test with
reason `cannot_run` and why only when that run cannot be made. A test that cannot fail on the base
is saved with reason `guards_base` or `refactor` and why it holds. Only saved entries count as
proof: prose in the closing paragraph or in a summary no longer does, reasons included. A delivery
run under way when this shipped has no entries for its earlier Builds, so its next Build proves its
tests again through the tool. For each test written for a criterion that the branch's diff adds or
changes, the verifier looks for that proof in `<build_reports>`, and any Build's entry may prove it,
but a proof counts only for the test as that attempt left it (a later entry that sets
`changed_assertions` limits proof to that attempt or later), and the verifier names the build
attempt whose entry it used. An entry that shows only a load failure, or whose stubs list kept whole
the code under test, is no proof; a stub kept `partial` counts for a test of that file when
`removed` names the code the test tests and the failing line meets the same rules, and is no proof
when `removed` lacks that code or names only a precondition, and neither is a test no entry names. The verifier lists each such test in `save_report`'s
`proofs`, with the build attempt of the entry it used and `none` when no entry, and no accepted
reason, proves it; the board refuses a pass on a criterion that has a test marked `none`, and a
claim that no saved entry backs. With no proof and no
accepted reason the criterion fails, with evidence starting `never seen failing:`, naming the test
and what the saved entries lack. `guards_base` is accepted only when the base's code already shows
the behaviour, judged from the branch's files the diff leaves unchanged and the lines it removes;
`refactor` only when the test's assertions are unchanged; `cannot_run` is no proof; a reason that
does not hold is no proof. The fail covers only tests written for a criterion that the diff adds or
changes: such a test the diff leaves untouched needs no proof, and a test written for no criterion
without proof is only named in the report's summary.

**What the verifier counts as a run on the base.** A criterion may ask for a run on the base's
code or on the base commit. Once the code is committed, the builder makes that run by the
against-the-base procedure above: it puts back the base's version of the files the criterion puts
at the base or, for a run on the base commit, of every file the branch changes (a file the base
lacks is removed), runs the command the criterion names as many times as it asks, and restores
every file with `git restore --source=HEAD --staged --worktree -- <file>` at once, before any further edit or commit (the same command, for the same reason). It then saves each such run with `save_build_report`, in `base_runs`: the criterion's id,
the command exactly as it ran it in Bash, the base commit's hash, the counts (runs made, passed and
failed, adding up) and the output lines that show the result, among them the tally line. A prose report in the closing paragraph no longer counts. The builder saves the commit of
the handoff's `<base>` element, or its first 7 or more characters, or, after it rebased the branch
onto `origin/<branch>` in the Build, the commit `git rev-parse origin/<branch>` prints, since the
board refuses any hash the runner did not record for the Build, and a later attempt saves every such run that no entry in `<build_reports>` holds. Every base run, a single run included, goes through one command, whose counting and tally printing are in the Bash call's own text or in a file the verifier can read. It keeps each run's output short and ends by printing a tally line of its own, exactly `runs <n> passed <n> failed <n>`, computed from the runs it made, so the command succeeds and the tally ends its output: the board keeps the last 64 KiB of a successful call's output, but of
a failing call only about the first 10 KB. The builder is also told to run a proof narrowly, and a long failing proof in the form `f=$(mktemp); <command> > "$f" 2>&1; s=$?; tail -c 8000 "$f"; rm -f "$f"; exit $s`, which prints only the last 8,000 characters and keeps the exit code. The verifier's evidence for such a criterion
is its entry in `<build_reports>`, never a summary; it judges the Then from the entry's quoted lines,
checking that they show the entry's counts as runs, passed and failed. The board saved the entry only once a quoted tally line, found as a whole line of the command's output, gave the entry's counts, and the verifier checks that the command computes that tally from the runs it makes: a command that prints the tally's numbers as fixed text, or whose computation it cannot read, is no evidence, and the criterion fails with `no base-run report:`. An entry none of whose quoted lines is a tally line was saved before the board checked tallies and is judged by reading its quoted lines for the three counts. It never makes the run itself. When more than one Build
attempt saved an entry for the criterion it judges the one in the last `<build_report>` listed,
which is the latest attempt's, and names the attempt. `<build_reports>` carries only this run's base
runs: a continuing run's handoff shows the earlier runs' tests but none of their base runs, which
may answer another spec version's criteria on another base, so its own Builds make them again. When
no Build saved an entry, or its entry does not show the runs asked for, the criterion fails, with
evidence starting `no base-run report:` that says what the saved entries lack. A delivery run under
way when base runs moved to `save_build_report` has Builds that reported them only in prose: a group
of this run whose report was saved before then is marked `legacy="yes"`, and for a criterion no
Build of the run saved an entry for, the verifier takes a complete base-run report in the closing
paragraph of that attempt's Build summary as evidence, judged as an entry would be. A Build of that
time that saved no report at all is not marked, so its prose report does not count. Anything a criterion asks of the build's closing paragraph or of "the
session's review" is still given by that paragraph. A criterion on the build's closing paragraph or on "the session's review" is judged from the build
summaries.

**The environment of commands and sessions.** The setup command, the test command, the agents'
`claude` sessions, and the runner's own `git` and `gh` do not receive `RUNNER_KEY`, `SECRETS_KEY`,
`DATABASE_URL`, `PORT`, any variable starting with `BOARD_`, or what `npm run` adds (`childEnv`;
below). Their `PATH` (found whatever its case, as Windows spells
it `Path`, and split on the OS's delimiter) loses every absolute entry inside the board's own
checkout, where npm puts the board's `node_modules/.bin`, so a project's tools are its own; the
other entries keep their order. On Windows, `git` in all of them is given `core.longpaths=true`
through `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, after any entries
the owner set there, so worktrees under the board's home may hold paths past 260 characters;
no repository's config is written. Every `claude` process also gets
`CLAUDE_CODE_USE_POWERSHELL_TOOL=0`, which turns off the `PowerShell` tool Claude Code offers on
Windows. A `verify` or `help` process also gets `FORCE_PROMPT_CACHING_5M=1`, set after the inherited environment so it overrides it: those sessions rarely pause past five minutes, so they write the cheaper five-minute cache entries; no other phase gets it and keeps the one-hour entries. A session keeps only the nine run variables the runner sets for it: `BOARD_URL`,
`BOARD_RUN_TOKEN`, `BOARD_RUN_ID`, `BOARD_PHASE_ID`, `BOARD_PHASE`, `BOARD_AGENT`,
`BOARD_RUN_DIR`, `BOARD_WORKTREE` and `BOARD_RUNNER_CODE` (the runner's code fingerprint, below).
The setup command, the test command and every `claude` session, of every phase, are also given
`CHARTER_SKIP_PLUGINS=1`, on the runner's machine and in a run's container, over any inherited
value: a run's worktree is deleted, and a Claude Code plugin installed for it would stay
registered. `./run` then installs none ("`check:all` and the browser journeys", above). The
runner's own `git` and `gh` are not given it. charter does not read the variable yet, so another
project's plugin step still installs (CHR-36). The test command alone may also get `BOARD_TESTS_PASSED_AT`, the commit it last passed on in this run (see the test command's result), which `runTestCommand` takes as an extra option; the setup command never does. The setup command and the test command each get their own
temporary `BOARD_HOME`, a fresh `aidp-command-*` directory under the OS temporary directory,
deleted before `runTestCommand` resolves (after exit, non-zero exit and timeout alike; a failed
removal is ignored). When that directory cannot be made, the command does not run: the result has
a null exit code, no timeout, and an output saying no temporary `BOARD_HOME` could be created,
with the error's message, so the setup command blocks the run as `step_failed` and Verify sees
that output. They also receive the owner's own PATH, not the one `npm run` built: when the
runner's environment has `npm_lifecycle_event`, the leading entries of `PATH` that end in
`node_modules/.bin`, and the one entry right after them that ends in `node-gyp-bin`, with either
separator, are removed; every other entry stays, in order. Every variable starting with lowercase `npm_`, and
`INIT_CWD`, is removed; uppercase `NPM_*` is kept. `git` and `gh`, which the runner runs through
`realExec`, get the same environment as the test command, so a project's git hooks see it too.
`./run dev` starts the daemon as `node runner/bin/board-cli.mjs daemon`, without npm (see "The
parts"), so the daemon's own PATH is already the owner's. Everything else the runner's environment holds still reaches them — `SMOKE_*` and
any other variable the owner's shell exports — accepted because the board runs on one owner's
machine. The runner and server test suites also run with a temporary `BOARD_HOME`, made by their
globalSetup and removed at the end, so they never touch the owner's `~/.aidp`.

**Test commands.** A project keeps several named test commands in `project_test_commands` (`id`,
`project_id`, `name`, `command`, `is_default`, `created_at`), deleted with the project. A unique
index on (`project_id`, `lower(name)`) keeps names distinct ignoring case, and a partial unique
index on `project_id` where `is_default` keeps one default. Every project has exactly one default
at all times: registration inserts `tests` running `npm test` (unchecked against the repository,
and `POST /api/projects` refuses a `test_command`), making another the default clears the old one
in the same transaction, and the default cannot be removed. `GET /api/projects` lists each
project's `test_commands` (`{ id, name, command, is_default }`, ordered by `lower(name)`) and has
no `test_command`. Four routes manage them: `GET /api/projects/:key/test-commands`; `POST` with
`{ name, command }`, which adds a non-default command and answers 201; `PATCH
/api/projects/:key/test-commands/:id` with at least one of `name`, `command` and `is_default`
(only `true`), written all or none; and `DELETE`, which answers 204, or `409 conflict` for the
default. A name is trimmed, 1 to 40 characters and unique in the project; a command is non-blank,
at most 500 characters, and its first word must resolve in `repo_path`. A refusal is
`validation_error` naming `name` or `command`, the name checked first; a name the unique index
refuses when two adds race is the same refusal, never a 500. An id of another project is 404.
Every add, edit, default change and removal publishes `project.updated` (with the project's key)
in its transaction, which the stream forwards; a removal also publishes `task.updated` for each
task it reset.

**Batch suggestions.** `projects.batch_suggest` (`whole` or `one`, not null, `whole` for every
project, existing and new) says how Suggest an answer works on a batch of questions; `GET
/api/projects` returns it. It governs only that button: Explain simply stays per question, and a
single request, the Spec review and the pull request review do not read it.

A task refers to its command by `tasks.test_command_id` (null means the project's default; the
foreign key sets it null when the command is removed, in any state), so renaming or editing a
command keeps the choice. `PATCH /api/tasks/:id` accepts it as a uuid or null: an id of another
project is `validation_error` naming `test_command_id`, and a task in Done answers `409 conflict`.
At the first claim of a delivery run the server stores the chosen command's text, else the
default's, in `runs.test_command`; every claim of that run, start or resume, carries that text as
`run.project.test_command`, so a later choice, edit, default change or removal does not reach a
started run. The one exception is a run blocked as `cannot_run` with `missing` `command` (below):
its Resume sets `runs.test_command` to the task's chosen command, else the default, in the
transaction that queues the run, so the resume claim carries the new command. The Test command
field's hint on the card says so. Resume of any other block leaves `runs.test_command` as it is. A spec run's claim carries the task's chosen command, else the default, read at claim
and not stored. `GET /api/tasks/:id` carries `test_command_id` and `tested_with`, the
`test_command` of the task's latest delivery run that has started (a newer run that never started
does not hide an older one), or null. A Start task uses none of this: its delivery runs take
their commands from the approved spec (see "Start the project").

**Platforms.** `tasks.platforms` and `proposals.platforms` (migration 020, `text[]`, not null,
empty by default) say which platforms a task is specific to: any of `windows`, `macos` and
`ubuntu` (shown as Windows, macOS and Ubuntu; a Linux or WSL task is marked Ubuntu), stored without
duplicates in that order. They are set by the owner on the card, in any state including Done, by
the optional `platforms` of `POST /api/projects/:key/tasks`, and by the optional `platforms` of
`propose_task`, whose filed task keeps them. `PATCH /api/tasks/:id` replaces the set, `[]` clearing
it, without moving the card; a value outside the three is `validation_error`. An outside finding
filed from a gate review arrives unmarked, and `get_task`, `read_task`, `list_tasks` and run
handoffs do not carry the set.

A card on the board shows one badge per platform. A task with no platforms, or with all three,
shows none. The open card has a fieldset named Platforms with a checkbox per platform; a change
saves at once, one `PATCH` in flight at a time, a later change being sent once the earlier save
settles, and a failed save shows the saved set again. `GET /api/tasks/:id` carries `host_os`, the
server's own machine from `AppDeps.platform` (default `process.platform`): `windows`, `macos`,
`linux`, or null for any other. When the task has one or two platforms and none matches `host_os`
(Ubuntu matches `linux`), the open card says `This task is specific to <names>; this board runs on
<OS>.` in a live region. Nothing is blocked: no action or run reads the platforms.

The settings page, at `/p/<KEY>/settings`, has one `main`: a `Board of <KEY>` link, the h1
`<KEY> settings` (which takes focus on arrival), a status region, and the list read through the
loading wrapper (`This project could not be loaded.` with Retry on failure). Loaded, it holds an
h2 `Test commands` over the list's alert region and the list `Test commands of <KEY>`, then an h2
`Add a test command` over a form with its own alert region; every live region is in the page
before anything is written into it. Each item shows the name, the command and, on the default,
`Default`, with `Edit <name>`, and, off the default, `Make <name> the default` and `Remove
<name>`. Edit replaces the item with a form (`Name of <name>`, `Command of <name>`, Save, Cancel)
and moves focus to its Name field; Save or Cancel returns focus to the item's Edit button. The
status region announces `<name> added.`, `<name> saved.`, `<name> is now the default.` and `<name>
removed. Tasks that chose it now use the default.`; focus stays on the add form's Name field after
an add, moves to the item's Edit button after Make default, and to the list after a removal. A
refusal naming `name` or `command` sets `aria-invalid` and `aria-describedby` on that field and
focuses it; any other failure is written into the alert of the form or list it came from, which
takes focus. The board's header links to the page (`Settings of <KEY>`). On the Projects page each
project shows `Default test command: <name> (<command>)`, and the stream's `project.updated`
refreshes the project list and the project's test-command list.

On a card that is not Done, a `Test command` select sits between the actions and the tabs, with
a hint that a named command does not follow a changed default and a started run keeps its
command. Its options are `Project default (<default name>)`, then the project's commands in the
list's order, refreshed by `project.updated`. Choosing saves at once with `PATCH /api/tasks/:id`
and announces `<KEY> will test with <name>.` or `<KEY> will test with the project default
(<name>).` in the card's status region, focus staying on the select; a failure goes into the
card's problem region, which takes focus, and the select shows the saved choice again. In
Running, Needs approval, Blocked and Review with a `tested_with`, `This run tests with <command>.`
sits under the select. A Done card shows `Tested with: <command>` or `No run tested this task.`
in place of the select.

The run's `settings.json` sets Claude Code's `attribution` to `{ "commit": "", "pr": "" }`, so
the runs' commits and pull requests carry no `Co-Authored-By` trailer or generated-by line.

The stage machinery — checkpoints, blocks, one process of a phase, the end of a run — is shared
by both kinds of run, in `runner/src/run-steps.ts`.

**A phase is one Claude Code session**, carried by one or more `claude -p` processes: the first
with `--session-id`, later ones with `--resume` and every other flag repeated. Each process has
`--setting-sources project`, `--disable-slash-commands` (the project's mirrored skills, such as
the release and mockup ones, were not written or reviewed for a board agent, and no agent uses a
skill), a run token in its environment, and the board MCP server as its only MCP server. It is started with `--input-format stream-json`: the prompt is written to its stdin as
the first user message, never put on the command line, and the agent definitions are named by
their file, `--agents <run dir>/agents.json` (Claude Code 2.1.295 takes a file there under `-p`).
So the command line stays under Windows' 32,767 characters, which the definitions alone (some
56,000) would pass. Stdin stays open while the turn runs; once the process writes its `result`
line the runner ends stdin, and Claude Code exits. A write to a stdin that has gone is logged in
the phase's stderr log, never thrown. On macOS and Ubuntu the process runs in its own process
group. On Windows, where there are no process groups, it is started neither detached nor with a
window of its own (`windowsHide`, as every process the runner starts is), so nothing it starts
opens a console window. Started hidden, it gets a console of its own, as the daemon under
`board-cli` and the test and setup commands do, so a Ctrl-C or Ctrl-Break at the terminal reaches
none of them: on Windows only `board-cli` hears it (see "The wrapper's loop").

**Stopping a process.** A pause, a cancel and a daemon stop each write one `interrupt` control
request to the process's stdin, on every OS, and send no signal: Claude Code stops its turn and
its tools' processes, and writes its `result` (`error_during_execution`, with its totals). A stop
that comes after the `result` line writes nothing. A process still there `STOP_GRACE_MS` after
the stop is ended with what it started (`endTree` in `@board/platform`, beside `describeProcess`
and `isAlive`, the process rules `./run` uses too; see "`./run`"): on macOS and Ubuntu its process group gets SIGTERM, then
SIGKILL 1 s later; on Windows `taskkill /T /F` ends it and every process below it whose parent
is still running. A process whose parent has already exited, such as a server a Bash call left in
the background, is out of `taskkill`'s reach and keeps running (AIDP-280). Every stop the runner
makes before the `result` line marks the phase interrupted, which exempts it from the Cost tab's
comparison: an interrupt can cut a message that the result's totals do not count. A process
stopped before its first reply writes a result with no turns, as a missing session does; a
process the runner stopped is never read as a missing session. A stopped turn's result carries no
text, so the phase keeps the summary it had.

**A leftover.** The process's pid is kept in the run directory. A resume first ends the process
its pid file names, when it is the Claude Code the file recorded: on macOS and Ubuntu its command
line (`ps`, in the C locale) holds the binary's name; on Windows its program name (PowerShell's
`Win32_Process`) is the binary's, ignoring case; and on every OS it started no later than the pid
file was written, and at most 60 s before, so a pid reused after a reboot, or the owner's own
Claude Code, is left alone. It is ended as a tree, as above: its stdin is not this runner's, so
no interrupt can reach it. A runner that dies leaves its process's stdin closed, so that process
ends of itself once its turn is over.

**Checkpoints.** The runner sends a `checkpoint` event as each stage begins and after each
process: the stage, the attempt, the phase and its session with the session's last reported
totals, the worktree's HEAD, and the plan and failing report. The server keeps the latest on the
run. A resume starts from it.

**A pause.** An agent calls `request_approval`. The server pauses the phase and the run, moves the
card to Needs approval, and answers "Paused: … End your turn now." The event hook sees that
answer and writes `paused` into the run directory; from then the guard refuses every tool. The
runner gives the process 60 seconds to end its turn, then stops it; the heartbeat's `pause` list
is the backstop for a marker never written. The runner then releases the run — no `phase_end`, no
`run_end`, the worktree kept — and goes back to claiming. An answer queues a resume, which the
runner claims: the phase's session continues with the answer as its next message.

**A batch.** `request_approval` with kind `questions` asks up to eight questions together, each
with up to five options and a recommendation; the server numbers them `q1` … `qn` and writes a
lead line when the agent gave none. It is answered whole: every question needs an option, words,
or both, or the answer is refused naming `answers[<i>]`. The resume message lists each question
with its answer. The header counts a batch's questions, not the batch.

**Helps.** While a request is current — open, or expired on a Blocked card — each of its
questions, for all five kinds, offers **Suggest an answer** and **Explain simply**. A press
records a row in `helps` (mode, status `queued`) and moves nothing else: the run, the asking
phase and the card stay as they were, and `resume_message` is untouched. A press while a help of
that mode is queued or running starts nothing more. The runner carries up to three helps beside
the runs it is carrying: `POST /api/runner/helps/claim` takes the oldest queued one, whether or
not a run is in hand, and each help process sends its own heartbeat. A help is its own Claude Code
session, in the asking run's worktree, with its own run directory and a
token limited to the run (`run_tokens.help_id`) that reaches only the helper's tools: Read, Grep,
Glob, `get_task`, `get_spec`, `list_projects`, `list_tasks`, `read_task`, `get_question`,
`get_decision`, `get_phase_record` and `save_help_result`, and, for a review of a Start task's
spec, `lookup_package` and `lookup_runtime`. The guard refuses everything else. The model follows the help's mode (`helpModel` in
`runner/src/phases/agents.ts`): the question helps (`suggest`, `suggest_all`, `explain`) run on
Sonnet at high effort, the decision helps (`review`, `review_plan`, `restate`, `recommend`, `check`, `advise`,
`code_review`) on Opus at high effort. `carryHelp` passes the mode to `runProcess` for the first
process and the resume alike, writes the Help phase's `phase_start` model from it, and writes the
help's own `agents.json` with the helper's `model` set to the mode's, so the agent definition never
contradicts `--model`; `AGENTS.helper` and `PHASES.help` themselves stay on Opus. To measure a change
of model, run `recommendation-rate` (below) over a window before and one after it. It counts only how
often a `suggest` or `suggest_all` help picks the asking agent's recommendation: it is neither a
measure of quality nor of the owner's use of a suggestion, and a rise can mean the helper is less
independent of the asking agent. It does not count failed helps either; compare those by mode with
the `helps` rows whose status is `failed`, grouped by `mode`, in each window. `save_help_result` refuses an option the question does not offer, a
suggestion with neither option nor words, an explanation carrying an option, and, on a `plan`
request, a suggestion with both an option and words (`text: not allowed`, the help stays running
so the helper can save again), naming the field;
a saved result moves the help to `succeeded` and the card shows it without a reload. A help whose
process sends no heartbeat for 90 seconds (the sweeper) is `failed`, and the sweeper also closes
its Help phase. The first message of every help ends with a line telling the helper to save its
result with `save_help_result` and then end its turn, and the helper's prompt says that only the
saved result reaches the owner, never its closing text. The PostToolUse hook writes a `help-saved`
marker into the help's run directory when `save_help_result` is answered `Saved.`; a refused or
stale save writes none. `carryHelp` removes any such marker before the first process starts. When
that process ends well (exit 0 and a result that is not an error) with no marker, and was not
interrupted, stopped, restarted or shut down, the runner makes one stop check, a `helpHeartbeat`
call for the help. Only when that call succeeds and its stop list does not hold the help does it
resume the same session once, in the same Help phase, with a message saying nothing was saved and
to call `save_help_result` now with the advice already written. The resume takes the first
process's session totals as its baseline, and the Help phase gets one `phase_start` and one
`phase_end` whose reported cost sums both processes. A help whose resumed process also ends well
without a marker is `failed` with the reason
`the helper ended without saving a result, even when asked to save`; a help that is not resumed
and ends without a result keeps the reason `the helper ended without saving a result`, which the
board ignores for a help it has stopped. Answering, Cancel and withdrawal mark the
request's queued and running helps `stopped`; the next heartbeat ends the process, and a save from
it is refused. Nothing a help produced reaches the asking agent except through the answer the
owner sends. Each help is a phase named `help` on the asking run: its usage is priced into the
task's cost, and it is never the run's current phase, a checkpoint's phase, or in a handoff's
summaries. Approving a plan with words is refused, naming `text`.

**What `get_question` withholds.** In `suggest` and `suggest_all` mode `get_question` returns no
`recommendation`, at the top level or on a batch question: in an audit of 159 suggestions on
questions that carried one, the helper picked the asking agent's recommendation in 150, so the
helper now forms its view from the code, and its prompt says the question and its context are the
asking agent's and may argue for one option. In `explain` and `review_plan` mode it still returns
`recommendation`. For a request of kind `questions`, in every mode, it also returns
`batch_context_md`: the request's own `context_md`, the context the owner sees above the batch, or
null; a request of any other kind has no such field. The owner still sees the recommendation on
the card.

Measured again on 2026-12-02, over the suggestions made from the committer date of the change's
last commit (976c947, 2026-11-19T12:53:37+01:00): the helper picked the recommendation in 163 of
171, 95.3% against the audit's 94.3%, so withholding it did not lower the rate (batch questions
27/28, lone questions 3/3, whole-batch answers 133/140). Run it with
`DATABASE_URL=<board url> npm run recommendation-rate -w server -- --since <timestamp> --before <timestamp>`;
both flags are optional, and the script only reads.

**The spec-writer's model.** The spec-writer runs on Sonnet at high effort, as a trial against
Opus. `DATABASE_URL=<board url> npm run spec-model-rate -w server -- --since <timestamp> --before <timestamp>`
prints a line per model of the spec runs created in that window (`--since` inclusive, `--before`
exclusive, both optional): `<model> runs <n> tasks <n> runs_per_task <r> questions <n>
questions_per_run <r> cost_usd <c> cost_per_run_usd <c> unpriced <n>`. A spec run is a run of kind
`spec` with a `spec` phase, and its model is that of its earliest spec phase. `tasks` counts the
distinct tasks of those runs; `questions` counts the questions the runs asked (the length of a
`questions` request's array, 1 for a `question` request, nothing for other kinds); `cost_usd` sums
the reported cost of the runs' spec phases, and `unpriced` counts spec phases with no reported
cost. Delivery runs and help phases are never counted. With no spec run in the window it prints
`no spec runs`. The script only reads.

**The whole-batch suggestion.** The `question` decision has a third mode, `suggest_all`
(`helps_mode_known` and `helps_mode_of_decision` allow it; migration 014, whose `down` refuses
while such a help exists). A client cannot ask for it: `POST /api/approvals/:id/helps` keeps the
body `{ mode: 'suggest' | 'explain', question_index? }`. A press with mode `suggest` on a request
of kind `questions`, with a valid `question_index`, first looks for a `suggest_all` help of the
request that is queued or running, and answers with it, recording nothing, whatever the setting.
Otherwise, with the project's `batch_suggest` `whole`, it records one `suggest_all` help with a
null `question_index`; with `one` it records a `suggest` help for that question. Any other kind
of request, and every `explain` press, behave as before. For a `suggest_all` help `get_question`
returns `kind`, `batch_lead` and `questions`, the batch's questions in order, each with `id`,
`question`, `context_md` and `options`, and the request's own `context_md` as `batch_context_md`
(null when it has none). `save_help_result` takes `answers`, a
list of `{ question_id, option_id?, text?, reasoning, unsure }`, and refuses, naming the field:
`answers: required` (a question missing), `answers: unknown question`, `answers: duplicate`, an
answer that fails a suggestion's check as `answers[<i>].<field>` (for example
`answers[2].option_id: unknown option`), and any other result field as `not allowed`; a
`suggest` or `explain` save carrying `answers` is refused with `answers: not allowed`. The stored
result is `{ mode: 'suggest_all', answers }`, in the batch's order, each answer trimmed.

**Decision helps.** The card's own decisions offer help beside a question's. The registry is
`server/src/modules/approvals/decision-rules.ts`, pure and free of the database; it lists each
decision, its modes and when it is offered, and `tests/fixtures/decisions.json` is the table that
the server's rules and the web's `actionsFor` and `decisionsFor` are all tested against.
`spec_review` (modes `review`, `restate`) is offered in Spec review; `stopped_run` (`recommend`; its actions are `resume`, `allow_files` (only on a block `step_failed` at `tests`), `cancel`, `rerun_again`, `rerun_keep`,
`mark_done` and `redraft`, `redraft` for every Failed card and never a Blocked one) on a Failed card, or a Blocked one whose cause is not `approval_expired`; `mark_done` (`check`) in
Backlog, Spec review, Review and Failed; `pull_request` (`code_review`) in Review when the latest
delivery run has a pull request (`hasPullRequest`, shown to the web as `has_pull_request`). `POST /api/tasks/:id/helps` takes `{ decision, mode }`:
inside one transaction it takes the task row lock that `moveTask` takes, checks the decision is
offered (`409 not_offered` when it is not), and records a `helps` row with a **subject** (the spec
version; or the stopped run, the task state and the block; or the task state, spec version and
delivery run) and a run of its own of kind `help`. A press while a help of that decision and mode
is queued or running answers with it.

A `pull_request` help's subject is `{ pr_run_id }`, the latest delivery run's id when it was asked.
It stands while the decision is offered and that run is still the latest, so a push to the branch
outside the board does not retire it: the owner presses Review pull request again to review the new
head. A review runs only when the owner asks. It is never posted to GitHub: helpers are read-only,
and what the board can ask of GitHub is a short list (see "GitHub"), which holds no call that
posts a review or a comment.

`get_decision` for a `spec_review` help in `review` mode (never `restate`) also returns `previous`,
null for version 1 or when no version numbered one below exists. Otherwise it holds `version` (the
subject's minus one), and exactly one of `diff` (a unified line diff with 2 lines of context from
`specs/line-diff.ts`, from that version's text to the subject's) and `body_md` (that version's whole
text). The text is sent in place of the diff when the differing middles exceed 1,000,000 line pairs
(`diff` too large to compute) or when the diff is longer than the text. It also holds `note` (the
trimmed note of the spec run that wrote the subject, else null with `note_missing` saying it was saved
by hand or written by a run with no note), `earlier_review` (`{ version, verdict, findings }` of the
newest succeeded review of a lower version, retired or not, without `unsure`; else null), and
`answers` (the owner's answers to that run's questions as `{ question, option, text }`, in the order
asked, kept whole up to 4,000 characters in all) with `answers_left_out`, the count of entries
dropped after the cap. The helper's `review:` instructions turn these into a re-review: each note
point is checked, a dropped one is a `missing` finding, a change neither asked for nor allowed by
the scope of a redraft (see "A spec run") a `risk` finding, and a settled point is not raised again.

A `help` run never has status `running` and is never claimed through `POST /api/runner/claim`
(which refuses `help` in `kinds`): it is `queued` with a null `queued_at`, and it ends in the
transaction that ends its help — `succeeded` on a result, `failed` with the help's reason, or
`cancelled` when the help is stopped. Its liveness is its help's heartbeat. Every lookup of a
task's latest run ignores kind `help`, as it ignores `title` and `rephrase`. A question help is
unchanged: it keeps the asking run, its worktree and its words.

`settleHelps` runs in the transaction of every task move and every insert of a spec version, with
the task row locked. A queued or running help whose subject no longer stands (the decision is no
longer offered, or the version, run, block or delivery run moved on) becomes `stopped` and its run
`cancelled`; a succeeded one gets `retired_at`. The usage already recorded stays in the task's
cost. `save_help_result` checks `stands` before the help's status: a stale save writes nothing and
answers "This decision is no longer offered; nothing was saved. End your turn now." The listing
(`GET /api/tasks/:id/helps`) returns for each decision and mode the latest help, and the latest
succeeded one while it is not retired and still stands.

The helper reads a decision with `get_decision` (the decision, mode, subject, task, and by
decision the spec and its lint; or the stopped run's block or failure, checkpoint, phase summaries,
latest Verify report, the actions offered now, `recommendable_actions` — Resume is left out when the
run left no checkpoint — and the plan a Re-run would keep; or what Mark done checks against, every
delivery run with its report and pull request). For a stopped run, `get_phase_record` reads the
run's latest non-help phase: the newest 300 entries in time order and `earlier_left_out`, the
number before them. A question help's `get_phase_record` still takes the first 300 events, as the
backlog says. `save_help_result` checks a result by mode and names the field to fix. The three
reviews (`review`, `review_plan`, `code_review`) share one shape, described below; the other
modes are: `review` (findings, what it is unsure of; a
finding may carry `choices`, 2 to 5 strings of at most 200 characters each, none blank or equal
after trimming, with `recommended`, the index of one of them, given together: refused as too few,
too many, required, too long, duplicate, not allowed (`recommended` alone) or unknown choice; each
choice is stored trimmed with its whitespace runs turned into one space),
`restate` (what changes, what it requires, what it leaves out), `recommend` (why it stopped, an
action among the recommendable ones, reasoning, unsure; the action `allow_files` carries `files`,
1 to 50 paths each checked by the Allow files path rules except the worktree-dependent one, and no
other action may carry `files`. The helper recommends it when the failing output shows files
outside the plan that the branch's change breaks, and a fix on the base, then Resume, when the
failure also happens there. The card shows the files and Use these files, which adds each path to
the Allow files field and sends nothing) and `check` (what it checked against,
which must equal the source for the card's state, what the runs produced, the unfinished items,
unsure), and `code_review` (findings of at most 30, each a `kind` among
`bug`, `breaks`, `duplicate`, `fit` and `test`, a `file`, an optional `line` of at least 1, `text`
and `matters`; neither `choices` nor `recommended` is allowed on one; a `next_step` and its
`reasoning`). A saved review stores each finding as `{ kind, where, text, matters, destination,
evidence }`, `where`
being `file` or `file:line`, and the result carries `commit` and `skipped`, which the server
takes from the payload of the help run's `help_checkout` event: the commit or null, and the files
skipped by name (`{ path, skip }`) or none. The PR tab shows `skipped` as "Not reviewed", so the
helper never lists those files under `unsure`, whose 4,000 characters a large pull request's
lockfiles and generated files would otherwise fill. For a `pull_request` help `get_decision`
returns the run's number, branch and pull request, the approved spec, the run's accepted plan or
null, its latest Verify report or null, `plan_to_keep` (the run number and body of the plan
`planToKeepFor` finds for the task, or null) and `plan_review_points`.

**The shared review shape.** Review spec, Review plan and Review pull request each save findings,
never a verdict. Every finding has one `destination`: `blocker` (left alone, it makes the work do
the wrong thing or fail its own criteria), `next_gate` (wording, a small gap, anything the next
agent can settle without a decision) or `outside` (it belongs to another task), and `evidence` of
1 to 500 characters: a place as `path:line`, a part of the spec, a command and its output line, or
"not checked". `save_help_result` refuses a finding that lacks either, names `findings`, and
refuses a `verdict` as `not_allowed`; the board stores `verdict` (`ready` with no blocker,
otherwise `changes`) and `blockers`. An `outside` finding has a `title` of 1 to 200 characters and
a `text` in the labels Where, Found, Problem and Impact (the labels `propose_task` checks); no
other destination takes a `title`. The three reviews are given the filing test (see Proposing a
finding): an outside finding that fails it is not saved, but listed under `unsure`, beginning
"Not filed:". A Review spec `next_gate` finding has a `where`; `edit` is refused on every finding, in every
mode, as `not_allowed` (a result stored before this holds one and still renders, without it).
`code_review` refuses `next_gate`, as no gate follows the pull request. On the card a result opens
with "Ready" or "Changes needed: N blocker(s)", then Blockers, the next-gate group and Outside the
task, each under its own heading and each finding with its evidence; an outside finding has a File
control (below). Migration 015 retired every succeeded `review` and `code_review` help saved
before the shape, so a card never shows the old one.

**Review plan.** A request of kind `plan` offers a third help beside Suggest an answer and
Explain simply: `POST /api/approvals/:id/helps` takes `{ mode: 'review_plan' }`, answers
`409 not_offered` on any other kind, and answers a press while one is queued or running with that
help. It reads the plan, the approved spec and the code, read-only. Finding kinds: `uncovered`
(`where` names the criterion), `missing_file`, `risk` and `simpler`; `choices` and `recommended`
work as in Review spec. For a `review_plan` help `get_question` also returns `previous`: null
unless the asking run has an earlier `plan` request the owner answered with words; otherwise
`diff` (a `lineDiff` from that plan to this one, or the earlier plan's whole text when `lineDiff`
returns null or the diff is longer than the text), `answer` (the owner's words) and
`earlier_review` (the verdict and findings of that request's newest succeeded plan review, without
`unsure`, or null). The helper turns `previous` into a re-review: a point of the answer dropped or
partly taken is a blocker quoting it, a change nobody asked for is a `risk`, and a settled point
is not raised again. Use these findings puts the blocker and next-gate lines (as at Review spec,
with `Decision:` and `Open choice, ask me:` lines under a finding with choices) into the words
field after any words already there, and sends nothing. With a blocker it clears Approve plan and
"Findings put in Changes to ask for." is announced; with no blocker and a next-gate finding it
chooses Approve plan and the lines go into the note for the builder ("Goes into the note for the
builder" group, "Findings put in Note for the builder." announced). Focus moves to the words
field with the caret at its end. A result of outside findings only offers no Use these findings.
At the plan gate the lines are fitted by UTF-16 code units, as the board counts an answer's text.

Review plan applies the affected-tests search to the plan: a file the change breaks that no step
lists is a `missing_file` finding with destination blocker, its evidence the `path:line` where the
file asserts, stubs or saves the old behaviour.

**Where a next-gate point goes.** At the spec gate with a blocker it joins What to change; with
no blocker it goes into the Note for the planner (the "Goes into the approval note" group), which
the planner and the Review plan helper read; the result offers Use these findings and the same
picks as with a blocker, and the lines fill that field, after any words already there, with focus
moving to it and "Findings put in Note for the planner." announced. A result with only outside
findings offers no control. At the plan gate
with a blocker it joins the words; with no blocker it goes into the note for the builder. Where a
point is not taken there, `get_decision` hands the `code_review` helper `plan_review_points`: the next-gate findings, with
kind, where, text and evidence, of the newest succeeded plan review (retired or not) on the pull
request run's newest `plan` request answered with Approve plan, and none for a high-confidence
plan or a plan kept by a Re-run. The helper raises a point the pull request leaves unsettled as a
blocker or an outside finding. That function is unchanged.

For a `pull_request` help `get_decision` also returns `test_output`, read from the newest
(`ts`, then `id`, descending) runner `test_command` event of the pull request's run:
`{ command, exit_code, timed_out, truncated }`, with no text field. `command` is the event's
target; the three flags are the payload's, or null where it lacks one. `test_output` holds the
command and its flags; the text is in the file the first message names (`pr-test-output.txt`,
below). A run with no such event gets `test_output` null and `test_output_missing`, "The board
holds no test command run for this pull request's run."; the key is absent otherwise. The helper
saves a `test` finding for a suite the file shows skipped, empty or missing that the Verify report
or plan relies on, and for Verify evidence the file does not show passing; a suite cut from the
file (`truncated`, or the file's first line being the 4,096-character line) goes under `unsure`.

**`next_step`.** A `code_review` also saves `next_step` (`merge`, `merge_and_file`,
`fix_by_hand`, `rerun_keep`, `rerun_again`) and `reasoning`. `merge_and_file` is refused with a
blocker or without an outside finding, `merge` with any finding, the three others without a
blocker, and `rerun_keep` when `plan_to_keep` is null, all as `not_offered` on `next_step`; any
other value is `unknown_action`. The PR tab shows "Next step:" and "Why:".

**Review spec `next_step`.** A `review` result also saves `next_step` (`approve`,
`approve_with_note`, `redraft`) and `reasoning`. `approve` is refused with a blocker or a
next-gate finding, `approve_with_note` with a blocker or without a next-gate finding, and `redraft`
without a blocker, all as `not_offered` on `next_step`; any other value is `unknown_action`, and a
missing step or blank reasoning is `required`. A result stored before this has neither and shows
no step. The spec gate on the Approvals tab shows "Next step:" and "Why:" after Unsure about, with
the labels "Approve as it stands", "Approve with these findings" and "Redraft with these
findings", and one step button under Why, for the latest version's result only. One press sets
the choice to the step's (Approve spec for the two approve steps, none for redraft), writes the
picked lines after the words in the one words field as Use these findings does, and sends the form
as Send answer would, unless the note had to give to fit the limit (see "A note built from
findings fits the limit"): then the press sends nothing, puts the fitted note in the field with
focus and the caret at its end, and announces "Findings put in <Note for the planner | What to
change>. <the limit sentence> Nothing was sent; check the note and press Send answer." Approve as
it stands sends the words already there as the note. A note that would be blank marks the field invalid ("Write the note for the planner, or choose Approve spec and
press Send answer." or "Say what to change.") and sends nothing. The approve steps are disabled
while the Approve spec radio is, every step while a rephrase runs, each described by the same
reason. Use these findings stays for editing before sending.

**The pull request step buttons.** On a Review card the PR tab puts one button under Why.
Merge (`POST /api/tasks/:id/helps/:helpId/merge`) rebases the pull request in at the reviewed
commit and deletes its branch (see "GitHub"), then moves the card to Done with the
`merge` move and settles the helps in one transaction; a card the PR poller already moved to Done
counts. Merge, then file (`…/merge-and-file`) first files, in one transaction, every outside
finding with no task of its title in its target project, then merges as Merge does; a failed merge
leaves the filed tasks. Close and re-run (`…/close-and-rerun`, body `{ note }`) closes the pull
request, then in one transaction moves the card Review to Failed ("pull request
closed without merging") and to Ready with the Re-run, taking the plan `keep` or `again` from the
step; the client builds the note with `fillRerunNote` (blockers in, outside findings out), and a
card the poller moved to Failed in between still gets the Re-run. Each refuses with `409` and asks
GitHub nothing when the card is not in Review, when the help is not the newest succeeded `code_review`
help that stands, when the step is another one, when the commit is null (Merge), or when there is
no plan to keep (`rerun_keep`). A refusal or no answer from GitHub (a moved head, say) moves
nothing and answers `502 gh_failed` with GitHub's message in `details.stderr` and the operation in
`details.command`; the card's problem notice shows it. A result with a null
commit shows no Merge button and says to merge on GitHub. `fix_by_hand` is labelled "Send back to
fix on the branch" and has a button that sends the card back (see "Send back with changes"): one
press builds the note as Close and re-run does and sends it with the help's id. A moving step's button is described by the line "N outside
findings not filed; they leave the card with this review." while any outside finding has
`on_board` null; Merge, then file never shows it.

**File and `on_board`.** An outside finding of a `review`, `review_plan` or `code_review` result
may carry `project`, the key of the task's own project or a linked one (any other is `not_offered`
on `findings`; on another destination `not_allowed`). The helps listing gives each outside finding
`on_board`: the key and state of a task in its target project whose title matches by `sameTitle`,
or null. File (`POST /api/tasks/:id/helps/:helpId/findings/:index/file`) creates a Backlog task
there with the finding's title and text, then a provenance line (the review, the task's key, that
the owner filed it); it answers `409` and creates nothing when a task already has the title (the
answer names its key and state), when the help is not a succeeded help of the task, or when the
finding is not an outside one. A finding already on the board shows "On the board as <key>
(<state>)" in place of File.

**GitHub.** The board and the runner call GitHub's REST API with a token, and run the GitHub CLI
only when they find none. `GITHUB_API_URL` (default `https://api.github.com`, read by both) names
the API. Every request sends `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`
and `X-GitHub-Api-Version`.

The server makes these calls and refuses any other before sending it
(`server/src/modules/github/client.ts`): read a pull request, list its files (every page of 100),
list the open pull requests of a head branch, read the repository, merge (`merge_method: "rebase"`,
`sha` the reviewed commit), delete the merged branch of the same repository (a failure of only that
delete is logged and the merge stands) and close (`{"state":"closed"}` and nothing else). A pull
request is `MERGED`, `CLOSED` (closed, not merged) or `OPEN`. The runner makes its own four
(`runner/src/github-api.ts`): create, edit the body, read and list by head; it never merges or
closes, and reports GitHub's `html_url`.

Every server caller (the PR poller, Files changed, Merge, Close and re-run, the Start task's
mark-done read, attach) goes through one resolver (`app.github`), which finds the token of a
project's repository in this order:

1. the project's saved token;
2. in `local` mode only, git's credential for github.com, asked for the repository's owner as
   username and then with none;
3. in `local` mode only, the `gh` fallback, when `gh` resolved.

A `hosted` board uses only the saved token: never the server machine's git credential or `gh`
login. With none of them a call is `502 gh_failed` and `details.stderr` says the project has no
GitHub token. The runner's order is `BOARD_GITHUB_TOKEN` from its own environment (a plain
`GITHUB_TOKEN` is not read), then git's credential in the same way, then `gh`. The board never
sends the runner a token. A credential is asked with `git -c core.askPass= -c
credential.interactive=false credential fill`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and
no askpass variable, with stdin closed after its input; after 10 seconds it counts as none, so it
never waits for a person.

`GH_BIN` (default `gh`) is resolved once at start by `@board/platform`'s rules, by the server and
the runner alike, and `gh` is started with no window of its own. When the server cannot resolve it,
it still starts and logs one line naming `GH_BIN` and "the server's PATH". The fallback runs a
short list too: the server `pr view`, `pr list`, `pr merge` and `pr close`, the runner `pr view`,
`pr list`, `pr create` and `pr edit`; `makeGh` and `Git.run` refuse any other with "the board does
not run gh <first> <second>".

A refusal or network failure is `502 gh_failed` to the person, with GitHub's message in
`details.stderr`, and a warning in the log; the PR poller and Files changed take it as "could not
read" and move nothing. No log line, event, error or response holds a token. On a runner with
neither a token nor `gh` (decided for each run) a delivery run stops in Review on its pushed
branch, and a continuing run blocks.

**A project's saved token.** `PUT /api/projects/:key/github-token` takes `{ token }` (trimmed, 1 to
255 characters, no other field). It reads the project's repository with the token first: GitHub's
401, 403 or 404 is `400 validation_error` with `details.reason` `token_refused`, another failure
`502 gh_failed`, and neither stores anything. A success stores it in `projects.github_token_enc`,
encrypted with AES-256-GCM under a fresh nonce, and answers `204`. The key is `SECRETS_KEY` (32
bytes in base64) from the server's environment: a set value of another shape stops the start with
`Invalid configuration: SECRETS_KEY …`; unset, the server starts and saving answers `409 conflict`
with `details.reason` `no_secrets_key`. A saved token that no longer decrypts is `502 gh_failed`
naming `SECRETS_KEY`. `./run dev` makes `SECRETS_KEY` in `.env` when it is blank. `DELETE` on the same path clears it and answers `204`. In `hosted` mode both
are for the project's owner (another member gets `403`). `GET /api/projects` says only
`has_github_token`; no route returns a token, apart from the runner's Claude sign-in route (see
"Agents on a hosted board"). The project's Settings page has a "GitHub token"
section: whether one is saved, a password field, Save token and Remove token; a member who is not
the owner sees only the first. It carries no AI help, as it commits nothing GitHub does not check.

**Attaching a pull request.** `POST /api/tasks/:id/actions/attach-pull-request` takes an optional
`{ pull_request }`, a number or `https://github.com/<github_repo>/pull/<n>`, and acts on the card's
latest delivery run. It answers `409` `not_offered` unless the card is in Review and that run has a
branch and no pull request. A URL of another repository is `400`, a pull request that does not
exist `404`, one that is not open `409` `not_open`, one from another head branch `409`
`other_branch`; with no body it takes the open pull request of the run's branch, `404` when there
is none. On success, in one transaction with the run row locked, it writes `pr_number` and `pr_url`
and a `pr` artifact as a run's end does, publishes the task's update, leaves the card in Review and
answers `{ number, url }`. From then on the card has its pull request as any other. It carries no
AI help, for the same reason.

**Send back with changes.** A card in Review can be sent back to a builder on the same branch and
pull request. `POST /api/tasks/:id/actions/send-back` takes `{ note, help_id? }` (`note` required,
at most 4,000 characters, stored trimmed; a blank, missing or longer note or an unknown field is
`400 validation_error`). It answers `409` and moves nothing when the card is not in Review, when
the latest delivery run has no pull request, or, with a `help_id`, unless that help is the newest
succeeded `code_review` help that stands and its step is `fix_by_hand`. In one transaction it makes
the `send_back` move (Review to Ready, which settles the card's helps) and queues the next delivery
run, a _continuing run_: it carries the continued run's branch, pull request number and URL from
the moment it is queued, `runs.continues_run` names the run it continues (the runs listing shows
it), and it holds a copy of the continued run's plan (`copied_from_run` set), so it has no Plan
phase and no plan gate. Its claim carries `continues` (the run, branch, pull request and the chain
of runs whose work is on the branch) and, as `allowed_files` and `approved_migrations`, the plan's
files, every file allowed out of plan and every approved migration of the continued runs, through
the chain.

A continuing run's `prepare` first reads the pull request. On a runner with neither a GitHub token
nor `gh` it cannot, and the run blocks there as `step_failed` (`gh pr view`), before anything is
made or sent, with the output "this runner has no GitHub token and no gh, and a continuing run
needs one to check its pull request: give git a github.com credential or set BOARD_GITHUB_TOKEN, or
install gh, then Resume; or Cancel, which returns the card to Review"; one resumed past `prepare`
blocks the same way at its next pull-request step, the push or the `pr` stage, so nothing is
sent. Otherwise it then fetches the branch and makes its worktree on the local branch set to origin's head,
never cut from the base, and records that head as the start head. Its Build and Verify handoffs
carry the owner's words in one escaped `<changes_note>` element (and no `<rerun_note>`), and the
build reports and succeeded Build summaries of every run on the branch, each labelled with its run
and attempt; an earlier run's build reports keep their tests and leave out their base runs. The builder folds each change into the commit it corrects with `git commit --fixup`
and a non-interactive autosquash rebase, and gives a change that belongs to no commit a commit of
its own. In the tests stage "no commit" means HEAD equals the start head. The send stage reads the
pull request again and, while it is open, runs `git push --force-with-lease=refs/heads/<branch>:<start
head> -u origin <branch>`; a refused send blocks the run as `step_failed` at `push`. A first run's
send stays plain, and only a continuing run's is forced. The pr stage never opens a pull request:
it rewrites the body of the continued one, from the one function
`createPr` also uses, and ends `review` with that pull request's number and URL. Verify judges the
criteria as always; its summary also says, point by point, whether each requested change was made,
and sets no verdict.

When a continuing run fails, or is cancelled, the card goes back to Review (`fail` and `cancel`
take the facts of the latest delivery run), with the failure reason shown and the pull request as
it was. The exception is a run that ends because its pull request was merged or closed (the
`run_end` carries `pr_state`): nothing is sent, the local branch is kept, and the card goes to
Failed through `fail`. The PR tab shows a section "Send back with changes" (`h3`, after the review
result, before Files changed) on a card in Review with a pull request: the field "Changes to
make", Use the pull request review with Fill note, and Send back; a blank field sends nothing and
sets `aria-invalid` with the error "Say what to change."; a note over 4,000 characters sets it with
"The note is <n> characters; at most 4,000 can be sent." and sends nothing. A send-back focuses the card's state
line and announces "<KEY> sent back with changes."

A decision help is claimed on the help lane (`POST /api/runner/helps/claim`) and shares its three
slots with question helps. The work carries the project's `repo_path` and `base_branch`, the
links, and a checkout source: `pr_branch` for Mark done in Review (the latest delivery run's
branch), `paused_run` for a Blocked stopped run, `base` otherwise. The runner writes `help.json`
(`repo_path`, `made_worktree`) in the help's run directory `~/.aidp/runs/<help run id>` before it
makes anything. `pr_branch` fetches the branch and makes a detached worktree of it, falling back
to `origin/<base>` when origin no longer has it; `paused_run` uses the paused run's own worktree
when it exists — copying its `linked.json`, making and removing nothing — and a detached
`origin/<base>` worktree when it does not; `base` makes that worktree. A worktree it makes comes
with linked checkouts under `~/.aidp/worktrees/<help run id>-linked/`, and no setup command runs.
A `help_checkout` event records the ref read, the source, whether it fell back and `commit`, the
full hash of HEAD in the worktree the helper reads (for a reused paused run's worktree, its HEAD,
without changes not committed there), and for a `pull_request` help `skipped`, each file marked
`skip` with its mark; the helper's first message carries a `<checkout ref source/>`
element and, when the help has linked checkouts, the same `<linked_projects>` element a phase
handoff carries (`linkedProjects` in `runner/src/phases/handoff.ts`) and the line "The linked
checkouts may be read and never changed." The source
`pull_request` fetches the run's branch and the base and makes a detached worktree of
`origin/<branch>`; it never falls back to the base, and fails the help with "the help's checkout
could not be made: the branch `<branch>` is not on origin" when the branch is gone. Before the
helper starts, the runner writes the whole of `git diff --no-renames origin/<base>...origin/<branch>`
to `pr.diff` in the help's run directory, uncut. Both that diff and the `--name-only` one that
names its sections run with `--no-color --no-ext-diff --no-textconv`, so the owner's git config
cannot colour, replace or convert the text. The claim's `pull_request` checkout also carries
`test_output`, picked by the server from the same event as `get_decision`'s: the event's `output`
whole, or, for an event with no `output` (a run from before the field), the line `[the board kept
only the last 4,096 characters of this run's test output]`, a newline, and `output_tail`; null when
the run has no `test_command` event. When it is a string, the runner writes it unchanged to
`pr-test-output.txt` beside `pr.diff`, and the first message carries
`<test_output path bytes lines/>` after `</changed_files>`; with null, no file and no element. The
first message carries
`<diff path bytes lines/>` and a `<changed_files>` element with one `<file path first_line lines/>`
per changed file, in the diff's order (`first_line` is the line of `pr.diff` where its section
begins); a lockfile or a generated file (`.min.js`, `.min.css`, `.map`) carries `skip="lockfile"` or
`skip="generated"`. The helper reads the diff section by section in parts of at most 1,000 lines,
skips marked files, which the board lists itself, and lists under `unsure` every file it read in
part or did not read, by directory and count when they are too many to name. It reads
`pr-test-output.txt` the same way, with Read in parts of at most 1,000 lines or with Grep for step
lines and suite tallies. A failed fetch or
worktree add fails the
help with "the help's checkout could not be made: …". The guard lets the helper read inside its
working directory and inside the linked checkouts of its `linked.json`, and Read and Grep exactly
the files `pr.diff` and `pr-test-output.txt` in its `BOARD_RUN_DIR`; every other path in the run
directory stays refused, and no other phase may read either file.

### What the Verify handoff cuts

Each time the Verify handoff is built, the runner writes the whole diff to `verify.diff` in the
run directory. It runs `git diff --no-color --no-ext-diff --no-textconv --find-renames
origin/<base>...HEAD`, so rename detection is on and copy detection is off whatever the owner's
`diff.renames` says; the path listing (`git diff -z --name-only`, same four flags) gives one path
per `diff --git` section. A diff of 60,000 characters or fewer goes into `<diff>` as it is. A longer
one keeps its first 60,000 characters, then the marker `[diff cut: <N> more characters; the rest
begins at line <L> of <path of verify.diff>]`. L is one more than the number of line breaks in the
kept text, the line holding the first character left out; a line break goes before the marker only
when the kept text does not already end with one.

The runner writes the text it builds from the test command, `exit code: …` and the 1 MiB (1,048,576 bytes) tail
`runTestCommand` keeps, to `test-output.txt` in the run directory. `<test_output>` keeps the head,
which is the first line and, when the second line is `[output cut to its end]`, that line too,
then the last 20,000 characters of the rest, with the marker `[test output cut: <N> earlier
characters; all of them are in <path of test-output.txt>]` between them.

The verifier's prompt tells it to read the rest of the diff from the marker's line (a Grep for
`^diff --git `, then the sections past the cut, but not lockfiles and generated files) and never
to pass a criterion whose evidence is in a part it did not read. The guard allows, for a verify
phase, Read and Grep of `verify.diff` and `test-output.txt` in its run directory, Bash commands on
them, which the prompt limits to read-only ones such as `sed -n '12p' <file> | cut -c 2001-4000`,
and Read of the session's own saved tool results. It still refuses `pr.diff` and any Edit or Write
of the two files, but it lets through any Bash command that breaks none of its command rules, so a
Bash command could still change them.

The runner also writes `verify-cuts.md` in the run directory: the diff line (the files not wholly
in the handoff, at most 20, without lockfiles and generated files; `from line <L>.` when the
sections could not be matched to the paths) and the test line (how many characters the cut left
out). It removes the file when the handoff cut nothing. The `pr` stage puts its contents into the
pull request body after the `Tested on` lines and before `## Verify report`.

When a decision help ends, whatever the outcome, the runner reads `help.json`: when it made the
worktree it removes the linked checkouts, the `-linked` directory and the worktree through
`guardPath` and prunes the registrations; when it did not, it removes no worktree and no
checkout, whatever `linked.json` lists. It then removes the run directory through its own guard,
`guardRunDir`, which passes exactly `~/.aidp/runs/<run id>` of the id it is given and nothing
else. Every removal is logged with caller `help`. At daemon start, before its first claim, the help
lane lists the run directories that hold a `help.json` and sends their ids to
`POST /api/runner/helps/ended` and, as an ideas run leaves the same marker, to `POST
/api/runner/ideas/ended`; the board answers the ids of runs that have ended, and the lane removes
what the end of a help removes. When that call fails the lane logs it and goes on,
and the leftovers wait for a later start.

**The plan gate.** A plan not marked `confidence: high` stops at the end of the planner's process:
the runner raises a `plan` approval with the plan as its context, inside the still-open Plan
phase. Approve plan, with or without a note, ends the phase and starts Build and resumes no session; an
answer in words alone resumes the planner's session, and its revised plan meets the gate again.
The gate's Suggest an answer saves Approve plan alone, Approve plan with a short note for the
builder (small conditions Build should keep), or words alone, and words alone only for a change
the plan must make before Build.

_The plan note._ The words of the Approve plan answer are the plan's note. The claim of a delivery
run carries `plan_note: string | null`, computed by `planNote` in `plan-history.ts`: the trimmed
words of the answered `plan` approval of option `approve` whose `context_md` equals the text of the
plan the run builds from, as for "accepted" below. For a run holding a copied plan the note comes
from the run the copy was made from (`copied_from_run`), and a copy of a copy follows the chain
back to the run whose gate approved the plan. It is `null` when no approval exists (a
high-confidence plan) or its words are blank; an older board's absent field reads as `null`. No
migration: the note is the stored answer's `text`, at most 4,000 characters. Every Build handoff of
the run, on every attempt, and every Verify handoff carries it in one escaped `<plan_note>`
element; the Plan handoff never does. The builder keeps each point while following the plan; the
note is not a criterion and never overrides the spec, and a point that needs a file the plan does
not list goes through an `out_of_plan` request. The verifier judges the criteria as always and
gives each point of the note a verdict in `save_report`'s `notes` (below); an approved
`<plan_answer>` of the run counts as the plan note only when its words are the same text as
`<plan_note>`, leading and trailing whitespace ignored. A plan's rendered text is limited to 20,000
characters, the most a `plan` approval's `context_md` holds: `save_plan` refuses a longer plan,
whatever its confidence, and asks the planner to shorten it. The rendered text escapes each `|` in a
check as `\|` and writes a line break as a space, so the table holds its columns, and the limit
counts the escaped text. If the board refuses the gate's
request with a 4xx answer, the run fails with a sentence naming the field and the problem.

_The Plan-stage refresh._ Every resume of a run whose checkpoint stage is `plan` and that holds no
kept plan (an answer in words at the gate, Approve plan, an answer to the planner's own question,
or Resume of a run blocked there) first moves the run to the current base, before any planner
process or Build starts. In order, the runner: runs `git fetch origin <base>` in the project's
`repo_path`; writes the worktree's HEAD to `plan-base.txt` if that file is missing; undoes every
uncommitted path (staged, unstaged, untracked, never ignored), restoring a path HEAD tracks to its
content at HEAD and deleting one it does not; fast-forwards the branch with `git merge --ff-only
origin/<base>`; remakes the linked checkouts from the claim's current links; runs the setup
command again (a `setup_command` event); and rewrites `excluded-paths.json` to the uncommitted
list, or to an empty list for a project without a setup command; a setup that succeeded writes
`setup-base.txt` (see "The tests stage on the current base"). A failure of any step is a
`step_failed` block at `plan`, with no phase process run. The Plan phase's branch has no commits of
its own, which is why the undo and the fast-forward are safe there. A run holding a kept plan
refreshes nothing, and a resume at Build or Verify refreshes nothing. A spec run's resume at the
`spec` stage uses the same refresh (see "A spec run"). Approve plan does the refresh, then ends the phase
and starts Build as before.

_The base-moved note._ Each time a planner process starts, resumes or restarts, the runner writes
the worktree's HEAD to `plan-base.txt` in the run directory: the commit the planner last read.
When the refresh leads to continuing the planner's session and HEAD differs from that commit, the
message starts with a note: the old and new commits, the number of commits between them, the paths
changed between them (sorted, the first 100, then `and <k> more`), and a request to check the plan
and save a revised one with `save_plan`; the owner's message follows unchanged. A planner session
started afresh gets no note. A run paused before `plan-base.txt` existed resumes without error.

_The saved answer._ Before the refresh, the runner writes the answer the resume is about to
deliver to `pending-answer.json` (the words, or an approval), replacing any earlier one. If the
refresh blocks, the owner's Resume carries only the nudge; when `pending-answer.json` exists the
runner delivers the saved answer in its place and sends a runner `tool_call` event `saved_answer`
(`delivered the owner's answer kept from before the block`, or `went on to Build on the Approve
plan kept from before the block`), which the Timeline shows. Saved words are deleted as soon as
`phases.resume` or `phases.restart` returns, whatever the process's result; a saved approval is
deleted once the `build` checkpoint is sent; a refresh that blocks, or a process that fails to
start, leaves the file. A message other than the nudge is never replaced.

**Re-run.** A Failed card offers two choices, both the `rerun` move (Failed → Ready) with the
latest approved spec. `POST /api/tasks/:id/actions/rerun` takes an optional body
`{ "plan": "keep" | "again", "note": string }`, checked against a TypeBox schema with
`additionalProperties: false`; no body means `again` with no note, `keep` with no plan to keep
answers `409 conflict` and moves nothing, and an unknown field, any other `plan` or a `note` of
over 4,000 characters answers `400 validation_error` naming the field.

The `note` is stored trimmed in the new delivery run's `note` column (null when blank), so a
resumed run reads it from there. With plan again the Plan handoff carries it in a
`<rerun_note>` element and no other phase does; with keep plan every Build handoff and every
Verify handoff of the run carries it. It is the owner's word on the earlier run and no
criterion: the planner's, builder's and verifier's prompts say it never overrides the spec, a
change to a criterion still goes through the plan gate's withdrawn list, and Verify reads it as
context only. On a Failed card the Re-run buttons sit beside the field "Note for the next run", whose hint reads
"Sent with either Re-run button, or with Redraft spec, which needs it." **Redraft spec** sends
that note to the spec-writer: a note blank after trimming sends nothing and shows "Say what to
change in the spec." on the field (`aria-invalid`, announced, focus in the field); a note over 4,000
characters is refused before sending with "The note is <n> characters; at most 4,000 can be sent."
(`aria-invalid`, announced, focus in the field; the board's own refusal keeps its words as a
fallback); the note is sent trimmed; on success focus moves to the state
line and "<key> goes back to the spec-writer." is announced.
Use the pull request review appears when a succeeded `code_review` help of the new shape, retired
or not, names the latest delivery run as its `pr_run_id`; the helps listing returns the newest
such help for a Failed card. Each finding is put in the note or left out (blockers start in,
outside findings out), and Fill note writes the chosen lines, each with its evidence, after the
words already there, under "From the pull request review of <date and time>, at commit <12
characters, or unknown>:". It sends nothing. Over the limit it fits the note as below, and
announces the limit sentence after "Pull request review put in the note for the next run."; when
the limit leaves out every chosen finding the field stays and "No finding fits in the 4,000-character
limit; Note for the next run is unchanged." is announced.

**A note built from findings fits the limit.** The builders (Use these findings at both gates, the
step presses, Fill note on a Failed card and in Send back, and the PR tab's step press) count a
note as its route does: in Unicode code points, and in UTF-16 code units for the plan gate. A note
that fits is built as always. Over 4,000, the owner's words, each finding's head, its `Decision:` or
`Open choice, ask me:` line, a pull request finding's evidence and the "From the pull request
review" line stay whole, and only the finding texts are cut, to one cap: the largest of 41 or more
with which the note fits. A longer text becomes its longest prefix of at most cap − 1 units that
splits no surrogate pair, then "…". When no cap of 41 fits, the last finding is left out whole and the
cap is worked out again, until the note fits or none is left, when the note is the owner's words.
The sentence "To fit the 4,000-character limit, <n> finding(s) was/were shortened [and <m>
was/were left out]." follows the usual message (and ends the PR tab's moved message). When every
picked finding is left out, "No finding fits in the 4,000-character limit; <field label> is
unchanged." is announced, and nothing is sent by a step press. Before sending, the spec gate's
words field, the plan gate's, the Failed card's note (both Re-run buttons and Redraft spec) and
Send back's field refuse a note whose trimmed length passes the limit: "The note is <n>
characters; at most 4,000 can be sent." with `aria-invalid`, `aria-describedby` and focus.

- **Re-run and plan again** queues a run whose planner is handed the earlier plans. The
  handoff carries the newest plan any earlier delivery run saved on the same spec version in a
  `<previous_plan run="<n>" spec_version="<v>" accepted="yes|no">` tag; when that plan was not
  accepted and an older accepted one exists on the same version, both are carried, the newer
  first. When no earlier run saved a plan on the run's own version, the same rule applies to the
  newest earlier version on which one did. Each holds the
  plan's rendered text (at most 20,000 characters), escaped like the other tags, and is separate
  from the `<plan>` tag Build and Verify get. The planner's instructions call a previous plan a
  starting point to check against the spec and the code and to revise, never to carry out, and
  say `accepted="no"` was never approved. Its new plan meets the plan gate like any plan. With no
  earlier plan on that version the handoff is unchanged.

  A **revision** is the 1-based number of a plan among the plans one run saved, in the order
  saved. The claim carries `revision` and `referenced` on each `previous_plans` entry and
  `revision: number | null` on each `plan_answers` entry: an answer's revision is that of the
  same-run plan whose text equals the approval's `context_md` (when several match, the newest
  saved at or before the answer, else the newest of them; null when none). Besides the plans
  above, the planner is shown each earlier plan a worded answer on any spec version refers to,
  flagged `referenced`, ordered by run then revision, never twice and never from the current
  run. The handoff writes `revision="<n>"` after `spec_version` on a `<previous_plan>` and a
  `<plan_answer>` whose revision is known (Plan only; Verify's `<plan_answer>` tags carry no
  revision), and writes a referenced plan, after the others, only when a `<plan_answer>` the
  answer bound kept names its run, spec version and revision. An older board's absent fields
  mean no attribute and no referenced plan.

  The claim also carries `build_answers: { run, spec_version, kind, decision, request, text }[]`:
  the answered `out_of_plan`, `migration`, `question` and `questions` approvals raised in a
  Build phase of the task's delivery runs on every spec version, oldest answered first (ties by
  approval id), kept apart from `plan_answers` so that Verify and a `save_plan` withdrawal never
  read them. The Plan handoff writes one escaped
  `<build_answer run="<n>" spec_version="<v>" kind="<kind>" decision="<decision>">` tag per
  entry of earlier runs, after the `<plan_answer>` tags, its body the request and then the
  words; their trimmed requests and texts total at most 20,000 characters (newest kept whole,
  the first that does not fit ends the walk) and
  `<build_answers_left_out count="<k>" runs="<r1>,<r2>,…"/>` follows the last tag. Build and
  Verify carry none. The planner's instructions say a `revision` names the previous plan the
  answer was written against, so a correction naming a step applies to that plan; that a
  `<build_answer>` is kept unless the spec or the code rules it out; and that it is no
  plan-gate answer, so no withdrawal quotes it.

  The claim also carries `plan_answers: { run, spec_version, approved, text }[]`, the owner's words
  at plan gates: the answered `plan` approvals of the task's delivery runs on every spec version
  whose answer text is not blank, the run's own included and a run that holds a kept plan
  included, oldest answered first (ties by approval id), with the text trimmed; `approved` is
  true exactly when the answer chose Approve plan. An older board's absent field counts as
  empty. The Plan phase's handoff leaves out the answers of the current run, which the planner's
  resume message already carries; the Verify phase's handoff carries those on the run's own version, with the same
  `<plan_answer>` tags, so the verifier can read the words behind a withdrawal. Build's handoff
  carries no `<plan_answer>` tag; it carries the approved plan's note as `<plan_note>`. Each is one `<plan_answer run="<n>" spec_version="<v>" approved="yes|no">` tag,
  after the `<previous_plan>` tags. Their trimmed texts total at most 20,000 characters,
  counted before escaping: the runner keeps the newest whole, stops at the first that would
  overflow, leaves every older one out, and adds
  `<plan_answers_left_out count="<k>" runs="<r1>,<r2>,…"/>` after the last tag. The planner's
  instructions say the new plan keeps every correction, or names the one the spec or the code
  rules out and says why; the newer of two conflicting answers wins; and the left-out tag means
  older answers were not shown. A previous plan or answer whose `spec_version` differs from the
  `<spec>` element's version was given on an earlier spec: the planner's instructions say the
  current spec wins over it, a correction is kept where the spec still leaves room and otherwise
  named with the reason it no longer applies, and `save_plan` accepts a withdrawal only when it
  quotes an answer on the current version. An older board's entry without `spec_version` reads as
  the run's own version.

- **Re-run with this plan** is offered, as the primary button, only when the task has a plan to
  keep; the task view reports it as `plan_to_keep: { run }`. In one transaction the run is queued
  and the plan to keep is copied into it as its own `plan` artifact, with the same `body_md` and
  `data` and the number of the source run in `artifacts.copied_from_run`; the source artifact is
  untouched. The Plan tab marks it "Kept from run <n>", and the run's Timeline lists it under
  Runner.

A plan is **accepted** when its confidence is `high`, when it is a copied plan, or when the owner
chose Approve plan on a `plan` approval of the same run whose context equals the plan's text
exactly. Only the text ties an approval to a plan; neither the phase nor the time does, and
whether Build ever started does not matter. The plan to keep is the newest accepted plan of any
earlier delivery run whose spec version equals the latest approved version, never a plan saved on
an earlier one. A Failed card can go back to its spec (Redraft spec, or Edit on the Spec tab); a
new version, once approved, has no plan to keep until a run saves one, and Re-run with this plan
then answers `409 conflict`. A planner starting with no kept plan is shown earlier plans across
versions (below).

A run holding a copied plan starts no planner: it has no Plan phase and raises no plan gate, and
after `prepare` it goes to Build, whose allowed files are the copied plan's. Its checkpoints name
the copied plan, and a resume from any stage before Build goes on to Build with it. The claim
tells the runner (`kept_plan`); it also carries `previous_plans` for a planner starting again,
which a run holding a copied plan leaves empty. Out-of-plan allowances and migration approvals
belong to the run that got them: a new run asks again. The kept plan is used as written and is
not checked against changes to the base branch since it was written; the new worktree is cut
from the current `origin/<base>`, and Build and Verify meet any drift as in any run.

**Writing `.claude/` in Build.** Claude Code refuses a write under `.claude/` as a sensitive file,
even in `acceptEdits`. Build lifts this for a path the plan or an `out_of_plan` answer lists, in
two ways: the run directory's `settings.json` allows `Edit(.claude/**)` and `Write(.claude/**)`
(no leading slash: `//` is absolute and `/` is relative to the settings file, while a bare pattern
is relative to the worktree), and the guard answers a listed `.claude/` path with a PreToolUse
output whose `permissionDecision` is `allow` (`Verdict` `send`, written by `board-cli guard`). The
path is judged by its canonical path relative to the worktree, case folded where the disk folds
it. No other call gets that output. `.claude/settings.json` and `.claude/settings.local.json` at the
worktree root are refused to the file tools whatever the plan lists, with a reason saying the
owner edits them by hand, because the run's own Claude Code loads them; a `Bash` write to them is
checked only against the plan's list, as before.

**Out-of-plan edits.** In Build the guard refuses a file outside the run's allowed list and tells
the builder to ask with `request_approval` kind `out_of_plan`. Allowing the change adds the files
to the allowed list for the rest of the run. An answer in words with no option is accepted but allows
nothing, for `out_of_plan` and `migration` alike: its resume message says that no file was allowed
(or the migration was not approved) and that the words are not permission, repeats the words, and
tells the builder to change only what it may already change or to ask again (for a migration with an
earlier approved version, to put that version back); the Approvals form's words hint says the same
until an option is chosen. The guard checks a path against the run's worktree,
taken from `BOARD_WORKTREE` (set by the runner in every phase process) and resolved with
`realpathSync.native`, whatever directory the last `Bash` call ended in; the hook input's `cwd`
only resolves a relative tool path. It compares the path in its canonical form, so a path
reaching the worktree through a symlink or a short name gets the verdict of its real form; a
`.env*` name other than `.env.example` is refused in either form. A path with no canonical form is refused. When
`BOARD_WORKTREE` is unset, empty or does not resolve, the guard refuses every tool call, naming
the variable.

**Paths by the OS's rules.** Every path the runner compares (the guard's, the removal guard's,
the git queue's) is judged by the rules of the OS the runner is on, through `@board/platform`
(`absolutePath`, `canonicalPath`, `samePath`, `isInside`, `relativeInside`), whose rules the
server's repository paths use too. A path is first read as Git Bash writes it on Windows
(`/d/wt/x` is `D:\wt\x`), then made absolute against the call's directory, then canonical: the
OS's own real path (`realpathSync.native`: a long name for an 8.3 short one, the disk's case) of
its deepest existing ancestor, then the remaining segments as given. A relative path, a `.` or
`..` segment, or any error but "does not exist" gives none. Two canonical paths are the same, or
one is inside the other, segment by segment, ignoring case on Windows and macOS and not on Linux;
a path's place in the worktree is its canonical segments past the worktree's, joined with `/`.
A `.env*` name is matched ignoring case on Windows and macOS, and on Windows with its trailing dots
and spaces removed, as Windows writes the name. On Windows a file-tool path with a `:` after its
drive (an alternate data stream, such as `.env::$DATA`) is refused as one with no canonical form.

An entry of the allowed list matches a path when it equals it, or when it ends with `/` and the
path starts with it, so `tests/ui/__screenshots__/webkit/` covers every file under it. One runner
function (`judgeAllowed`) does this for the guard, the post-`Bash` check and the files gate. A `/`
entry never covers a migration, which still needs the owner's approval, a `.env` file, whose
name the guard refuses and the shared matcher never takes as covered, or `.env.example`, the one
`.env*` name a run may edit, and only when the plan or an allowance lists it by an exact entry;
every other `.env*` file stays refused. On Windows and macOS the matcher takes neither name as
covered by a `/` entry in any case.

_Another case._ On Windows and macOS a path is also allowed when it matches an exact entry, or the
folder of a `/` entry, ignoring case, and every segment in which the two differ in case is already
there in the path's case. For the guard a segment is there when the worktree holds it. For the
post-`Bash` check and the files gate it is there when the fork point holds it in that case
(`git ls-tree` of the merge-base), or an entry of the allowed list spells the path up to and
including that segment that way. Any other match ignoring case is refused with the _planned
spelling_: a segment already there keeps its case, the other segments the entry names take the
entry's case, and the path keeps its own below a `/` entry. In Build the guard refuses the
file-tool call with that spelling and says to write the file at exactly that path; it does not say
the path is outside the plan. A path the matcher allows counts as listed everywhere the guard asks,
so a listed `.claude/` path is told to be allowed. Each judge accepts the spelling it gives; a
folder a command made empty in another case is there for the guard and not for the gate, whose
rename settles it. Migrations are judged as before: an approved one by its approval, and an
unapproved one that an entry matches ignoring case is reported as not approved. On Linux another
case is another path.

`save_plan` refuses a step
file that names an existing directory in the run's worktree without the trailing `/`, and the
worktree's root (`/`, `./`, `.`); `request_approval` kind `out_of_plan` refuses the same two on
`files[i]` and opens nothing. A path that does not exist is taken as a file to be created. The
plan's rendered text and the message after Allow write a `/` entry as "(every file under it)".

_Allow files._ While a delivery run is blocked as `step_failed` at `tests`, the card shows an Allow
files form after Command output: a textarea "Files to allow" (one path per line) and a button.
`POST /api/tasks/:id/actions/allow-files` takes `{ files }` (1 to 50 entries, each trimmed, 1 to
300 characters, kept once) and answers `409 conflict` for any other card. It refuses a path with
`400 validation_error` and `details` `{ field: 'files', path, reason }`; the reason is the first of
`blank`, `worktree_root`, `absolute`, `outside` (a `..` segment), `directory_without_slash` (an
existing directory of the run's worktree), `env_file` (never returned for `.env.example`) and
`migration`, from one function
(`allowPathReason`) that the `recommend` result check also uses without the worktree. An accepted
allowance is one `out_of_plan` request on the blocked run, already answered `allow`, with a null
`phase_id`, the question "Files the owner allowed while the run was blocked at tests" and the
paths in `files`. The block, the task's state and the checkpoint do not change; the request is
never current, shows under Answered in Approvals, and `allowedFilesFor` counts it, so every later
claim of the run, and of a run that continues it, carries the files in `allowed_files`. The runner
writes them to `allowed-files.json` on resume, so the files gate passes them, committed or not.
On success the card announces "Allowed <n> file(s) for this run. Commit the fix in the worktree,
then Resume." and focus moves to Resume; a refusal puts "<path>: <reason>" on the field's error and
focuses it; an empty field sends nothing and says "Name at least one file".

_The files gate._ The guard checks only the file tools, so a change written through `Bash` (a
script, `sed -i`) is checked afterwards, on what the worktree holds. In the `tests` stage, after
the stage's fetch and setup (see "The tests stage on the current base") and before the rebase, the
commit count and the test command, the runner lists the paths the branch
changes: _committed_ is the net difference from the merge-base with `origin/<base>` as last
fetched (`git diff -z --name-only --no-renames`, so deletions and both sides of a rename count and
a path restored to its fork-point content does not), _uncommitted_ is staged, unstaged and
untracked paths, never ignored ones. Every listing runs with `-z`, so a path with non-ASCII
characters or quotes comes back as stored. A path that no allowed entry matches (exactly, or as a `/` prefix), or is a
migration the owner has not approved (even if the plan lists it), is a violation, and so is a path
named in another case than the plan (see "Another case"), with the reason `named in another case
than the plan`. For such a path the report gives no undo and no request: it lists the planned
spelling and one command per file or folder to rename, top down, each through a temporary
`rename-<name>` in the same folder and both moves on one line, with `git mv` where git tracks a
path there and `mv` where it does not, and says to commit the rename of a committed path, which
stays reported until then. The builder's prompt allows those renames. With any violation, the
runner writes `files-gate-report.md` in the run directory, does not run the test command, and sends Build round again with
the failing report `files_gate` in the checkpoint; `handoffFor('build')` reads the report from
the file, or uses a fixed text when it is missing. The report wins over a build with no commit,
and a run resumed at the `tests` stage runs the gate again. It shares the Build attempts, which a
runner cause may take up to attempt 3 and only a failed Verify on attempt 3 extends to 4 (a
violation on attempt 3 or 4 blocks the run, see below). Each gate run sends a
runner `tool_call` event `files_gate`: `error` with `<n> paths the run does not allow` and the
`violations` (`path`, `reason`, `committed`, and `planned` and `tracked` for a path in another
case) in its payload, or `ok` with `every changed path is
allowed`. The gate does not write `gate-head.txt`; the tests stage does, once (see below).

A violation on attempt 3 or 4 does not end the run. The gate still writes `files-gate-report.md`
and sends the `files_gate` event, then blocks the run as `step_failed` at `tests`, attempt
unchanged, with the command `files gate`. The block's output is the line `the build changed files
the run does not allow, on attempt <n>`, one line per path with its reason and whether it is
committed (sorted, the first 20, then `and <k> more`), and an instruction: allow each path the
work needs with Allow files on the card, or undo it in the worktree (restore a committed path to
the fork point and commit the undo, delete an uncommitted file), then Resume; a migration cannot be
allowed there and must be undone. A path in another case is listed with its planned spelling, and
the instruction for it is to rename it. The same holds on the no-commit path, whose instruction also says
that the build made no commit and that the work must be committed in the worktree before Resume,
or Resume ends the run failed: a Resume with the gate passed and still no commit ends the run
`failed` with `the build made no commit on attempt <n>`, as before. Resume runs the `tests` stage
again from step 1, with the files the owner allowed in its claim.

_Excluded paths._ What the runner's own commands write is not the builder's. `excluded-paths.json`
holds those paths: right after the setup command in `prepare` (and again in each Plan-stage
refresh and each run of setup in the tests stage) it is set to the uncommitted list,
and around each run of the test command the runner adds every uncommitted path that the run
created. Exclusions apply to the uncommitted list only and go by path; a committed path is never
excluded, so committing `git add -A` output of setup is a violation. Files the builder's own
commands create before the runner's first test run are not excluded: on attempt 1 they count
until the builder deletes them, which is the cost of a builder that runs the tests itself.

_The tests stage on the current base._ The tests and Verify run on the branch rebased onto the
base as it stands when the `tests` stage starts, with setup run on that base. In order, the
runner:

1. Finds a rebase of the run's branch still in progress, and treats it as a conflict (below). A
   rebase is of the run's branch when `git rev-parse --git-path rebase-merge` or `rebase-apply`
   (a linked worktree's `.git` is a file, so the state is never joined onto the worktree
   directory) names a directory whose `head-name` is `refs/heads/<branch>`; its `onto` file is the
   commit the rebase is onto.
2. Blocks the run as `step_failed`, command `git checkout`, when the worktree is on another
   branch than the run's (or on a detached HEAD) and no rebase of the run's branch is in
   progress; the output gives `git checkout -B <branch>` to run in the worktree, then Resume.
   Nothing is fetched, counted, run or written.
3. Runs `git fetch origin <base>` in the project's `repo_path`, then counts the new commits
   (`origin/<base>..HEAD`). With none, the runner undoes nothing and runs no setup, rebase or
   test command, and writes neither `gate-head.txt` nor `tested-base.txt`; it runs the files gate
   on the worktree as it stands (a violation sends Build round with `files_gate`, as always), and
   otherwise sends Build round with `no_commit`, the builder's uncommitted edits still in place.
   A failed setup writes its leftovers to `excluded-paths.json` before it blocks, so the gate on
   this path does not report them. Otherwise a rebase is owed when `origin/<base>` is not an
   ancestor of HEAD.
4. When setup is owed, undoes every uncommitted path; unless a rebase is owed, it then runs the
   setup command (a `setup_command` event), rewrites `excluded-paths.json` to the uncommitted list
   and writes `setup-base.txt`. A failed setup first writes `excluded-paths.json` (with the
   fingerprints) as the uncommitted list, then blocks the run as `step_failed` at `tests`.
5. Runs the files gate.
6. When a rebase is owed: undoes every uncommitted path, runs `git rebase origin/<base>`, and on
   success runs setup, rewrites `excluded-paths.json` and writes `setup-base.txt`.
7. Writes the worktree's HEAD to `gate-head.txt` (its only write), so the push stage compares
   against the rebased HEAD, and the fetched `origin/<base>` commit to `tested-base.txt`. Then the
   test command runs, and the runner acts on its result (below).

_The test command's result._ This applies to every project's test command. Every run of the
`tests` stage runs the test command, a Resume's included, whatever HEAD is. A run has one of four
results, decided in this order: timed out (`timedOut`), passed (`exitCode` 0), failed (any other
number, including one such as 137 from a child killed by a signal), and not run or killed
(`exitCode` null with `timedOut` false). The `test_command` event is sent first, whatever the
result. The same applies when the test command runs inside a Verify started afresh after a resume.
A test command that ended after the daemon began to stop has none of these results: the run is
blocked `runner_stopped` before anything is judged, in the tests stage and in such a Verify alike.

The event's payload holds `exit_code`, `timed_out`, `truncated`, `output_tail` (the output's last
4,096 characters) and `output`: the whole text the runner writes to `test-output.txt` in that call
(the `exit code:` line, a `[output cut to its end]` line when cut, then the output the runner
kept, at most 1,048,576 bytes), and `passed_at`: the commit the run was given in
`BOARD_TESTS_PASSED_AT`, or null.

Each time the command exits 0 without timing out, the runner writes the worktree's HEAD at that
run to `tests-passed.txt` in the run directory; a run that fails, times out or does not run
leaves the file as it was. While the file exists the next run of the command, in a later round
or a Verify started afresh after a resume, is given its commit as `BOARD_TESTS_PASSED_AT`, set
on the test command only; without the file the variable is absent. A run that continues a
reviewed run has its own run directory, so its first round has no file and runs in full.

- Passed: the run goes on to Verify.
- Failed on attempt 1 or 2: no verifier starts. The runner writes `test-command-report.md` (the
  command, `exit code: <n>`, a line `[output cut to its end]` when the output was cut, the last
  20,000 characters of the output, and the instruction to make the command pass and commit,
  changing only the plan's files, to ask with `request_approval` kind `out_of_plan` for a failing
  file outside the plan that the change breaks, and to say in the summary, changing nothing, when
  the failure is not caused by the change), and Build goes round again with the failing report `test_command` in the
  checkpoint. `handoffFor('build')` reads the file, or a fixed text naming the test command when it
  is missing.
- Failed, whatever the attempt, with no Claude Code refusal in the output but a line that
  `missingPrerequisite` finds: the run is blocked as `cannot_run`, `missing` `prerequisite`, at
  `tests`, with the attempt unchanged, no `test-command-report.md` and no Build or Verify. A line
  matches when, with leading whitespace and an optional leading `✗ ` removed, it begins with
  `Docker is not installed.`, `Docker is installed but not running.` or `Chromium cannot start.`
  (charter's `need_docker` and the `run` script's `need_chromium`); a line that only contains one
  is no match. The block's `command` is the test command and its `message` the matched line, as
  the line has no `✗ `. A refusal in the output blocks as `refused` first. The same applies in a
  Verify started afresh.
- Failed on attempt 3 or 4 (attempt 4 is reached only through a failed Verify on attempt 3): the
  run is blocked, not ended, as `step_failed` at `tests`, with the attempt at 3 or 4. The block's command is the test command; its output is the first line below, the line
  `exit code: <n>`, the last 4,096 characters of the output, and the instruction.
- Timed out, or not run or killed, on any attempt: the run is blocked the same way with the attempt
  unchanged and no Build or Verify. The output is the matching first line below, the last 4,096
  characters of the output, the line on a cause outside the code below, and the instruction.
- A Build that changed nothing: when a Build ends ok on an attempt whose failing report is
  `test_command` and HEAD equals the commit in `gate-head.txt`, the runner does not run the test
  command again. The Build phase ends as succeeded and the run is blocked at `tests`, attempt
  unchanged, with the first line below and the instruction. This check is made when a Build ends,
  never by the `tests` stage.
- A Build that a failed Verify started and that changed nothing: when a Build ends ok on an attempt
  whose failing report is a Verify report, the run ends `failed`, with no tests stage, Verify or
  further Build, when all five hold: HEAD equals the commit in `gate-head.txt`; the Build phase saved
  no `build_report` artifact; the `tested` mark exists; after the base is fetched `origin/<base>`
  equals that mark; and no uncommitted path is absent from `excluded-paths.json`. If one does not
  hold, the run goes on to the tests stage. The reason is the failed-Verify reason followed by
  `; the build on attempt <n> changed nothing: <summary>`. The other runner causes are not checked.

- A Build that stopped at its spec's gate: when a Build ends ok and its own phase (found by phase id,
  never by attempt) saved a `stop_build` artifact, the latest counting, the runner decides before the
  tests stage whether the stop stands. It stands when this Build made no commit (HEAD equals the
  commit in `gate-head.txt` when an earlier tests stage recorded one; otherwise, after the base is
  fetched, the tests stage's own measure: no new commits over the base, or on a continuing run HEAD
  equal to its start head) and no uncommitted path is absent from `excluded-paths.json`. A stop that
  stands records the Build phase as succeeded, runs no tests stage, files gate, Verify or further
  Build, sends no `no_commit` round, and blocks the run as `step_failed` at stage `build`, attempt
  unchanged: the command is `the Build stopped at its spec’s gate: <check>` (the check cut to 200
  characters) and the output is `Result: <result>`, `Why the build stops: <why>` and `Resume runs
Build again, once what the check needs has changed.`; Resume starts a new Build phase on that
  attempt. A stop that does not stand is ignored and the run goes on as before; it also skips the
  check of the previous item (a failed Verify's round that changed nothing), because the stop is a
  `build_report` artifact. A Build with no stop is unchanged: no commit sends a Build round with
  `no_commit`, and on attempt 3 ends the run `failed` with `the build made no commit on attempt 3`.

The blocks' first lines, and the line on a cause outside the code that only a timeout or a
command that did not run adds before the instruction:

```
the test command could not run: this machine lacks something it needs
the test command failed on attempt <n>
the test command was killed after its timeout
the test command did not run or was killed
the build changed nothing after the test command failed
If the cause was outside the code, for example the machine slept or the disk was full, Resume runs the command again as it is.
```

The `cannot_run` block for a prerequisite has its own `output`: the first line above, the last
4,096 characters of the test output, and `Fix this machine as the output says, for example start
Docker or install Chromium, then Resume. Resume runs the command again as it is.` Its card shows
`The test command `<command>` could not run during the tests: <message> Fix this machine, then
Resume.`; a `cannot_run` block with `missing` `command` shows `The test command `<command>` does
not exist in this repository: <message> Change the test command, then Resume.` Both offer Resume
and Cancel and no Allow files, show the output in the `Command output` disclosure, and a move to
Blocked with either is announced as the moved sentence followed by that text, as a refusal is. The
server's `blockOf` stores the block with the last 8,000 characters of `output` and `message`, and
refuses one without `missing` (`prerequisite` or `command`), `command`, `message` or `output`.

The instruction that ends each block reads: ``In <worktree>, make `<test command>` pass and
commit the fix, then Resume. A failing file outside the plan that this branch breaks is first
allowed with Allow files on this card, then fixed and committed in the worktree, then Resume. Only
a failure that also happens on the base is fixed on the base branch: push the fix to
`origin/<base>`, then Resume, and the tests stage rebases the branch onto it before the command
runs. Only committed work is tested: Resume undoes uncommitted changes first, and a committed path
the run does not allow blocks the run at the files gate.`` Resume runs the `tests` stage again from step 1.

In a Verify started afresh after a resume, a result other than passed acts the same way from the
`tests` stage: a fresh verify phase is dropped without a `phase_end`, a recorded phase whose
session is gone ends as not succeeded (`phase_end` `failed`) and is never restarted, and the
checkpoint then written names no verify phase.

A failing file outside the plan costs one Build round, not two. When the branch's change breaks it,
the builder calls `request_approval` with kind `out_of_plan`, naming that file and any file its
failure depends on (a fixture, a global setup), and ends its turn. When the change did not cause
the failure, the builder says so in its summary and changes nothing, and the run blocks with `the
build changed nothing after the test command failed`. A run
whose test command already fails on the base, or fails at random, and whose Builds keep
committing, uses up the Build attempts and then blocks, at the tests or at the files gate
when a Build changed a path outside the plan.

`excluded-fingerprints.json` in the run directory maps each path in `excluded-paths.json` to the
SHA-256 of its content in the worktree when the runner last wrote it, or to `absent` when the
path is not there. It is written wherever `excluded-paths.json` is, and refreshed for every listed
path after each setup run and after the test command in this stage. `ignored-paths.json` lists the
gitignored paths the runner's own commands produced, as `git ls-files -z --others --ignored
--exclude-standard --directory` gives them (an ignored directory is one entry, with a trailing
slash). It starts as the listing taken once the worktree is prepared (or made again on resume) and
grows by the paths new in the listing after each setup run (a failed one included) and the test
command; it only grows when it exists, so a run started before it never gains a partial record.

Before every run of the test command, in this stage and in a Verify resumed with no test output,
the runner undoes the builder's uncommitted paths: those not in `excluded-paths.json`, and those
in it whose content now differs from their fingerprint (restored to `HEAD`, or deleted when `HEAD`
does not track them; the runner's own earlier change is not restored). It also removes every
ignored path in the current listing that `ignored-paths.json` does not hold, recursively and never
outside the worktree. It keeps the other excluded paths and setup's own output (for example
`node_modules/`), runs no setup and leaves `excluded-paths.json` as it is. A run without a
fingerprint file keeps every excluded path, and one without `ignored-paths.json` removes no
ignored path. No undo touches a commit: `HEAD` and the pushed branch do not move. Only committed
work is tested, verified and pushed. Known limits: a file the builder writes inside an ignored
directory already in `ignored-paths.json` is not seen; and a new ignored entry the builder's own
install made (a workspace-local `node_modules/` where none existed, one entry in the listing) is
removed before the test command and not rebuilt, since setup runs again only when the merge-base
moved, so the test command can fail on it.

When the Verify phase ends, in every way it returns (ok, not ok, or with no report), the runner
undoes what the verifier left, chosen the same way: uncommitted paths not in `excluded-paths.json`,
excluded paths whose content differs from their fingerprint, and ignored paths not in
`ignored-paths.json`. When it undoes any it sends a runner `tool_call` event `undo_verifier_files`
(status `ok`, target `undid <n> paths the verifier left`, payload `paths`, sorted); with none, no
event. They are not added to `undone-paths.json`. Known limit: files left by a runner stop in the
middle of Verify are undone at the next test run, as the builder's.

`undone-paths.json` in the run directory lists, sorted and once each, the paths the runner undid
as the builder's (an ignored path included). It is emptied once, when the Build phase ends ok,
before the stage becomes `tests`, so a tests stage the runner restarts keeps what its first pass
undid; the setup-owed and rebase-owed undos, the base-conflict undo and the undo before the test
command add to it. When it is not empty, the
Verify handoff's `<note>` says which paths were undone before the test command ran (after the
base-moved note, separated by a blank line), and the next Build's `<verify_report>` ends with a
paragraph naming them, whatever the failing report (never `no_commit`). A missing file reads as
empty.

`setup-base.txt` holds the merge-base of HEAD and `origin/<base>` as of the last setup that
succeeded: `prepare`, the Plan-stage refresh, a worktree remade on resume, and the tests stage
each write it after a successful setup, and a failed setup leaves it as it was. Setup is owed when
the project has a setup command and the file is missing or differs from that merge-base, so a
branch the builder or the owner rebased gets setup again, and a run started before the file
existed gets it once.

Each time the runner undoes uncommitted paths in this stage it first takes the ones not in
`excluded-paths.json`, which are the builder's (before the test command, also the changed excluded
paths and the new ignored paths, named alike); when there are any it sends a runner `tool_call`
event `undo_uncommitted` (status `ok`, target `undid <n> paths the build left uncommitted`,
payload `paths`).

A rebase that succeeded sends a `base_rebase` event, status `ok`, target `rebased onto <sha>, <n>
commits later`, payload `from` (the merge-base before), `to`, `commits` and `paths`. A conflict,
whether from the runner's rebase or a half-finished one found in step 1 (the builder left it, or a
resume found it), does not run the test command. The runner lists the unmerged paths, runs `git
rebase --abort` (which leaves the branch as it was), undoes every uncommitted path, sets
`excluded-paths.json` to an empty list, deletes `setup-base.txt` and writes
`base-conflict-report.md`: the commit the rebase was onto, the conflicting paths, and the
instruction to run `git rebase origin/<base>`, resolve, `git add` and `git rebase --continue`. A
`base_rebase` event with status `error`, target `<n> paths conflict with the base` and payload `to`
and `conflicts` is sent. On attempt 1 or 2 Build goes round again with the failing report
`base_conflict` in the checkpoint, sharing the Build attempts (attempt 4 only after a failed Verify on attempt 3); `handoffFor('build')` reads the
report from the file, or uses a fixed text when it is missing. On attempt 3 or 4 the run is blocked
instead of ended: `step_failed` at `tests`, command `git rebase origin/<base>`, output the paths
and the instruction to rebase by hand and Resume. The attempt stays as it was, and Resume runs the
`tests` stage again from step 1. A tests stage where no rebase was owed and none was in progress
sends no `base_rebase` event. The linked checkouts are not fetched or remade in the `tests` or
`push` stage, only a continuing run's send is forced (with an explicit lease), and the base is
never merged in.

_The half-finished rebase on resume._ A resume whose worktree is not on the run's branch looks for
a rebase of that branch in progress (above). Without one, and when the current branch can be read,
the run blocks as `step_failed` at its checkpoint stage, command `git checkout`: the worktree is
off the run's branch (a builder that made a branch of its own), and the output names both
branches, the worktree and `git checkout -B <branch>`, to run there before Resume. Only when the
current branch cannot be read does the run end `failed` with "the run's worktree is gone". With a
rebase, the run goes on at `build` (the builder's session continues with the
rebase in place) and at `tests` (step 1); at `plan`, `verify`, `push` or `pr` it blocks as
`step_failed` at that stage, command `git rebase`, with output telling the owner to abort it with
`git rebase --abort` and Resume. An owner who finished the rebase instead moves HEAD, and a run
resumed at `verify` or `push` ends at `push` with "Verify changed the branch".

_The verifier's note._ When Build's attempt 1 begins, the runner writes the merge-base of HEAD and
`origin/<base>` to `build-base.txt` if it is missing. Each time a Verify handoff is built, the
reference is `verify-base.txt` if present and `build-base.txt` otherwise; when `tested-base.txt`
differs from it, the handoff carries a `<note>`: the base moved since Build began (or since the
last Verify), the old and new commits and the commits between them, the paths changed (sorted, the
first 100, then `and <k> more`), and a request to check that the change still meets the spec with
those changes in place. The runner then writes the tested base to `verify-base.txt`. A missing
`tested-base.txt`, or no reference, gives no note; resuming a Verify session adds none.

_The check before the push._ When `tested-base.txt` exists, the `push` stage runs `git fetch
origin <base>` again before the branch is pushed. When `origin/<base>` differs from the tested
base, the runner writes the commits `<tested>..origin/<base>` to `untested-commits.json` (a list of
`{ sha, subject }`) and sends a runner `tool_call` event `base_check` (status `error`, target `<n>
commits reached <base> after the tests`, payload `tested`, `now` and `commits`); when it is equal,
the file is removed and nothing is sent. The branch is pushed either way with the same `-u origin
<branch>` and no force: a base that moves after the tests is recorded, not tested again. A failed
fetch blocks the run as `step_failed`. A run without `tested-base.txt` fetches and compares
nothing.

_The pull request body._ After its first line the body has ``Tested on `<base>` at `<sha>`.``
(from `tested-base.txt`); when `untested-commits.json` lists commits, a section `## Not tested with
this change` follows, before the Verify report, with one `<sha> <subject>` line per commit (the
first 20, then `and <k> more`). A run without `tested-base.txt` writes the body as before.

_Feedback on Bash._ After each `Bash` call in Build, the PostToolUse hook runs the same
computation and, with any violation, writes `{"decision":"block","reason":…}` with the report's
text, so the builder learns at once, with the commands that undo it (`git checkout <hash> -- <path>`
with the merge-base's full hash, `git rm`, deleting a generated file). In every other case
(another phase or tool, no violation, no `allowed-files.json` yet, or a failing git command or
run-directory file) it writes nothing; it records its event and exits 0 whatever happens. It lists
the paths of the worktree in `BOARD_WORKTREE`, resolved to its real path, whatever directory the
call ended in (`changedPaths` runs every listing at the git top level, so untracked paths cover the
whole worktree). The one board failure it does report: when the phase, tool and run-directory
files call for the check but the variable is unset, empty or does not resolve, it blocks with a
reason saying the files check could not run, naming `BOARD_WORKTREE`. A `Bash` call that fails
(exits non-zero) fires `PostToolUseFailure`, not `PostToolUse`, and gets no files check.

_A git failure._ A `GitError` in the gate blocks the run at the `tests` stage with `step_failed`;
the test command does not run, and Resume runs the gate again.

**Migration approval.** A migration is a file under a `migrations/` directory whose name does not
start with `index.`, the directory and the name matched in any case on Windows and macOS, by the
guard and the files gate alike; the registry (`index.*`) is an ordinary file, held to the plan
alone. An approved migration is recognised in any case the OS ignores but written only at its
approved spelling: a Write naming it in another, which the disk does not turn into the approved
one (its folder does not exist yet in that case), is refused, naming the approved path. In
Build the guard refuses to create one, or to change one already in the worktree, even when the
plan or an `out_of_plan` answer lists it, and tells the builder to ask with `request_approval`
kind `migration`: the path in `files`, a summary in `question` (what it changes, and whether its
down step undoes it), and the whole file in `context_md` (up to 20,000 characters; `plan` approvals hold 20,000 too, `question`, `out_of_plan` and
`questions` 8,000). The request offers `allow` and `refuse` and pauses the run as an `out_of_plan` one does.
The Approvals tab shows the summary, the path, and the file as plain text in a monospace block
(never rendered as Markdown).
Allowing adds the path to the run's allowed files and approves its content for the rest of the
run: the approval covers the path and the exact text the owner reviewed.

_Content._ `context_md` is the raw file, exactly as it will be written. A `context_md` wrapped in
a Markdown code fence (its first line opens one with three backticks or tildes, and its last
non-blank line closes it) is refused with a `fenced` finding on `context_md`; no request is
opened and the run does not pause. The server stores `context_md` as sent and never reformats it,
so the builder formats the file as the project's formatter would before asking (for example with
`npx prettier --stdin-filepath <path>` where the project uses prettier) and writes the allowed
text with a single Write. For each path the approved content is the `context_md` of the most
recently answered request for it that the owner allowed, whatever its age; a later refusal leaves
it in force, and its resume message carries the earlier approved content, fenced, and tells the
builder to put it back. The claim's `approved_migrations`, and the runner's
`approved-migrations.json` beside `allowed-files.json`, hold `{ path, content }` entries, each
path once. A claim in the old form (plain strings) ends the delivery run `failed` before any
phase starts; an old-form or malformed `approved-migrations.json` makes the guard refuse every
call and the files gate fail the run.

_Enforcement._ Two texts are the same content when they are equal after reading CRLF as LF and
any run of final newlines (or none) as one. In Build the guard allows a Write to an approved
path only with such content, and refuses any other Write with the approved content, fenced, in
the reason; it refuses Edit, MultiEdit and NotebookEdit there, since an approved migration is
written whole. Outside Build the guard still refuses to create a migration. The guard allows
every `Bash` command, so the files gate and the PostToolUse Bash hook check content too: an
approved path among the changed paths whose worktree file is missing or differs, or, when it is
committed, whose copy at `HEAD` is missing or differs, is a violation with the reason "a
migration that differs from the one the owner approved". The report tells the builder to write
the approved content again with one Write, or to ask again with kind `migration`, and names where
the approved version is; it carries no content. Only the worktree and `HEAD` are checked: an
earlier commit on the branch can still carry other content in the branch's history, which is
accepted, since the file at `HEAD` is the one applied on the next server start.

_Handoff._ Every Build handoff, whatever the attempt and whatever started the session (including
a restarted phase), carries one `<approved_migration path="…">` element per approved migration,
in path order. Its text is not HTML-escaped: it holds the content in a fence one backtick longer
than the longest run of backticks in it (at least three), never cut, so a closing tag inside the
content is harmless. Plan and Verify handoffs do not carry it. When the runner, not Verify, started the round (the failing report is `test_command`, `files_gate`, `base_conflict` or `no_commit`), the handoff's `<verify_report>` text ends with a reminder paragraph, after the undone-paths paragraph when there is one: no Verify has checked the latest Build's proof that each test was seen failing, so the builder saves that proof with `save_build_report` for every such test that no entry in the build reports proves, running each test against the base's code. A round started by a failed Verify, and attempt 1, carry no reminder. _Resume for tests with no entry._ When a Build process ends ok in a round a failed Verify started (attempts 2 to 4: a failed Verify starts attempt 4 when the runner started attempt 3; the failing report is a verify report, not a runner cause) and the Build saved no stop, the runner reads the failing report's `proofs` and the entries this run's Build of that attempt has saved. A test the report marks `none` that has no entry of any kind (a failing run, or any reason) is unsaved. When any is unsaved, the runner resumes the Build's session once, before it ends the phase, with a message that names each unsaved test on a line of its own and tells the builder to run it against the base's code and save its entry with `save_build_report`, to save a test that failed in a run it already made as that failing run, to use `guards_base` only when the code the test exercises exists on the base, and to save a test that cannot be run with reason `cannot_run` and why. The resume happens at most once per attempt: a mark in the run directory (`resumed-proofs-<attempt>.txt`), written before the resume starts, survives a runner restart, so the message is never sent again. When the resumed process ends, even not ok, the run goes on to the tests stage and Verify; it is never ended, blocked or failed for this, and a pause, cancel or stop leaves as usual. When tests are still unsaved once the mark exists, the runner records one runner event, tool `unsaved_proofs`, naming them. The resume asks only for tests with no entry; it does not judge entries, so a saved `guards_base` row Verify rejects still fails the criterion. Attempt 1, rounds the runner started, and a failing report with no `proofs` or no `none` entry are not resumed. Once any Build of the run has saved entries, the Build and Verify handoffs carry a `<build_reports>` element after `<context>`, with one `<build_report attempt="n">` per attempt with entries (`run="<n>"` before `attempt` for an earlier run on the branch, and `legacy="yes"` after it for a group of this run saved before base runs existed): each failing run is `<test name command way failing_line changed_assertions>` with a `<stub file name kept/>` child per stub (`name` left out when it has none), each reason `<test name reason why changed_assertions/>`, and each base run `<base_run criterion command base_commit runs passed failed>` with one `<line>` child per quoted line (a group with only base runs is shown too), every attribute value escaped. No other phase's handoff carries it. The Build handoff's return format is: call `save_build_report` for every test, and every run on the base a criterion asks for, that no entry proves, then reply with one paragraph; a blocked Build is left to AIDP-181. Every Build handoff also carries `<base branch="…" commit="<sha>"/>`, the project's base branch, whose merge-base Verify's diff is taken against, and the full merge-base of HEAD and `origin/<base>` in the run's worktree when the handoff is built (escaped like every attribute); Plan and Verify handoffs do not. The runner and the server each
hold a fencing function, tested against the shared table `tests/fixtures/migration-fence.json`.

The files gate holds a migration the owner has not approved to the same rule for
a change written through `Bash`: it is a violation even when the plan lists it, with the reason
"a migration the owner has not approved", and the report tells the builder to ask with kind
`migration`.

_Order._ A migration's name is its file name without its last extension; its siblings are the
other migrations directly in its directory, in the run's worktree and on `origin/<base>` as last
fetched (`index.*` files excluded). Migrations apply in name order, compared by UTF-16 code unit
as the migrator's own sort does, so a new migration (a path not in the worktree) whose name is
equal to or sorts before a sibling's would stop the server at start. The guard denies creating
such a migration even when the plan lists it, naming the sibling with the greatest name, which a
new name must sort after, and does not tell the builder to ask. `request_approval` kind
`migration` refuses the same path with an `out_of_order` finding on `files[0]` carrying that name
as `after`; no request is opened and the run does not pause. The server reads the siblings
(worktree directory, then `git ls-tree` of `origin/<base>` in the project's `repo_path`) before
the transaction opens. The guard learns the base from `base-branch.txt` in the run directory,
which the runner writes on every start and resume. A `hosted` server reads no worktree and, before a
`migration` request's check, fetches the base branch first, into `refs/aidp/migration-base/<base>`
in its clone (`--refmap=`, so `origin/<base>` is not written; 20 s): it checks that ref, the one of
its last successful fetch when this one fails, or `origin/<base>` when there has been none, and a
path whose name is in that list is a change, not a new migration. In `local` mode nothing is
fetched: when `origin/<base>`
cannot be read, only the worktree's directory is compared, and when that directory does not
exist, only `origin/<base>`. A migration path the owner already allowed is not checked again,
and changing an existing migration has no order check. The order is not checked again before
push, so a base that gains a later migration in the meantime can still leave a branch out of
order.

**Migrations on start.** `server/src/server.ts` applies every pending migration before it
listens. A failed one is logged by name with the database's error, the server exits non-zero
without listening, and the migration is not recorded as applied. `npm run migrate` (and
`./run migrate`) applies them without starting the server and fails the same way.

**Blocks.** The sweeper, every `SWEEP_MS`, blocks a running run with no heartbeat for 90 seconds
(`runner_lost`, its phase marked interrupted) and a question open for 48 hours
(`approval_expired`); a tick after a gap of more than two intervals — the machine slept —
decides nothing. The runner blocks a run whose `git` or `gh` step failed (`step_failed`, with the
command and the end of its output) and one it was stopped in (`runner_stopped`). A Claude Code
process that fails to start blocks the run the same way (`step_failed`), with the binary as the
command and Node's message, its code and a hint as the output (`CLAUDE_BIN`, the runner's `PATH`
or the run's worktree, whichever the failure points at). Resume runs the process again: a phase
that never started gets a new session in the same phase row, and a resumed one continues its own.
An `'error'` after the process started is logged to the phase's stderr log, and the `'close'` that
follows a start failure is ignored. Resume continues from the checkpoint with "You were
interrupted. Continue from where you stopped."; a stage with no session reruns its step. A session
Claude Code deleted fails the run, while a session killed before its first message is started
again on a new session in the same phase row; a process the runner itself stopped is neither. A worktree that is gone is made again (see "A lost
worktree"). A fetch of the base (`git fetch origin <base>`) that finds no such branch on origin, as in a new project with nothing pushed, blocks as `step_failed` with the same command and, as its output, the board's sentence: `origin of <repo> has no branch <base>: a run starts from origin/<base>, so push a first commit to <base> on origin, then try again.` Resume prepares the run once a commit is on the base branch; any other failed fetch keeps git's own output. A Start task's spec run does not meet this on an empty origin, since it pushes the first commit itself.

**A refused block.** When something outside the run refuses a `claude` process, the run blocks and
keeps its worktree, its session and its paid phases instead of failing. The runner classifies how
each process ended (`runner/src/refusal.ts`); a process it stopped itself (cancel, pause, shutdown)
and an ok result are never a refusal, nor are `error_max_turns`, `error_max_budget_usd` or a gone
session. The kinds, in the order they are tried: `usage_limit` (the result's `api_error_status` is
429; the window, `five_hour` or `seven_day`, and the reset time come from the last
`rate_limit_event` whose status was `rejected`, else both are null), `sign_in` ("Failed to
authenticate", status 401 or an `authentication_failed` error), `billing` (a `billing_error`),
`api_error` (`terminal_reason` `api_error`, or a synthetic API-error message, when the status is 5xx
or absent) and `no_result` (no result line at all). Any other 4xx (an invalid or oversized request)
is no refusal: waiting would not change the answer, so the phase fails. A synthetic message counts
only from the main session, never a subagent's, and only while no ordinary assistant message has
followed it, since one that has was recovered from. In Plan, Build, Verify and Spec, `usage_limit`,
`sign_in` and `billing` send a checkpoint naming the phase and its session and then a blocking
`error` with cause `refused`, the stage, `refusal`, `message`, `api_status`, `window` and
`resets_at`; the server stores that as `runs.block` (the message cut to its last 8,000 characters)
and Resume continues the same session through the usual path. `api_error` and `no_result` are first
retried in place, after the waits `RETRY_WAITS_MS` lists (comma-separated milliseconds; by default
1, 5 and 15 minutes), the list's length being the number of retries (each retry is a runner
`tool_call` named `refusal_retry`, and a cancel or a daemon stop during a wait ends or blocks the
run as between steps), and block when the last retry is refused too. A retry continues the session
as Resume does:
a session found gone fails the run when its phase held messages, and starts the phase again
otherwise. A title or rephrase run is never blocked: it fails at once, its reason naming the kind,
the message and any reset time.

The board setting `resume_at_reset` (the board's Settings page or `./run settings:set resume-at-reset`,
off by default, read from the database at each sweeper tick and each block, so a change needs no
restart; the variable `RESUME_AT_RESET` is ignored) makes the board resume a run blocked by a usage limit by itself: the stored
block then also holds `resumes_at`, 60 seconds after `resets_at`, and the sweeper resumes the run on
the first tick at or after it, through the same code as the owner's Resume, provided the run is
still blocked with that same `resumes_at` and its card can resume; a card the owner has moved on
leaves the run blocked, silently. With the setting off the sweeper resumes nothing, even a block
that stored `resumes_at` while it was on. `resumes_at` is stored only when `resets_at` is later
than the server's clock, so a run refused again with a reset already past waits for the owner
rather than being resumed on every tick. The setting covers only a phase's own refusals: a refusal
found in the test command's output has no reset time and is never resumed by the board.

**A refusal in the test command's output.** When the test command fails and a line of its output,
ignoring leading whitespace, begins with "You've hit your session limit", "You've hit your weekly
limit" (both `usage_limit`) or "Failed to authenticate: OAuth session expired" (`sign_in`; Claude
Code's own wording, so an application's "Failed to authenticate …" log line is a test failure,
not a refusal), the run blocks at `tests` as
`refused`, with that line as the message and a null status, window and reset time. No test-command
report is written, the attempt does not change and no Build starts; this holds in the tests stage
and when Verify's handoff runs the command. A line that only contains one of the texts is a
failure as before.

**A resumed Build is told when the base moved.** A Build that continues its session from a
checkpoint fetches the base. The runner records the commit of `origin/<base>` each Build process
starts on (`build-origin.txt` in the run directory); when it differs on resume, the resume message
begins with a note giving the old and new commits, the number of commits and the changed paths (at
most 100, then "and N more"), and saying the branch was not moved and that the tests stage rebases
it. The note says the base moved since the last process began, not why the run stopped: it is
sent on any resume, a pause's as well as a block's. The branch is never moved there, and an
in-place retry adds no note.

**The start check.** Before it claims anything, the daemon checks that `CLAUDE_BIN` and `GH_BIN`
each name an executable, and from then on starts each by the absolute path the check found. The
GitHub CLI is optional (`ghForRunner`): with `GH_BIN` unset or empty the daemon looks `gh` up on
its `PATH` (`findExecutable`), and when there is none it starts without one and prints "board-cli:
gh not found on the runner's PATH: pull requests need a github.com git credential or
BOARD_GITHUB_TOKEN". A
`gh` found that cannot be started is still refused: a `.cmd` shim, or on macOS and Ubuntu a file
it may not execute when no later `PATH` entry holds one it may (it passes over the first, as a
shell does). So is a `GH_BIN` the owner set that names nothing. On
macOS and Ubuntu it accepts an absolute path to an existing regular file, symlinks followed, that
the daemon's user may execute, or a bare name (no `/`) that an absolute entry of the runner's
`PATH` holds as one; empty and relative `PATH` entries are skipped and a relative path with a
slash is refused. On Windows (`resolveExecutable`) it accepts an absolute path, with `\` or `/`
and a drive or UNC share, to an existing `.exe` or `.com`, or a bare name looked up in each
absolute `;` entry of `PATH` (whatever the variable's case), trying the name as given when it
already ends in a `PATHEXT` extension and then each `PATHEXT` extension in order (default
`.COM;.EXE;.BAT;.CMD`), the disk's own case rules applying. The first file found is the answer:
a `.cmd` or `.bat`, given or found first, is refused, naming the file and saying Node cannot
start it without a shell and to point the variable at an `.exe` (Claude Code's native installer
gives `claude.exe`); a drive-relative or rooted path without a drive is refused as relative.
Then, on every OS, the daemon runs `CLAUDE_BIN --version` once (`checkClaudeVersion`) and
refuses a version below 2.1.295, the first whose command hooks take `onFailure`, an answer that
is not a version, a failed start, a non-zero exit, or no answer within 10 s, naming what it found,
the minimum and `claude update`. On Windows it also finds the project's shell (below) and refuses
when there is none. A refusal, like every configuration
error, is one `board-cli: ` line on stderr with no stack trace and exit status 1, before the
`claiming from` line: no handed-on claim is taken over and no request reaches the board. The
wrapper returns 1 on a first start and retries every `BOARD_CLI_RETRY_SECONDS` (10 s) after a
restart. A binary removed after start is not caught here: it is found at spawn and blocks the run
as `step_failed`, as above.

**The tested series.** `TESTED_CLAUDE_SERIES` (`runner/src/claude-version.ts`) is `2.1`: a version
whose major and minor numbers are greater (2.2.0, 2.10.0, 3.0.0) is untested. The daemon starts on
it and prints one `board-cli: ` line on stdout, before `claiming from`, naming the version, the
series and saying that runs on it are refused unless allowed in Settings. A version below the
minimum, an unparseable one or a failed `--version` still stop the start. Whether runs go on an
untested version is `allow_untested`, read with the other settings before each piece of work: on a
local board the board-wide `claude_allow_untested` (the board's Settings page), on a hosted board
the registered runner's own switch (the Runners page). The variable `CLAUDE_ALLOW_UNTESTED` is
ignored. The series is raised only after the board has run on the new one. A binary changed after the
start is caught per process: `runProcess` reads `claude_code_version` from each process's `init`
line (`StreamNormalizer.version`), and a process of an untested version, when that run's `allow_untested` is
false, is ended with its tree at once, none of its later lines are handled, and a `StartFailure` with
command `claude version check` is thrown; its text names the version, the series and where to allow it (Settings, or the runner's switch on the Runners page) and Resume, never a variable or a restart. It takes the paths a `StartFailure` has: a spec or
delivery run blocks as `step_failed` (Resume continues it once the CLI is fixed), a title or
rephrase run fails with the output in its reason, and a help or ideas run fails through the
daemon's handlers. A missing or non-text version does not stop a process.

Why: Claude Code's documentation says `--bare` will become the default for `-p` in a future
release. Bare mode skips the settings hooks (which hold the guard), the sign-in and `CLAUDE.md`
discovery, and the runner depends on all three. The runner passes no `--bare` and no opt-out; it
refuses a CLI it has not been tried on instead.

**The project's shell.** A project's setup and test commands run as `<shell> -c <command>`:
`sh` on macOS and Ubuntu, and on Windows Git for Windows' bash (`projectShell` in
`@board/platform`, `platform/src/index.ts`, which the server's command check uses too). That is the file `CLAUDE_CODE_GIT_BASH_PATH` names when it is set, the
variable Claude Code reads for its own Bash tool; a set variable naming no file is refused, never
replaced by the bash found. Otherwise it is `<Git>\bin\bash.exe` of the Git for Windows the `git`
on the runner's `PATH` belongs to, whether that `git` is `<Git>\cmd\git.exe` (cmd, PowerShell),
`<Git>\mingw64\bin\git.exe` (Git Bash) or `<Git>\bin\git.exe`. That bash puts its usual tools
(`ls`, `grep`, `sed`, `rm`) on the command's `PATH`. The daemon finds it once at start; a command
run with no shell given finds it itself, and when it cannot, the command does not run and its
output says why. There is no `sh` fallback on Windows.

**Cancel** of a paused or blocked run withdraws its question and queues a cleanup, which the
runner claims and answers by removing the worktree and the linked checkouts, found by its own
path convention. A cleanup sends no `run_end`: the board has already ended the run. It has no
token, so its removals are logged and sent as no event.

**The run's end and its worktree.** The runner sends `run_end` first, and removes the worktree
and the linked checkouts only once the send resolved, whether the board answered or the event
was spooled to `events.ndjson`. When the board refuses `run_end` (a 401, say), the worktree and
checkouts are kept, a `keep` line is logged, and the error reaches the daemon, so the board
blocks the run as `runner_lost` and Resume continues from its checkpoint. A runner that stops
after the board accepted `run_end` but before the removal leaves the worktree on disk; such a
run has no `remove` line in the log. A `run_end` spooled while the board was down is dropped from
`events.ndjson` when a resume claim begins, before the run's sink can send: the claim supersedes
an end the board never saw, and replaying it under the new claim's token would fail the resumed
run. The other spooled events still replay in order.

**The removal log.** Every removal attempt, refusal and kept worktree appends one JSON line, in
one write, to `<BOARD_HOME>/worktree-removals.log`: `time` (ISO 8601, UTC), `pid`, `action`
(`remove` for a worktree, `delete` for the `-linked` directory or a re-creation's leftover,
`recreate`, `keep`), `run_id`, `caller` (`run_end`, `delivery_prepare`, `draft_prepare`,
`linked_prepare`, `cleanup`, `recreate`, or `delivery_resume` and `draft_resume` for
re-creations), `path` as the caller gave it, `resolved` (the canonical path, when there is one),
`result` (`removed`, `deleted`, `absent`, `failed`, `refused`, `recreated`, `kept`) and `output`
(git's error, a refusal's reason or the error message; only for `failed`, `refused` and `kept`,
the last 4,096 characters). A failed log write, a failed removal and a refusal are never thrown.
The file is not rotated. A removal that is logged `removed`, `deleted`, `failed` or `refused`
also sends a runner `tool_call` named `remove_worktree` (target the path, status `ok` or
`error`, payload `action`, `caller`, `result`, `run_id`, and `resolved` and `output` when
present), after `run_end` for the run's end; `absent` sends none.

**The path guard.** Before anything is removed or deleted, the path goes through one guard. The
canonical path of a path (see "Paths by the OS's rules") is the OS's real path of its deepest
existing ancestor followed by the remaining segments, so a worktree already gone keeps the
canonical path of where it was; a relative path, a `.` or `..` segment, or any error other than
"does not exist" (a symlink loop, a denied directory) gives none and is refused. `<BOARD_HOME>` is
resolved the same way, so a home given by a short name meets its worktrees found by the long one.
The canonical path must be `<home>/worktrees/<run id>`, `<home>/worktrees/<run id>-linked` or a
direct child of the latter, compared by the OS's rules, and a run id holding `/` or `\` is
refused; the canonical path is then the path git is given. A path that fails is not given to
git and nothing is deleted. A path that does not exist is logged `absent` and git is not called.
Every `git worktree add` runs `git worktree prune` on the repository first, so a worktree whose
directory is gone does not block a new one at the same path.

**A lost worktree.** A delivery run resumed past `prepare` whose worktree directory does not
exist adds it again on its branch `board/<KEY>-r<n>`, runs the setup command and replaces the
excluded paths with what setup left (a Plan-stage resume skips setup there, since its refresh
runs it; a Start task's run skips it everywhere, see "Start the project"), and continues from its
checkpoint. If the branch is gone too the run ends `failed`
with "the run's worktree and its branch <branch> are gone". A spec run resumed past `prepare`
gets a detached worktree of `origin/<base>` again, then the Spec-stage refresh runs as usual; the
worktree is at the base's current tip while `spec-base.txt` keeps the base the spec-writer last
read, so the base-moved note reports the difference. A worktree that exists on another branch
still fails the run, unless a rebase of the run's branch is in progress there (see "The
half-finished rebase on resume"). A delivery run's remade worktree writes `setup-base.txt` after
its setup. Each re-creation logs a `recreate` line and sends a `recreate_worktree`
tool call (target the path, status `ok` or `error`, payload `caller`, `result`, the branch, the
new HEAD, and `output` on failure). A failed add or setup blocks the run as `step_failed`, after
what was left at the path is cleared through the guard (caller `recreate`); the next Resume
re-creates it again. Uncommitted work in a lost worktree is not recovered.

## The idle-sleep hold

While the daemon carries a spec or delivery run, claimed or taken over from a handoff file, it
holds an idle-sleep assertion on macOS by running `caffeinate -i -w <the runner's pid>`. That
covers the agent sessions, setup and tests, so a timeout inside the tests does not count an idle
sleep. The hold ends when carrying ends, however it ends: done, paused, blocked, failed, cancelled,
stopped or an error thrown. Title runs, rephrase runs, helps, cleanups and an idle daemon hold
nothing. The `caffeinate` child stays in the runner's process group, is unref'd, and watches the
runner's pid, so it ends with the runner even after a SIGKILL or a crash.

Off macOS nothing is spawned and the run goes on. On macOS, when the assertion cannot be taken (no
`caffeinate`, a spawn that throws, an `error` event from the child), the runner writes one line to
its log and changes nothing else: the run's outcome is as it would have been, and the card shows
nothing.

Limits: the assertion stops idle sleep only, so a closed lid still sleeps. The runner's own setup
and test timeout counts no slept time, on any platform (see "Awake time").

## Why a run failed

A spec or delivery run keeps each failure in table `run_failures` (migration 026), many rows per
run: `id`, `run_id` (removed with its run), `event_id` (unique, so a replayed event writes no
second row), `created_at`, `final`, `stage`, `phase`, `attempt`, `phase_id`, `cause`, `reason`
(not empty) and `detail` (JSON). A failed or cancelled run has exactly one final row, and
`runs.failure_reason`, which stays, equals its `reason`. A round that fails and goes on, and a
block the runner or the sweeper leaves, is a non-final row. Title, rephrase, ideas and help runs
write no row. `cause` is one of `FAILURE_CAUSES` in `server/src/shared/vocabulary.ts`, which a
database check and the server's validation both enforce; the runner keeps the same list, and a
runner test compares the two: `phase_failed`, `verify_failed`, `attempt_limit`, `no_commit`,
`no_change`, `test_command`, `files_gate`, `base_conflict`, `build_stopped`, `git_step`,
`start_failed`, `board_refused`, `worktree_gone`, `pr_closed`, `cancelled`, `runner_lost` and
`other`.

Who writes rows. The runner reports a failure that ends the run in a `failure` object of its
`run_end` (`cause`, `stage`, `phase`, `attempt`, `phase_id`, `reason`, `detail`) and one that does
not as a `tool_call` event with `tool: 'run_failure'` whose payload is that object; the server
stores each in the transaction of its event. `phase_id` comes from the runner's own record of the
phase, and the server refuses one that is not a phase of the run, and an unknown cause, with
`validation_error`. A `run_end` of outcome `failed` with no `failure` object (an older runner)
writes a final row with cause `other`, or `cancelled` when the outcome is `cancelled`, and the
payload's reason. The server writes the rows of its own ends: Cancel of a queued, paused,
blocked or queued-with-pending run (`cancelled`), the pull request poller and the review's
close-and-rerun (`pr_closed`), a `drafted` end with no saved spec (`phase_failed`) and a
`suggested` end on a run that is not a title run (`other`). Cancel of a running run is ended by
the runner's `run_end`, so it has one row. When the sweeper blocks a lost spec or delivery run it
writes a non-final `runner_lost` row. A reason is a sentence: a `board_refused` one names the
request and the answer, and its `detail` holds the method, path, status and the board's body.

Reading. The runs view carries `failures`, the run's rows in the order they were made (`[]` for
a run that ended before the table). The card view carries `failure`
(`{ cause, reason, stage, phase, attempt }` of the final row of the latest spec or delivery run,
else the run's `failure_reason` with cause `other`) for a task in Failed, `null` otherwise, and
the board's tile data carries `failure_cause`. A Failed card shows "The last run did not finish:
<reason>." under the state line and announces "<key> failed: <reason>" once when it turns Failed
while open, not on first load. The tile shows one danger badge with a short label of the cause
and no sentence. The Timeline shows each row under its phase's band as "<cause label>: <reason>"
with its detail in a `Detail` disclosure, the final one marked as the run's end, rows with no
phase in the Runner section, and no step for a `run_failure` event; its `Failed:` line shows the
final row's reason, or the run's `failure_reason` when it has no rows.

A failed help ends with `the helper ended with an error: <the session's text>`, the text of the
last process, else the first, cut by the runner so that the whole reason is 500 characters; with
no text it is `the helper ended with an error`.

## What the runner reports

A Build's `phase_start` (a start, a resume or a restart, both events of a restart) carries
`base_commits` in its payload: the full merge-base of HEAD and `origin/<base>`, then the full
commit of `origin/<base>` when it differs, computed in the run's worktree just before the phase
call. A failure to compute them is a `GitError` and blocks the run as `step_failed`, which Resume
retries; a Build `phase_start` is never sent without them. The server refuses a `phase_start`
whose `base_commits` is not 1 or 2 full lowercase 40-hex hashes, and `save_build_report` reads
them back to check a base run's commit. No other phase's `phase_start` carries them.

A spec phase's `phase_start` (a start, a resume, both events of a restart and a rollover) carries
`worktree_path`, the run's worktree. The server refuses one that is not a non-empty string, and,
for a fresh or a resumed `phase_start` of a run that is `running`, records it in
`runs.worktree_path` while the run runs, so `save_spec` can read the checkout; a `run_end` still
sets the column. No other phase's `phase_start` carries it.

Events, through `POST /api/runner/events`, idempotent on their ids. `phase_start`, `phase_end`,
`run_end`, `checkpoint`, a blocking `error` and the plan gate's `approval_requested` also move
the board. Usage per message comes from the stream's `message_delta`; a message cut off before
it is recorded from its `message_start`, marked `cut`. A subagent's usage comes from its `Agent`
result; each usage carries `cache_write_5m`, the part of `cache_write` written at the five-minute rate (the rest is one-hour): read from the usage's `cache_creation.ephemeral_5m_input_tokens`, else the sum of its `iterations[]`, else its `message_start`'s, never above `cache_write`. The remainder of each process's `modelUsage`, beyond the session's previous totals, is one
`claude-code` event, which has no breakdown (`cache_write_5m` 0). The server accepts `cache_write_5m` as optional (absent counts as 0), refuses an event with more than its `cache_write` as a 400 `validation_error` before storing any event of the batch, and stores it in `events.cache_write_5m`. While the board is unreachable, events wait in the run directory's
`events.ndjson` and replay in order. The runner's own events travel with the token the runner
issues at the start of its carry (12 hours), never a phase's token; a phase's process gets its
own, retired when it ends. A Build's `Bash` `tool_call` events carry `output_tail` in their payload: the call's stdout, then a newline and stderr when it has any, cut to its last 65,536 characters (no other tool or phase gets it). The Timeline prints a step's whole payload in the step's collapsed details, so a Build `Bash` step there shows its `output_tail` too. The runner also registers `PostToolUseFailure` for every tool (`board-cli event PostToolUseFailure`) and records each failed call as a `tool_call` with status `error`; it writes no pause or help marker and runs no files check. A failing Build `Bash` call's `output_tail` is the hook input's `error` text (for Claude Code 2.1.287: `Exit code <n>`, then the stdout and stderr lines), cut to its last 65,536 characters as a successful call's is; no other tool or phase gets it. Claude Code itself cuts a very long `error` before the hook sees it: a call printing about 80,000 characters arrived as 10,040 characters that kept the start of the output and lost the middle and end, so the failing line of such a call is not kept and `save_build_report` refuses it as `NOT_KEPT`. A failing call's end reaches the board through the long-proof form the builder is told to use: the output goes to a temporary file, only its last 8,000 characters are printed, and the command's own exit status is returned, so the call is still recorded with status `error`. A call denied by the guard fires neither hook. A refused MCP tool call (`isError: true`) fires `PostToolUseFailure`, with the tool's reply text as `error`, so a refused `save_build_report` is recorded as a failed call. The runner's `tool_call` payload otherwise holds the tool use id and the input, cut at 4,096 characters. Every request the runner makes times out — a claim's wait
plus 10 seconds, 30 seconds otherwise — and is retried.

## Costs

Never stored: every figure is events × the price row in effect on the event's day
(`./run price:set`). A price row has two cache-write rates: `cache_write`, the one-hour rate, and `cache_write_5m`, the five-minute rate (migration `027` backfilled it as 1.25 times `input`); an event's `cache_write_5m` tokens cost the second and its other cache-write tokens the first, in the Cost tab, the per-task totals and the per-user totals alike. The remainder `claude-code` event has no breakdown and is priced at the one-hour rate. Claude Code reports a resumed session's usage cumulatively, so a phase's
reported cost is the sum of each process's share beyond the session's previous total. The Cost
tab flags a phase more than 2% apart from it, which means a stale price row (or, in a Verify or help phase, a remainder event that wrote five-minute entries Claude Code priced as such: to judge whether `FORCE_PROMPT_CACHING_5M` is obeyed, read the message events' `cache_write_5m`, which equals `cache_write` when it is, and check the remainder event's `cache_write` before blaming the variable) — except a phase
marked **interrupted**, one a process of which was stopped or lost, whose own figure in Claude
Code misses part of it and which is not compared.

## Users and sign-in

**Two modes.** `AUTH_MODE` is `local` (unset means this) or `hosted`; any other value stops the
start with `Invalid configuration: AUTH_MODE must be local or hosted`. The bind address
stays on loopback unless `HOST` names another address, which is accepted only on a `hosted` board
with an https `PUBLIC_URL`; `PUBLIC_URL` also adds its host to `ALLOWED_HOSTS`. In `local` mode there is one owner and no sign-in: every
request acts as the built-in user, no membership check hides a project (a project with no
membership row is still listed), and `POST /api/auth/sign-in` answers `404 not_found`.
`GET /api/auth/me` answers `{ user, mode }` in both.

**Tables** (migration `021_users.ts`). `users` (`email` unique ignoring case, null for the
built-in user; `password_hash`, null for it; `is_builtin`, at most one row; `must_change_password`),
`sessions` (`user_id`, `token_hash` the SHA-256 of the cookie's token, `expires_at`),
`project_members` (`project_id`, `user_id`, `role` `owner` or `member`; one row per pair),
`tasks.created_by` and `runs.started_by` (nullable references to users). The migration makes the
built-in user the owner of every existing project and the author of every existing task and run.
A project created through the API gets an `owner` row for the acting user in the transaction that
inserts it. Every path that inserts a task (task creation, an outside finding filed from a help, a
proposal settled) sets `created_by`, and every path that inserts a run (a draft run, a delivery
run, a rerun, a help's run) sets `started_by`, to the requester; a run the board starts with no
user's request stores null.

**Providers, hosting and limits (AIDP-304).** `HOST` (default `127.0.0.1`; another host needs
`AUTH_MODE=hosted` and an https `PUBLIC_URL`), `PUBLIC_URL` (adds its host name to `ALLOWED_HOSTS`;
when https, every cookie is `Secure` and every response carries `Strict-Transport-Security`,
`X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`) and `TRUST_PROXY` (Fastify
`trustProxy: 1`: `request.ip` is the rightmost `X-Forwarded-For` entry, one proxy's view) are read
by `loadConfig`. Providers come from the environment, all of a provider's variables or none:
OpenID Connect (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_NAME`) and GitHub
(`GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_URL`); a provider needs
`hosted` and a `PUBLIC_URL`. `GET /api/auth/providers` answers `{ password, oidc, github }`;
`password` is true only while no provider is configured, and with a provider `sign-in`,
`password` and `invitation/accept` answer `404`. `POST /api/auth/{oidc,github}/start` takes
`{ invitation? }`, answers `{ url }` (state, PKCE S256, and a nonce for OpenID Connect) and sets
`board_login` (`HttpOnly`, `SameSite=Lax`, `Path=/api/auth`, 10 minutes). The callbacks check the
state, exchange the code, and read a verified email (the ID token is checked by `openid-client`;
for GitHub the primary verified email and the user's id). They resolve the person in order: an
identity row (`user_identities`, migration `030`, unique on `provider` and `subject`, provider
`github` or `oidc:<issuer>`); a valid invitation for that same email, which in one transaction
makes the user with no password and adds them as `member`; a non-built-in user with that email,
whose identity is then linked. Otherwise nobody is made. Linking clears `must_change_password`.
Success is `302` to `/?signed_in=1`; every failure is the same `302` to `/?sign_in=failed`. The web
app reads that marker once, removes it with `history.replaceState`, and counts the page shown as
arrived, so focus moves to its `h1`. Failed password sign-ins (`400` or `401`) are limited per
address, 10 in 15 minutes, to `429 rate_limited` with `Retry-After`, apart from the invitation
accept limit; the two callbacks share one further limit, each failure redirect counting one. In
`hosted` mode `repo_path` is refused (`400`, `not_allowed_hosted`), every claim path stays null even when a row exists for the server's machine, and the Projects page offers no
repository-path choice. A restricted session (`must_change_password`) answers `401` on every
route while a provider is configured, so the gate shows the provider buttons.

**Deployment.** The `Dockerfile` builds the server and the web app into one Node 26 image that
runs as a non-root user with `git`. `deploy/docker-compose.yml` runs `db` (PostgreSQL 16, a named
volume, no published port), `server` (`hosted`, `HOST=0.0.0.0`, `TRUST_PROXY=true`, `BOARD_HOME`
on a named volume) and `proxy` (Caddy, the only service that publishes 80 and 443). The
`deploy/Caddyfile` forwards `/api/runner/*` and `/mcp*` with every other path, keeps `Host`, and
sets no trusted proxy list, so Caddy replaces any `X-Forwarded-For` a client sent. The stack runs
no runner of its own: each user registers theirs (see "A hosted board's runners"), and `RUNNER_KEY`
is not asked for.

After a push to `main` whose Ubuntu check passes, the `publish` job of `check.yml` builds the
`Dockerfile`, starts the image on an empty PostgreSQL, waits for `/api/health`, runs `docker stop`
and requires exit code 0, then pushes `ghcr.io/<owner>/<repo>:<sha>` (labelled with the commit and
the repository) and moves `ghcr.io/<owner>/<repo>:main` only while that commit is still the head of
`main`. Publish runs queue, and GitHub keeps one pending run, so close pushes may publish no `<sha>`
for a middle commit. The server ends on SIGTERM: it closes the app, which ends open `/api/stream`
readers, and exits 0, so `docker stop` finishes inside Docker's 10 s.

**Passwords and sessions.** Passwords are salted `scrypt` hashes (`node:crypto`), compared in
constant time, at least 12 characters. In `hosted` mode `POST /api/auth/sign-in` (`email`,
`password`) sets the cookie `board_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`; `Secure` when
`PUBLIC_URL` is https) holding a random token; only its hash is stored, and a session lasts 14 days from the
injected clock. An unknown email, a wrong password and the built-in user's email all answer the
same `401 unauthorized`. `POST /api/auth/sign-out` deletes the session; `POST /api/auth/password`
(`current`, `next`) changes the password and deletes the user's other sessions. A user whose
`must_change_password` is true has a restricted session: only `me`, `password` and `sign-out`
work, every other `/api/` route answers the same 401, until the password is changed. In `hosted`
mode every `/api/` route needs a session except `GET /api/health`, `POST /api/auth/sign-in` and
`/api/runner/`; `/mcp` keeps its run-token check, and the page itself is served without one.

**Scoping.** In `hosted` mode a user reaches a project, and everything under it, only as a member.
`GET /api/projects` and `GET /api/approvals` list only the member's projects, and every route that
takes a project key, a task, run, approval, spec, help or proposal id answers `404 not_found` to a
non-member, with the body a missing record gives. Links: `POST /api/projects/:key/links` and
`DELETE .../links/:target` need membership of both projects, and a target the user is not a member
of answers 404 like a missing one. `GET /api/projects/:key/members` lists members for any member;
`POST` (`email`) and `DELETE /api/projects/:key/members/:userId` are for the project's owner, and
another member gets `403 forbidden`; a person already a member is `409`, an unknown email `404`, and
the owner cannot be removed (`400 validation_error`). The project's GitHub token is the owner's
too (see "GitHub"). `/api/stream` sends a connection only the
messages about its user's projects, decided as each arrives; `resync` goes to everyone. The MCP
reading tools (`list_projects`, `list_tasks`, `read_task`) show only the projects the run's
`started_by` user belongs to, and a project outside them is answered as an unknown project; a run
started by the built-in user or by nobody, and every run in `local` mode, sees the whole board.
`propose_task` and a help's outside findings offer the run's own project and the linked projects the
starter belongs to, and filing such a finding or settling a proposal into a project the requester is
not a member of answers 404. `GET /api/projects/:key/costs/by-user` (members only) prices a
project's runs per starter, with one entry for runs with no user; the project's Settings page
shows it beside the Members section.

**Limits.** Only the creation and removal of links are scoped. A link made while its maker belonged
to both projects stays when that membership ends, and the runner's and the helper's lists of linked
checkouts are not scoped: every run of the linking project still gets the target's checkout, so a
member of the linking project can see the target's code in that run's output. A member sees what a
member may do today; roles per gate are not here.

**Invitations** (migration `028_invitations.ts`; `local` mode answers `404 not_found` on all four
routes and the web app shows nothing of them). A person with no account joins by invitation only:
there is no open or domain sign-up, and no email is sent. `invitations` holds `project_id`,
`email`, `token_hash` (the SHA-256 of the token), `invited_by`, `expires_at`; a project has at most
one row per email ignoring case. `POST /api/projects/:key/invitations` (`email`; the project's
owner only, `403` for a member) answers `201 { id, email, expires_at, token }`: the token is 32
random bytes, shown in this answer once, and the link is `<origin>/invite#<token>`, a fragment, so
the server's request log never holds it. An invitation lasts 7 days from the injected clock, and a
second one for the same project and email replaces the first. An email that already has an account
is `409`: add that person as a member instead. `GET` lists the unexpired invitations (`id`,
`email`, `expires_at`, never the token) and `DELETE .../invitations/:id` revokes one (`204`; both
owner only). `POST /api/auth/invitation/accept` (`token`, `password` of at least 12 characters) is
public in `hosted` mode. In one transaction it deletes the invitation first (so of two concurrent
accepts exactly one finds it), makes the user with `must_change_password` false, adds them to the
invited project as `member` and starts a session, setting `board_session` as sign-in does, and
answers `200 { user, mode }`. A short password is `400` and leaves the invitation usable. An
unknown, expired, used, replaced or revoked token, and one whose email now has an account, all
answer the same `401 unauthorized`. The route counts per client address (`request.ip`), in memory,
with the injected clock: after 10 answers of `400` or `401` within 15 minutes it answers `429
rate_limited` with `Retry-After`, before the body is validated, until the window passes; a `200`
does not count. The Settings page's Members
section gives the owner an invitation form (a Copy button and a live region announce the link) and
a list of pending invitations with Revoke buttons. `/invite` is not a route of the app: the auth
gate shows a "Join the board" page to a signed-out visitor there, reads the token from the
fragment, and after success or for a signed-in visitor replaces the path with `/`.

**Operator commands**, each a `./run` scenario running a script in `server/scripts/` on the migrated
local database, as `price:set` does: `./run user:add <email>` makes an account with a generated
one-time password, printed once, with `must_change_password` set; `./run user:reset <email>` sets a
new one and deletes the user's sessions; `./run project:hand-over <email> [key…]` makes the user the
owner of the named projects, or of every project the built-in user owns, and the previous owner
stops being a member.

**The web app.** In `hosted` mode it shows a sign-in screen while `GET /api/auth/me` answers 401 (and
when any other call does), a change-password screen for a restricted session, and a Sign out control
beside the user's email. While `me` reports `must_change_password` the app is not mounted: it calls no
other route and opens no stream. Focus moves to the page's `h1` after sign-in and sign-out. The UI
suite's opt-in `hostedServer` fixture starts a second server in `hosted` mode on a database of its own, with four
users and two projects (the third a plain member of the first; the fourth the owner of the second,
having already chosen a password, for the invitation journey), in a worker whose journey lists it (the sign-in and token
journeys); its teardown drops that database. Each worker's stack, and the hosted server, has a fake GitHub of its own
(`tests/ui/fake-github.ts`) that its server and runner are pointed at; they are spawned with no `BOARD_GITHUB_TOKEN`
and no git or `gh` configuration (`isolated` in `tests/ui/stack-support.ts`).

## A local board's runners

A local board has one shared `RUNNER_KEY` and no registration: a runner is the `runner_id` it sends.
Runners on several machines may share one database, and each run's worktree, unpushed commits and
Claude session are on the machine of the runner that holds it (`runs.runner_id`).

**A runner's id.** `RUNNER_ID` when it is set and not blank; the stored file is then neither read nor
written. Otherwise the trimmed content of `<home>/runner-id`. When that file is missing or blank the
daemon makes the id and writes it there, once the home is accepted as this board's and before its
first claim: the hostname when the home already has a `runs` or `worktrees` directory, so that the
runs it holds stay with it, else `<hostname>-<8 random hex characters>`. The hostname is cut so that
the id is at most 100 characters. A hosted board ignores the id (see below).

**Routing.** A queued resume or cleanup of a held run is claimed only by its holder. So are a queued
question help, and a queued decision help about a blocked run (its subject names the run with
`task_state` `blocked`), of a held run: they read its worktree. A run no runner holds, and every
other help, is any runner's, whoever started it. What another runner holds keeps back nothing newer.

**Sightings.** Each accepted claim and heartbeat of the run, help, ideas and mockup lanes records the
request's `runner_id` and the time in `runner_sightings` (migration `036_runner_sightings.ts`), as
the request arrives and not when a waiting claim answers. A claim waits at most 60 seconds, so a
waiting runner stays sighted. Sightings are compared with the reading server's clock: machines that
share a database must agree on the time to within a few seconds.

**The offline line.** A card whose queued held work has a holder not sighted within 90 seconds
carries `runner_wait` `{ reason: 'holder_offline', email: null, name: <the holder's id> }`, and the
open card says "Waiting for your runner ID, which is offline.", above the run limit's line when both
apply. Held work is a queued spec or delivery run, then a title or rephrase run, then a queued help
of the two kinds above; the first of these in that order decides. Unheld work and a queued cleanup
show no line, and no local card says that no runner is connected. A blocked run with nothing queued
shows none. `task.updated` is published for the tasks a runner holds queued work of when it is first
sighted, or sighted again after more than 90 seconds, and on each sweep for each task whose holder
is not sighted. A card already open may so take up to a sweep (`SWEEP_MS`, 60 seconds) to show the
line after a help is asked for. A hosted board's sweeper does not run this sweep.

**Moving a run.** There is no control for it: the owner presses Cancel, then Re-run, keeping the
plan or planning again. The new run has no holder, so any runner claims it, while the cancelled run's
cleanup is still the old holder's alone. The limits:

- Unpushed commits and the Claude session stay on the old machine.
- The plan is kept only if one was accepted on the approved spec version.
- A cancelled send-back returns to Review and is sent back again.
- A cancelled spec run is drafted again.
- The old machine removes its worktree when its runner next connects. Until then, or with no limit
  if it never does, the cleanup stays queued.
- While it stays queued, the project's repository path cannot be changed.

Changing `RUNNER_ID`, or setting it for the first time, strands the runs held under the old id:
their resumes, cleanups and worktree helps wait until the old id is set again or the run is cancelled
and re-run, and a cancelled run's cleanup still waits for the old id.

## A hosted board's runners

A hosted board's work is carried by its users' own machines. `local` mode has one shared
`RUNNER_KEY` and none of what follows (see "A local board's runners"), except the runner's run reads,
its home and `./run runner`.

**Registration.** Tables `runners` (owner, name, the SHA-256 of the key, whether it serves all
projects, created, last seen, removed) and `runner_projects` (migration `034_runners.ts`). A
signed-in user manages only their own runners: `GET`, `POST`, `PATCH` and `DELETE /api/runners`
(`local` mode answers `404` to all four). `POST` answers the 32-byte key once. A name is 1 to 60
characters and unique, ignoring case, among the user's current runners; the projects are all, or a
non-empty list of the user's own. Another user's runner is `404`. The web app's Runners page
(`/runners`, linked from the header on a hosted board only) lists them with their status, projects
and unfinished runs, adds, edits and removes them, shows a new key once with the `BOARD_URL` and
`RUNNER_KEY` lines, and warns: a runner runs the served projects' setup and test commands, which any
member can change, so register a runner only for projects whose members you trust.

**Keys.** Every runner route takes only a registered, unremoved runner's key; a hosted server starts
without `RUNNER_KEY` and accepts a set one nowhere. The shared, a removed and an unknown key get the
same `401`, whose `details` is `{ "runner_keys": "registered" }`. The runner's identity is its
registration (a request's `runner_id` is ignored), and each accepted request records when it was
seen. A runner is connected while that is at most 90 seconds old.

**Routing.** Work no runner holds (a never-started spec, delivery, title or rephrase run, an ideas or
mockup run, a help that makes a checkout of its own) is claimed only by a runner of the run's starter,
while the starter is a member of the project and the runner serves it; the oldest such work first,
so work a runner may not take holds back nothing newer. Held work (a resume, a cleanup, a question's
help, a decision help that reads a paused run's worktree) goes to the holder alone, whoever pressed
the button and whatever its project list now says. A run with no starter, or started by the built-in
user, is claimed by none. A claim locks the runner's row and its owner's memberships, so a removal
during a waiting claim hands it nothing. Heartbeats, `ended` lists, tokens, `fail` and `release` act
only on what the calling runner claimed. The runner reads runs and events from
`/api/runner/runs/:id` and `/events` with its key, in both modes; a hosted board answers only for
runs it holds and the earlier runs of a send-back chain of one. No hosted claim answer carries a
path of the server's machine, the project's GitHub token, `SECRETS_KEY` or `RUNNER_KEY`.

**Removing a runner or a member.** Removing a runner ends, in one transaction, every unfinished run
it holds, every running help, ideas run and mockup run it carries and every help that needs one of those runs'
worktrees. Removing a member ends every unfinished run of that project they started and the helps on
them, and `project:hand-over` does the same to a previous owner who is not the built-in user,
printing the count. A spec or delivery run ends failed with the cause `runner_removed` or
`member_removed`; the other kinds and the helps end failed with the same sentence. Their questions
and approvals are withdrawn, their run tokens refused, their cleanups dropped, and each card moves
where Cancel would put it. Queued work that never started stays queued for the owner's other
runners. The next heartbeat names the ended work in `cancel` or `stop`. Both dialogs first read how
many runs will fail; the member one reads `GET /api/projects/:key/members/:userId/unfinished-runs`
(the project's owner only).

**A refused key.** Only the `401` with that detail is read as one. A refused claim is logged once
for all the claim loops, again only after an accepted claim, and the runner retries. A refused
heartbeat stops that work's processes, setup and test commands included; no branch is pushed, no
pull request opened and the run's worktree stays on disk. A decision help, an ideas run and a mockup
run still remove their own checkout and run directory.

**The runner's home.** For a `BOARD_URL` that is not loopback, with `BOARD_HOME` unset, it is
`~/.aidp/boards/<host>` (`<host>-<port>` with a port), else as before; `runnerHome` in `platform`
computes it for the runner, `./run stop` and `runner/bin/board-cli.mjs`. The server's home does not
depend on `BOARD_URL`. `<home>/board.json` records which board the home serves, and the daemon
refuses to start on another's, or on an unrecorded home that already holds `runs`, `worktrees` or
`repos` when the board is elsewhere. It also refuses a plain-http `BOARD_URL` that is not loopback.
A project or link with no path is cloned to `<home>/repos/<KEY>`.

**Waiting.** A card's queued work that no connected runner may take carries `runner_wait`, and the
open card says whose runner it waits for; `task.updated` follows a runner that connects, changes or
is removed, and each sweep publishes it while such work waits.

**What crosses the network.** To the board: events with agent messages, tool targets and test
output, reports, specs and plans. From it: task text, specs, project settings, commands, variable
names and answers. Never: worktrees, `.env` files, variable values, git credentials or the Claude
login.

**The checks a hosted board skips.** The server reads no run worktree: `save_spec` adds no
cited-places block, and a plan, an out-of-plan request and Allow files refuse no entry for naming a
directory without `/`. A migration's order is checked against the base branch as the server fetches
it at the request (see "Migration approval"); when that fetch fails, the list it checks against is
old.

## Agents on a hosted board

This section records decisions of AIDP-258 about how agents run when the board is offered as a
website. The sibling tasks marked done in the table at the end are built; the rest is a decision
only, and `## Users and sign-in` and the rest of this document describe what the board does today.
Each sibling task updates this section to what it built when it ships.

**Editions.** The web edition is the board reached as a website. It needs no Claude Code on any
machine, and its agents run through API requests, with the board's MCP server as their tools. The
local install keeps `claude -p`, the worktree, the guard, the event hooks and the project's own
tests, as `## A delivery run` describes. The board tells the two apart by a capability list that
AIDP-307 specifies.

**Account.** The web edition's own agents are to spend API keys, each user's own (AIDP-303,
AIDP-309). The hosted board neither offers nor holds a claude.ai login, and offers no subscription
rate limits: the Agent SDK's documentation, as
the task quotes it, says third-party products may not offer them without Anthropic's approval. The
local install will not rely on the CLI's own login: how Claude signs in is a setting of each
project. On a local board each project's Settings page has "How Claude signs in": a Claude account
or the machine's login. A new project starts with nothing chosen and its runs block until the owner
chooses. Accounts are board-wide and named (`claude_accounts`), made on the board's Settings page,
each holding a token from `claude setup-token` encrypted under `SECRETS_KEY`; one a project still
uses cannot be removed. The one place a token leaves the database is `POST
/api/runner/claude-sign-in`: it takes a project key with the runner's key, answers `machine`,
`unset`, `account` with the name and token, or `unavailable`, with `Cache-Control: no-store`, and
the runner asks it before each Claude Code process and keeps the answer only in that process's
environment. A hosted board has no accounts: the routes answer `404` and `GET /api/runner/settings`
says `claude_accounts` false. A process on an account gets `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` and the inherited `CLAUDE_CODE_OAUTH_TOKEN` removed and the account's token
set; each process records the account's name (or `machine`) in the event field `claude_account`.
AIDP-303 adds API keys to the setting. The board never falls back
from the chosen approach to another. A task or a run overriding its project's choice is AIDP-386's.
That a local install may also choose an API key for a process is decided under keys below.
A registered runner spends its machine's own Claude Code login, which never
reaches the board, and for isolated runs its own `BOARD_CLAUDE_TOKEN`, read at the daemon's start and
never sent to the board, and it carries only its owner's runs, plus helps, resumes and cleanups on
worktrees it holds. Anthropic's current terms are to be checked before the hosted board is offered
to anyone else.

**Where agents run.** The server-side runner calls the Claude API directly (AIDP-306), with the
board's MCP server as the agent's tools (AIDP-305). The Agent SDK on a server and Anthropic's
managed or cloud agents were considered and not chosen. No Claude Code is installed on a hosted
server.

**Keys.** The rules below are about Claude API keys. A project's GitHub token is a separate secret
that follows the first of them (see "GitHub").

- Kept: encrypted at rest with a master key read from the server's environment. No route returns a
  key, whole or in part, and no log, event or error message holds one.
- On the web edition a key reaches only the API call that spends it.
- On the local install a key reaches a `claude` process only when the board chose that key for that
  process (AIDP-186's rule), as `ANTHROPIC_API_KEY` or the like. AIDP-303's local-install keys and
  AIDP-283's continuation at a usage limit need this.
- On either edition a key never reaches a project's test command, a project process or any other
  process. In an isolated run the Claude token reaches the Claude Code process alone (see
  "Isolated runs"); what an agent's own tools print of their environment is outside this rule.
- Not decided here: how a task or a run overrides
  its project's account (AIDP-386) and the billing kind (AIDP-186). Today's runner environment
  passes any `ANTHROPIC_*` variable to every process; that is what AIDP-186 changes.

**Hooks.** An API run has no shell or file tools and only the board's MCP tools, so it has no guard
hook to evade. The runner records the run's events and usage itself from the API's responses, not
from stream-json. The first run kinds for the web edition are those that need no checkout: title,
rephrase and a help on the board's own records. AIDP-306 names the rest.

**Code access.** A spec or plan run on the web edition reads the code through a read-only
code-reading tool of the board's MCP server, so that "only the board's MCP tools" holds. The tool is
backed by the GitHub API or by the board-kept clone of a repository (AIDP-220) on the server's own
machine. AIDP-305 (the MCP server) and AIDP-306 (the runner that uses it) build it. A hosted board
reaches GitHub's API with the project's saved token (see "GitHub"), for pull requests only; reading
code through it is not built. Without a checkout the web edition's agents cannot run a command, run
a test, edit a file or commit.

**Build and Verify.** They run on a user's own machine. A hosted board gets every run kind,
Build and Verify included, through a runner that user registered (see "A hosted board's runners");
with none connected, queued work waits and the card says so. A hosted sandbox (AIDP-310) is not
chosen.

| Task     | Title                                     | State at writing | Takes as given                                                                                                                  |
| -------- | ----------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| AIDP-303 | API keys in the app                       | backlog          | account, keys                                                                                                                   |
| AIDP-304 | The board as a website                    | done             | Docker stack, HTTPS through Caddy, PostgreSQL in the stack; OpenID Connect and GitHub sign-in replace passwords when configured |
| AIDP-305 | MCP reachable by API requests             | backlog          | where agents run, hooks, code access                                                                                            |
| AIDP-306 | A runner that calls the Claude API        | backlog          | where agents run, keys, hooks, code access                                                                                      |
| AIDP-307 | Edition and capability list               | backlog          | editions, Build and Verify                                                                                                      |
| AIDP-308 | The owner's runner serving a hosted board | done             | editions, Build and Verify                                                                                                      |
| AIDP-309 | Users, sessions and project membership    | done             | account, keys                                                                                                                   |
| AIDP-310 | Hosted sandbox for Build and Verify       | backlog          | editions, Build and Verify (a sandbox is not chosen)                                                                            |
| AIDP-385 | How Claude signs in, per project          | done             | account                                                                                                                         |
| AIDP-386 | A task's or run's own choice of account   | backlog          | account                                                                                                                         |

## Security

A prototype is agent-written HTML, so it is checked on save (`checkPrototype`), shown in an
`iframe` with an empty `sandbox` (no script, no same origin, no forms, no popups) and
`referrerpolicy="no-referrer"`, whose `srcdoc` begins with a Content-Security-Policy meta
(`default-src 'none'; style-src 'unsafe-inline'; img-src data:`), so it never runs script, never
loads from the network and never shares the board's origin or session. The frame has `tabindex` 0 so
the keyboard reaches it. axe cannot scan inside it (no script runs there, and `AxeBuilder` errors on
it), so the journey scans what is around it and the page's own accessibility is the spec-writer's.

New migrations, and changes to migrations from the base branch, need the owner's approval. A new
migration whose name sorts at or before a sibling's, in the worktree or on `origin/<base>` as last
fetched, is refused by the guard and by the `migration` request, never put to the owner; a hosted
board's server fetches the base branch first and reads no worktree; see "Migration approval".

The owner's approval of a migration covers its content as well as its path: the guard, the files
gate and the Bash hook allow only the text the owner reviewed at that path, in the worktree and
at `HEAD`, and a `migration` request whose `context_md` is wrapped in a code fence is refused;
see "Migration approval".

In `local` mode (the default) there is no sign-in: the server binds 127.0.0.1 (`HOST` changes it only on a hosted board behind https), answers only to `ALLOWED_HOSTS`, and refuses writes
from a foreign `Origin`. In `hosted` mode every `/api/` route also needs a session (see "Users and
sign-in"), sign-in is through a provider when one is set, failed sign-ins are limited per address, and behind an https `PUBLIC_URL` cookies are `Secure` and responses carry the security headers. A local board's runner authenticates with `RUNNER_KEY`, a hosted board's with a registered runner's own key; each `claude` process gets
a run token limited to its run, retired five minutes after the process exits. The runner's own
events use a separate run token, issued when it takes up the run, that lasts 12 hours; a single
carry longer than that has its events refused. Runner credentials
are checked before a request's body is read. The guard denies `rm -rf`, `git push`,
`git reset --hard`, `.env*` files except `.env.example` (editable only when listed by an exact entry; no `/` entry covers it), paths outside the worktree, in Build any file the run has not allowed, `Bash` or `Agent` sent to the background (`run_in_background: true`,
which a `-p` process loses when its turn ends), any call of the `PowerShell` tool in every phase (it is turned off for every process, and the guard's command rules read `Bash` only), and — once the run is paused — every tool. In every phase it also denies `git commit` with
`--no-verify` or `-n` (alone or inside a cluster such as `-an`), and `git -c core.hooksPath=…
commit`, with a reason saying the commit-msg hook must not be skipped; text inside a `-m` value
never matches.

A word runs git when it is `git` or `git.exe`, alone or at the end of a path
(`/mingw64/bin/git`, `"C:\Program Files\Git\cmd\git.exe"`), in any case on Windows and macOS.
`git push` and `git reset --hard` are refused with git's global options before the subcommand
too (`git -C dir push`, `git --no-pager reset --hard`). `-C`, `-c`, `--git-dir`, `--work-tree`,
`--namespace`, `--config-env`, `--attr-source`, `--super-prefix` and `--shallow-file` take the next
word as their value, read as one shell word, quoted or escaped; any other word starting with `-`
is an option on its own. The first other word is the subcommand, so `git stash push` passes.
Every word that runs git is judged, not only the first of a command. In a plainly written command,
`--hard` counts anywhere later in that command. Inside quotes or a subshell, only a lowercase
`git`, bare or by a path, is caught, not `git.exe` or `GIT`, and `--hard` counts only when it
comes right after `reset`. A command that only quotes a refused form is refused too, and git
aliases are not read. The commit-hook rule reads only a command's own words, so a `git commit -n`
inside quotes or a subshell is not seen (AIDP-331). `rm -rf` covers the recursive removals cmd and PowerShell spell it as: `rmdir`, `rd`,
`del` or `erase` with `/s` (its switches glued or doubled, as Git Bash passes them: `rd/s/q`,
`rd //s`), and, anywhere after a `powershell` or `pwsh` word, `Remove-Item`, `rm`, `ri`, `del`,
`erase`, `rmdir` or `rd` with `-r` or any longer prefix of `-Recurse`. A `.env` name in a command
is one after the start, a space, a quote, `/`, `=` or `\`, in any case on Windows and macOS.

The guard sees what a tool is asked to do, not what a `Bash` command writes, so Build's file list
is also checked on the worktree: by the files gate before the test command, and by the PostToolUse
hook after each `Bash` call (see "Out-of-plan edits"). Both read the changed paths through `git`
with `-z`. Before the push, the runner compares the worktree's `HEAD` with the one recorded at
the end of the tests stage, after any rebase onto the base; if Verify committed, the run ends
`failed` with `Verify changed the branch: HEAD is <sha>, Build ended on <sha>` and nothing is
pushed (a run started before the gate existed has no record and pushes as before). Right after
that comparison, a worktree off the run's branch with no rebase in progress blocks the run as
`step_failed`, command `git checkout`, as on Resume, before any push or lease. The push stage
then fetches the base again, only to record what arrived after the tests (see "The tests stage on
the current base"); a first run's send is plain, and a continuing run's is leased. A `Bash` write outside the worktree is not caught.

The guard reads `linked.json`. Edit, Write, MultiEdit and NotebookEdit on a path inside a linked
checkout or a linked project's `repo_path` are refused, naming the project's key and saying linked
repositories are read-only. Read, Grep and Glob are allowed inside a checkout; on a linked
`repo_path` they are refused with a reason pointing to the checkout, as is a `Bash` command that
contains a linked `repo_path`: as stored and, on Windows, with `/` or `\` separators, with `\`
doubled, or as Git Bash's `/d/…`, in any case on Windows and macOS, ending there or at a
separator (`/d/repos/zlc-other` is another path). A spelling built otherwise (a variable, a `..`
segment, a short name, a path relative to the directory) is not caught. File-tool paths are
compared with the checkout and the `repo_path` in canonical form. A `Bash` command naming only
the checkout is allowed: a write
through `Bash` into a checkout is not caught, and the checkout is thrown away when the run ends.
Other paths outside the worktree are refused by the file tools as before.

**The guard fails closed.** The guard is registered with matcher `*`, so it runs before every
tool, the board's MCP tools included. Claude Code blocks a call only on exit 2 or a `deny` on
stdout, and lets it go ahead on any other failure, so a guard that cannot check a call refuses it.
A missing `BOARD_RUN_DIR` or `BOARD_PHASE`, hook input that is not JSON, or a present but
malformed `allowed-files.json`, `approved-migrations.json` or `linked.json` (unreadable, not JSON,
or not a list of strings, or of checkouts with a `key`, `repo_path` and `path`) is such a failure.
The guard writes `The guard could not check this call: <error>. End your turn, and say why in your
last message; do not work around it.` as a `deny` on stdout, the error on a `board-cli guard: `
line on stderr, and exits 0. The reason tells the agent to end its turn because
`request_approval` is refused as well. `bin/board-cli.mjs` maps any failure of `guard` before
the guard's own decision to exit 2: a non-zero exit of the TypeScript it starts, a start that
fails, and any error of its own, tsx or `cli.ts` not found included; other commands keep their
exit status. Every hook in the run directory's `settings.json` is in Claude Code's exec form, on
every OS: `command` is the absolute path of the Node running the daemon and `args` is the
absolute path of `board-cli.mjs` followed by `guard`, `event PostToolUse`,
`event PostToolUseFailure`, `event SubagentStart` or `event SubagentStop`, so no shell ever parses
a hook. The PreToolUse hook also carries
`"onFailure": "block"`, so a guard that cannot even start, or ends other than 0 or 2, blocks the
call; the event hooks do not.

**The runner's code fingerprint.** Hooks run the main checkout's current code, while the daemon
keeps the code it started with, so a pull that changes the hooks' contract would break phases
until a restart. The fingerprint is a SHA-256 digest over the `.ts` files under `runner/src`
(recursively), `runner/bin/board-cli.mjs`, and the `.ts` files under `platform/src` (the shared
`@board/platform` helpers the runner imports), in sorted order of their paths from the checkout,
spelled with `/` on every OS, each as its path and its content. A missing `platform/src` makes it fail, which the guard refuses
as it refuses any fingerprint failure. It reads the files as they are on disk, so uncommitted edits
in the main checkout count, and it makes no `git` call. Nothing else counts: a non-`.ts` file under
`runner/src`, `runner/tests`, `platform/tests`, `./run`'s logic in `scripts/`, `node_modules`,
`.env`, `server/`, `web/`, and any
other checkout or task worktree. The daemon computes it once at start and gives it to every phase process as
`BOARD_RUNNER_CODE`.

- **The guard** computes the fingerprint at its own location before it decides a call. When
  `BOARD_RUNNER_CODE` is unset, empty or different, it denies the call: the runner's code changed
  since the runner started the phase, so no tool call is allowed, and the agent should end its turn
  and say so. A fingerprint that cannot be computed is a guard failure, refused as above. The
  event hook is unchanged: it records events, writes the pause marker and, for a help's accepted
  `save_help_result`, the `help-saved` marker, and gives the files feedback whatever the value.
- **The `runner code check` block.** Before spawning a phase process, and again when one ends of
  its own accord (before its result is acted on), the daemon computes the fingerprint. When it
  differs from the start value, no process starts (before) or the result is dropped (after), a
  `code-moved` marker is written in the run directory, and the run is blocked as `step_failed`
  with the command `runner code check` and an output saying the code changed, that the runner
  restarts itself once it has no run in hand, and that Resume then continues the run. The
  checkpoint keeps the phase's session. A process that was paused, cancelled or stopped by a
  shutdown is handled as before. Resume on the restarted daemon continues the same session and
  starts its message with one line: the runner restarted on its new code since the agent's last
  turn, and tool calls work again. That line comes before the base-moved note and the message, is
  added outside the checkpoint's message, and is sent only when the marker exists; the marker is
  deleted once the process is spawned, a new session included.
- **The idle self-restart.** Before each claim the daemon reads the fingerprint. A read equal to
  its start value ends the check. Only a differing read is followed by a wait of 2 s and a second
  read; the code has moved when both agree. A read that fails, as one does when a pull removes a
  file between listing and reading it, counts as differing and never agrees, so the daemon goes
  on; around a phase process, such a read counts as moved code and blocks the run as below. A
  daemon whose code moved claims nothing, logs a
  `board-cli: ` line, and exits with status 75. A daemon whose code has not moved never exits for
  this reason.
- **The handoff.** Right after a claim returns a start or a resume, the main loop makes the same
  check. When the code has moved it carries nothing out: it adds the claim to a list. The
  daemon waits for every run in hand and the title lane, heartbeating every listed claim meanwhile
  and once more at the end, so the sweeper does not lose them. It then writes
  `<BOARD_HOME>/handoff.json` (one write to a temporary name, then a rename), a list holding each
  claimed work and the time the board last heard of its run: its last heartbeat that got through,
  or the claim if none did, which is what the sweeper counts from. It logs a
  `board-cli: ` line, and exits 75 once, after every run in hand has ended. A claimed
  cleanup is never handed on: the old daemon carries it out itself, and the check before its next
  claim makes it exit. A starting daemon that finds the file deletes it first, and reads either
  the list or the older single `{ work, claimed_at }` object. For each start or resume claimed
  less than 60 s ago it sends one heartbeat for the run. A heartbeat that does not list the run
  in `cancel` is followed by carrying the work out as if just claimed, all of them at once; one
  that does discards it with a log line. A file that cannot be read
  or parsed, one holding other work, or a claim 60 s old or older is discarded with a log line
  naming the reason; the sweeper then blocks the run as `runner_lost` and Resume continues it.
  The main loop, the title lane and the help lane claim beside the taken-over runs.
- **The wrapper's loop.** `node bin/board-cli.mjs daemon` runs the daemon in a loop, as a child
  it waits on: `node --import <tsx's loader> runner/src/cli.ts daemon`, tsx's loader resolved
  from the script's own place, never through `node_modules/.bin`, and with no window of its own.
  Exit 75 starts it again at once; exit 0 ends the wrapper with 0. Any other exit ends the wrapper
  with that status if the wrapper has not yet restarted the daemon. Once it has restarted it
  (after a 75), the wrapper logs
  `board-cli: the runner's code did not start (exit N); retrying in 10 s` and retries every later
  failure, not only the first, since a pull caught half done fails until it finishes.
  SIGINT, SIGTERM or, on Windows, SIGBREAK sent to the wrapper writes the stop request
  `<BOARD_HOME>/runner.stop`; the wrapper never kills the daemon. The daemon stops on the same
  signals sent to it, and when it sees the request, which it checks for every 500 ms: it blocks
  its run, fails a title run, ends its helps and exits. Started alone at a terminal on macOS
  and Ubuntu, a Ctrl-C reaches both. On Windows the daemon runs hidden, in a console of its own, so
  a terminal's Ctrl-C or Ctrl-Break reaches the wrapper alone, and the request carries it on.
  Under `./run` the runner is in no terminal's reach (see "`./run`"). A request standing when the
  daemon exits, whoever wrote it, ends the loop with the daemon's status (143 during the wait),
  nothing started after it, and the wrapper removes the request; one left from before is removed
  when the wrapper starts. `./run stop` writes the request and waits for the wrapper to exit,
  ending its tree only after a grace. Node reads the whole script before it runs
  any of it, so a pull that rewrites the file while the loop runs changes nothing until the next
  start. `npm run --workspace runner daemon` runs `node bin/board-cli.mjs daemon`, from any shell.

Editing a `.ts` file under `runner/src` or `platform/src`, or `bin/board-cli.mjs`, in the main checkout, or switching its
branch, blocks any phase in flight at its next check and restarts an idle daemon. The first
daemon after this change is started by hand: one from before it never sets `BOARD_RUNNER_CODE`.

A present but malformed `allowed-files.json`, `approved-migrations.json` or `excluded-paths.json`
also fails a delivery run. In the `tests` stage the files gate reads all three before the test
command, so the run ends `failed` with the reader's message as its reason and the command does not
run. A Verify started afresh after a resume reads only `excluded-paths.json`, after the test
command has run, and ends the run the same way; a malformed `allowed-files.json` or
`approved-migrations.json` there is met by the guard instead, which refuses Verify's every tool
call. A missing file keeps its meaning (no plan, no approvals, no exclusions).

## Error translation

The kit's error shape and codes. A move the table refuses, or a stale one, is `409 conflict`;
a spec that does not lint, or a field that fails a check, is `400 validation_error` with
`details`. `403 forbidden` is a signed-in user who may not do this (a member managing a project's
members). Every authentication failure is the same `401 unauthorized`. The web app never shows `message`: `web/src/errors.ts` reads the code and the field,
and each page words the problem itself. A pull request whose files GitHub does not list answers
`{ files: null }`, not an error.

## Resilience

When PostgreSQL ends the server's connections — a restart — the listening connection reconnects
with backoff and listens again, and browsers are told to refetch (`resync`); the query pool
discards the connections it lost. The server stays up.

## Accessibility

The web app targets WCAG 2.2 AA. Its widgets are the zellige kit's: the card is a modal side
`Dialog`, its sections are `Tabs`. Every drag has a button in the card's dialog — Move up, Move
down, Mark done. Each page and the open card keep a status region mounted and write outcomes into
it; the card announces its own changes of state, the board nothing the runner does. The Projects page
writes link changes into its status region. Route changes
focus the new page's `h1`; closing a card returns focus to its link.

The Build proofs on the PR tab and in the Timeline's Build bands are tables with a caption, column
headers and a row header for each test or criterion. Each proof badge carries its meaning in its
text, not in its colour. They add no control, so the tab's focus order is unchanged; the PR tab's
section is headed by an `h3`, and the Timeline's tables sit under their band's `h3`.

The Approvals tab, which a card waiting on a question or in Spec review opens on, holds the question and one form: its
options as the kit's `RadioGroup` named by the question — the recommended one's name ends
"(recommended)", an option's impact is its description — a field for an answer in words, and one
Send answer. Choosing sends nothing. While an option of a single request is chosen, a Clear choice
button after the group withdraws it, keeps the words and moves focus to the group's first radio. The
form sends an approval with its words, and a refusal on length says the 4,000-character limit. Send answer sends the option, the words or both; with neither it
marks the words field invalid and focuses it. Answering, Resume and Cancel move focus to the card's
state line before their controls go. A request's context is rendered Markdown, headings starting at
`h4` (`h5` for a batch question's); a plan's checks read as a table. A migration's stays plain code.
The header's count of waiting questions is text, not announced.

**The spec gate.** A card in Spec review opens on the Approvals tab, and the card announces a draft
that is ready as "v<n> is ready to review in Approvals." While the card is in Spec review and has
a version, the tab shows a section under an `h3` "Spec review": an `h4` "Spec v<n>" with the latest
version formatted (headings from `h5`), the version's prototype when it has one (an `h4` "Prototype
v<n>": the width choice "Prototype width" of 1280 px, checked first, and 360 px, then the frame, in
a box that scrolls sideways so the card keeps its width, and the lists of states and kit gaps; a
version with none whose previous version had one shows "Spec v<n> has no prototype; v<n-1> had
one." instead, and approving is not blocked), an `h4` "Lint" with the version's lint in the Spec tab's
words, the button "Edit on the Spec tab", and the one form. The gate is a view of the card's state,
not an approval record: its form calls `POST /api/specs/:id/approve` and `POST
/api/tasks/:id/actions/redraft`, and past spec decisions do not join the Answered list. The form is
the same component as a single request's: Review spec and Explain simply, the radio group "Approve
spec v<n>, or say what to change" with one radio "Approve spec", Clear choice while it is chosen,
one words field and Send answer. The words field is labelled "What to change" (hint "The
spec-writer redrafts from these words and the current version.") with no option chosen and "Note
for the planner" (hint "The planner reads this with the approved spec. It does not change the
spec.") with Approve spec chosen; the label is its accessible name. Send answer approves the latest
version with no note (Approve spec, blank words), approves it with the trimmed words as its note
(Approve spec, words), redrafts with the trimmed words (no option, words), or sends nothing and
marks the field invalid with "Write what to change, or choose Approve spec." (neither). The Approve
spec radio is disabled while the latest version does not lint clean, described by "Approve needs
the latest version linting clean, with no open questions."; while a description rephrase is queued
or running Send answer is disabled and described by "Wait for the rephrase to finish, or cancel
it." After a send that succeeds focus moves to the card's state line; a refusal on the note marks
the words field invalid and focuses it; a conflict, a refused approve and any other failure show
the card's problem notice. "Edit on the Spec tab" selects the Spec tab with the editor open and
focus in its Spec field. The empty state "No questions yet" does not show while the gate does.

Each question carries the buttons Suggest an answer and Explain simply (busy while their help runs,
still focusable), and under them a section "Suggested answer" (option label, words, reasoning, what
the helper is unsure of, and **Use this answer**, which selects the option and fills the words and
sends nothing) and "In plain words". At a plan gate Use this answer on an approve suggestion
chooses Approve plan and sets the words field to the suggested note for the builder, or empties it
when the suggestion has none; the status region says which ("Approve plan chosen, with the suggested
note for the builder.", "Approve plan chosen. The words field is empty." or "Approve plan
chosen."). A suggestion of
words alone fills the words and clears the choice. A result that arrives, or a help that fails with its reason, is
written into the card's status region as "Suggested answer ready for question 2 of 3", "Explanation
ready for the open question" or the failure, whichever tab is showing.

With the project's `batch_suggest` on `whole`, a batch has no separate button: any question's
Suggest an answer starts the one whole-batch help, and every question's Suggest an answer is busy
(and still focusable) until it ends. Each question shows the newer, by `created_at`, of its own
latest suggestion and its answer in the latest whole-batch result, under an `h5` "Suggested
answer" when it is its own and "Suggested with the whole batch" when it is the batch's, with its
own Use this answer, which fills only that question; the failure line "No suggestion: <reason>"
shows when the newest of the two helps failed. While the request has a succeeded whole-batch
help, whatever the setting is now, one button "Use every answer" sits after the last question's
section and before Send answers. It fills each question with neither an option nor words (the
test Send answers uses; a question cleared back to empty counts) from the suggestion shown under
it, so a question asked again on its own takes that newer answer; it leaves the others, sends
nothing, clears the missing mark of each question it fills, and keeps focus on the button. It
writes "Filled <f> answers; skipped <s> already answered." ("1 answer" when <f> is 1), or "Every
question is already answered; nothing was filled." when <f> is 0, into the card's status region,
through the same announcer as the other writes, so a message equal to the last is announced again.
When a whole-batch help ends, the region says, once, "Suggested answers ready for all <n>
questions" or "No suggestions for the batch: <reason>", whichever tab is showing.

Decision helps add buttons. In Spec review the spec gate on the Approvals tab (see "The spec gate")
holds Review spec and Explain simply as the first controls of its form; their results sit under
`h4` headings in the form, before the radio group ("Spec review of v<n>": Nothing to change or the
findings, then Unsure about, then the button Use these findings when the result offers it; "v<n> in
plain words": What changes, What it requires, What it leaves out), with a failure line "No spec
review for v<n>: <reason>".

Use these findings at the spec gate is offered on a result with a blocker or at least one next-gate
finding, and on none with outside findings only. It puts one line per blocker and next-gate finding,
`- <destination>, <kind> (<where>): <text>` (`blocker` or `next gate`, and no ` (<where>)` without
a where), into the words field: alone when the field is blank, else after the words already there
and a blank line. Outside findings and Unsure about stay out. A second press adds the lines again.
It sets the choice to match where the lines go: a result with a blocker clears Approve spec and
announces "Findings put in What to change."; a result with only next-gate findings chooses Approve
spec while that radio is enabled and announces "Findings put in Note for the planner."; while the
radio is disabled the choice is cleared and the first message is announced. Each blocker and
next-gate finding also holds a radio group "What to do with finding <n>": "Use as written" (checked
first), the finding's own choices in their saved order with " (recommended)" on the helper's pick,
then "Leave out"; no choice is checked by default. The picks are held in the page only and reset
to "Use as written" when a different review result is shown. A picked choice adds the line
`  Decision: <choice>` (the choice alone, without the mark) under its finding; a finding with
choices left "Use as written" adds `  Open choice, ask me: A (recommended); or B`, the choices in
order with "or" before the last; a finding left out adds nothing. Where it is not offered, a
finding with choices shows "Choices: A; B (recommended)" as text. It sends nothing and changes no
decision button; focus moves to the words field with the caret at its end, any error on the field
is cleared, and the message is announced in the card's status region on every press, repeated ones
included. When every finding is left out the words and the choice stay as they were, and "Every
finding is left out; <the field's current label> is unchanged." is announced instead.

The card's action bar reads Move up, Move down, Mark done,
Check what is unfinished, Resume, Cancel run, Re-run with this plan, Re-run and plan again, Redraft
spec, Suggest what to do, each where it is shown. Their results ("Suggested next step", "What is unfinished") sit
in one region after the status region and problem notice and before the Test command field, each
under an `h3`, with no control in them and no button that acts on a result. In Review a card with a pull request shows, on the PR tab right after the paragraph with the
pull request link, the button Review pull request, then its result before the Files changed
section, under an `h3` "Pull request review of <short commit>" (the commit's first 7 characters;
"Pull request review" when there is none): Nothing to change, or the findings, each with its kind
as a neutral badge, where and text, and "Why it matters:", then "Not reviewed:" with each skipped
file and its mark when the board skipped any, then Unsure about; a failure reads "No
pull request review: <reason>". The tab's focus order is the pull request link, Review pull
request, then what follows; the result holds no control, and a refused request uses the card's
problem notice through the tab's `onProblem`. The status region announces "Pull request review
ready for <short commit>." or "No pull request review: <reason>." on any tab. The review shows only
while the card is in Review. A card in Review whose latest delivery run opened no pull request
shows on the PR tab, first, "No pull request was opened for the branch <branch>. Once one is open,
find it, or give its number or URL.", the branch in `code` and not a link, then Find pull request
and the "Pull request number or URL" field with Attach pull request, which press the attach route
(see "GitHub"). A refusal is said in words that name its cause, announced, and, for the field, tied
to it with `aria-invalid`; a success announces "Attached pull request #<n> to <KEY>.". Below come the
failure reason, the owner sentence, the Verify report, the owner's notes and Build proofs, as with a
pull request, and no Files changed, review help or Send back; the card's status region announces its
move to Review as for any card. Every help button is
busy while its help runs and stays focusable, and focus stays on the button pressed. A refused or failed request shows the problem notice with
focus moved to it: "This card changed meanwhile; its latest state is shown." for a 409, else "That
did not work. Try again." The card's status region announces each decision help that ends,
whichever tab shows: "Spec review ready for v<n>.", "Plain-words spec ready for v<n>.", "Suggested
next step ready for the stopped run.", "Unfinished-work check ready for Mark done.", or the failure
sentence of its mode with the reason; a stopped help announces nothing. A result that goes away
with a move is covered by the state announcement; one that goes away with the state unchanged is
announced as "<its heading> no longer applies." The Timeline names a help run "Help <n>" and shows
its help's status in the run selector; it opens on the newest run that is not a help run.

A batch is one form: per question a `section` under an `h4`, "Question <i> of <n>", holding the
kit's `RadioGroup` named by the question when it has options, and a field "Your answer to
question <i>"; then one Send answers. Choosing sends nothing. A send with questions unanswered
marks each — the radio group when it has options, so the radio that takes focus is described by
the error, else the field — and focuses the first: its first radio, or its field.

The settings page's section "Batch suggestions" follows the test commands, under an `h2`: the
kit's `RadioGroup` named "How a batch of questions is suggested", with the radios "The whole batch
in one help" (`whole`) and "One question at a time" (`one`), the saved one checked on load, then
the button "Save batch suggestions". Choosing a radio saves nothing. A save that succeeds writes
"Batch suggestions saved: <the chosen radio's label>." into the page's status region and leaves
focus on the button; one that fails writes "The setting could not be saved. Try again." into a
danger notice, which takes focus. The focus order is the group, then the button.

The Spec tab opens on the task's Description, with Save description, in Backlog and Spec review,
then the Version select and the spec formatted: Markdown rendered by the kit's `Markdown`
component under an `h3` "Spec v<n> · <status>", with raw HTML shown as text and only `http`,
`https` and `mailto` links kept. A card with no version says "No spec yet."; in Backlog it offers
Write spec and Draft spec. In Spec review the formatted view is followed by the version's Lint
section and the action Edit, then the line "Approve or redraft this spec on the Approvals tab." with
the button "Go to Approvals", which selects the Approvals tab and moves focus to its tab; while the
editor holds unsaved changes it is disabled and described by "Save or discard your changes first."
On a Failed card that has a version the formatted view is followed by the action Edit alone: no
Lint section, no Approvals line, and no "Approved v<n>; frozen for its runs." line, because the card
can be edited. A hand save from Failed moves the card to Spec review; the description stays fixed.
The Spec tab holds no decision control: Approve, the note fields, Redraft and the helps are on the
Approvals tab. Edit (or Write spec)
opens the editor, a textarea holding the unsaved draft or the shown version, with Save as
v<latest + 1>, Preview and Discard changes. A draft exists while the editor's text differs from
its baseline; without one Save as is disabled and says why. While a draft exists the Version select
and Draft spec are disabled with their reason beside them, and Preview shows the draft
formatted as "unsaved changes" in place of Lint, with Go to Approvals disabled. Saving, Preview and Discard
move focus to Edit (to Write spec when no version exists). In every state after Spec review, and in
Spec draft (which says so), the spec is only read. An empty description or note marks its field
invalid and focuses it. The card announces a draft ready to review with its
version, read afresh, and a draft that did not finish with its reason, which also stands under
its state line. `tests/ui/` scans every state it reaches with axe-core and drives the board, the
card, an answer, a help and a batch by keyboard alone.
