# aidp

A board where Claude carries out each task through Spec → Plan → Build → Verify, for one owner
on their own machine.

## The documentation

`docs/architecture.md` is authoritative for what the board does today. A slice's spec and plan
live on the board, as its task's spec versions and saved plan, not as files under
`docs/superpowers/`: that part of `core`'s documentation rule does not apply here, and the rest
of it does. A spec says _why_, never what the code does. What is known to be wrong is on the
board, as AIDP tasks; read them before planning.

## Conventions

The shared ones come from the `charter` package. `core` loads here, always, except its backlog
rule, which this repository replaces with the one below. The root's session hook prints that
rule anyway, saying the backlog is `docs/backlog.md`, and always will: charter has no setting
for a backlog kept on the board, by design. Ignore it; the Findings rule below holds. Each
workspace's other modules, recorded in `charter.json`, load by path: a rule arrives once a
session reads a file it applies to. Start sessions at the repository root, where one session
works on every workspace: a session started in a workspace gets all of `core` from its sync
hook, backlog rule included.
`charter init` adds `@node_modules/charter/core/rules.md` back to this file; remove it again.

@node_modules/charter/core/rules/commits.md
@node_modules/charter/core/rules/documentation.md
@node_modules/charter/core/rules/writing.md
@node_modules/charter/core/rules/review.md
@node_modules/charter/core/rules/testing.md

`CONTRIBUTING.md` holds this repository's own conventions.

UI components come from the `@zellige/react` package, on `@zellige/core`'s tokens and CSS. A
widget the kit lacks is added to the kit, in its own repository, never written in `web/`.

## Decision controls

A decision control is one that commits a task's direction on the owner's judgement, which the
board cannot check for them.

Such a control offers AI help through the shared helper: the decision registry
`server/src/modules/approvals/decision-rules.ts`, `runner/src/help.ts` and
`web/src/card/HelpPanel.tsx`. A slice that adds one says in its spec how help works there, or why
there is none.

## Findings

**A finding not fixed that passes the filing test becomes a task on the board, in the AIDP
project** — a bug noticed on the way past, a document that has drifted, a shortcut taken on
purpose. Not a file, not the chat, not the commit message, not a bare `TODO`.

**The filing test** is two questions, and a finding is filed only when both answers are yes:

1. **Does it do harm now, and can you show it?** A run that failed or was sent back, a decision
   that went wrong, a command and the output line that shows the wrong behaviour, or a time or
   amount you measured. The Impact names that evidence. A cost that needs a later change, a
   careless reader or a sequence nobody has seen does not count: a comment that could mislead,
   duplicated code that agrees today, a missing test of code that works.
2. **Does leaving it cost more over a month than one run to fix it?** A run of a done AIDP task
   cost $2–20 (2026-12-07).

A finding that fails goes in the session's review under **Not filed**, one line each, and
nowhere else. Run agents and the gate reviews are given the same test in their prompts.

To file one, the board must be running (`./run dev`):

    curl -s -X POST http://127.0.0.1:4100/api/projects/AIDP/tasks \
      -H 'content-type: application/json' --data @finding.json

with `{"title": …, "description_md": …}`. The title says what is wrong, in 200 characters or
fewer. The description is written for someone who was not there, as four items: **Where** (file
and function), **Found** (date, and while doing what), **Problem** (what is wrong and how to see
it), **Impact** (what it costs). A finding in another repository goes on the board too, in that
repository's project — `CHR` for `charter`, `ZLC` for `@zellige/core`, `ZLR` for
`@zellige/react` — never as an issue on the repository. For any other, `GET /api/projects` lists
the keys.

**Place every task you add by priority, against the Backlog already there** — never left at the
bottom where it lands, never put first because it is new. `.claude/skills/board-priority/SKILL.md`
says how, and what setting a priority means when the owner asks for it; read it before placing.

**Record what is outside the task; do not fix it in passing.** A fix nobody asked for is an
unreviewed change inside an unrelated commit. If it blocks the task, it is part of the task.

**Read the board before planning a slice:** `GET /api/projects/AIDP/tasks` lists every task and
its state. A task touching the same code is either taken into the plan or left there knowingly.
A code comment may point at a task by its key, never stand in for one.

A fix made outside the task's own run is closed by marking the task done, from its card or with
`PATCH /api/tasks/:id` `{ "state": "done" }`. Name the task the fix settles in the session's
review, so the owner can.
