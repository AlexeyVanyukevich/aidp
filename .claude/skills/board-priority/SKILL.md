---
name: board-priority
description: Place a task in its project's Backlog by priority, against the tasks already there. Use whenever a session adds a task to the board, findings included, and whenever the owner asks to set, change or explain priorities.
disable-model-invocation: true
---

# Board priority

A task's priority is its place in the Backlog column: the board orders a column by `position`,
lowest first, and the owner works from the top. Setting a priority means choosing the two tasks
it goes between. It never means "important, so first": every task in the column was important to
someone, and a task is placed by comparing it with its neighbours.

## The order of the Backlog

The AIDP Backlog runs in groups, by what a task costs the owner while it stays undone. The order
of the groups is the owner's. The owner reset it on 2026-12-07, after most of 158 done tasks
had gone into the board checking its own agents: each tighter check on agent output refused
honest work or let bad work through, and that became the next task, while nothing the board
does for a project improved. So a task that makes the board deliver more now ranks above one
that makes it check more. Top to bottom:

1. **The board finding and offering work worth doing**: agents proposing improvements, the
   owner asking for ideas, starting a project from nothing.
2. **A run whose right work is lost, or that acts beyond what the owner allowed**: verified work
   stranded, a guard refusing a path the plan lists, a flaky test failing a correct branch, an
   agent editing or publishing what nobody allowed.
3. **A failure that does not say why.**
4. **The team edition's MVP**: three to five people on one shared board server, each with a
   runner on their own machine — measuring what runs deliver, a hosted board with sign-in,
   users, a local runner serving it, agent accounts in the app, roles on the gates, a record of
   who decided what, telling a person a run waits on them, a project's spending limit. The
   owner put it here on 2026-12-17, below the run failures that must be gone before other
   people use the board. The web edition beyond it — no local runner, no Claude Code, other
   providers — stays in group 10.
5. **The owner's time per run**: test time, spec redrafts, a run that cannot pause, an idle run
   slot.
6. **Running the board on projects other than itself**: registration, base branches, a run
   leaving the board in another project.
7. **Runs costing more than they need**: models, context, the prompt cache, budgets, prices.
8. **A gap in the owner's flow that has a workaround**: no way to go back to the spec, add a note
   to a batch, find or delete a task.
9. **The board getting in the owner's way**: cards, columns and layout as the board grows.
10. **New capabilities nobody is blocked without**: autopilot, releases, upgrades, other agent
    harnesses, imports, attachments. Testing whether the helpers' suggestions and reviews are
    fair goes just above autopilot, which would act on them alone: the owner put it there on
    2026-12-23. The rest of helper independence stays in group 11.
11. **More checks on agent output, and run corner cases**: Verify, handoffs, build reports,
    commit checks, helper independence, migrations, stopping, rare races in the runner. A task
    here moves up only once it has cost a real run, and its fix should remove or loosen a
    check where it can, not add one.
12. **Races, lock order and duplicated logic** that let fixes drift apart.
13. **Test hygiene**: flaky tests that have not yet failed a run, test code nothing checks.
14. **Accessibility and small interface defects.**
15. **Tidy-ups**: naming, wording, leftover copies.

The groups are a guide, not fences: their edges move as tasks are added and done. When the owner
moves tasks in a way these groups do not explain, ask why and update this list in the same
session.

Another project's board (`CHR`, `ZLC`, `ZLR`, any other) is placed the same way, against the
order its own Backlog already has; this list is AIDP's.

## Placing a task

1. **Read the column as it is now**: `GET /api/projects/<KEY>/tasks`, the Backlog tasks sorted
   by `position`, not by key. Never place from memory of an earlier read.
2. **Find its group** by asking what leaving the task undone costs, not what kind of change it
   is. A test-time task belongs with the owner's time per run, not with the runs that fail a
   correct branch.
3. **Place it inside the group** by comparing it with each neighbour: if both were left undone
   for a month, which would the owner miss more? A task that takes in others ranks as the
   highest of them. Within a group, these go first:
   - a task whose outcome changes what another is worth, such as a measurement before the slice
     it might make unnecessary;
   - the cheaper of two fixes with the same payoff;
   - a task that unblocks others.
4. **Urgency in the conversation is not a group.** When the owner has just raised a problem, put
   its task at the head of its own group and say so; put it above other groups only when the
   owner asks for that.
5. **Set the position** between the two neighbours with `PATCH /api/tasks/:id`
   `{ "position": <n> }`; a fraction is fine (between 21 and 22, use 21.5). A new task lands at
   the bottom of Backlog, so every task a session adds is placed straight after it is created.
   Never renumber the column: Prioritise (`POST /api/projects/:key/tasks/reorder`) is the
   owner's button.
6. **Read the column again** and check each placed task sits between the tasks you meant.

## Reporting

For each task placed, say:

- its position, and the tasks just before and after it;
- its group, and the reason it sits where it does inside that group;
- any call that is the owner's: a task that could fit two groups, or a trade such as money
  against time. Give the other position it would take, so the owner can move it in one step.
