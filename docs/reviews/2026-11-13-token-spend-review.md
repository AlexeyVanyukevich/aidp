# Review: state, improvements and token spend

**Status:** a dated review, written on 2026-11-13 and not revised afterwards. It records what the
`events` and `phases` tables showed between 2026-10-26 and 2026-11-13. `docs/architecture.md` is
authoritative for what the board does; the board holds what is wrong. Every finding below is a
task there, named by its key.

All dollars are list price with cache writes at the one-hour rate. They are notional if the runner
is signed in to a subscription.

## Current state

- 44 tasks have a pull request from a succeeded delivery run, across two repositories (43 and 1),
  and 29 succeeded delivery runs carry an answered approval. The exit gate's task count, its two
  repositories and its pause-and-resume condition are met.
- The gate's two cost conditions could not be met on the board before this review, because
  `prices` was empty. Three rows were recorded on 2026-11-13, effective from 2026-10-26:

  | Model id                    | Input | Output | Cache read | Cache write |
  | --------------------------- | ----- | ------ | ---------- | ----------- |
  | `claude-opus-5-5`           | 4     | 20     | 0.20       | 8           |
  | `claude-sonnet-5-5`         | 2     | 10     | 0.20       | 4           |
  | `claude-haiku-4-5-20251001` | 1     | 5      | 0.10       | 2           |

  These rates reproduce Claude Code's own `reported_cost` for every non-interrupted phase: spec
  $100.27 against $100.08 reported, every other phase kind to the cent. The Haiku row rests on one
  phase. The 2% condition was not checked task by task.

- Total spend was $276.56, about $6 for each delivered pull request.
- No task has a budget (0 of 154), so `--max-budget-usd` is never passed.
- The worst open defect is AIDP-137: 7 of 63 test-command runs exited non-zero, and a failing
  test command does not stop a run.

## Where the money goes

| Phase           | Total | Output | Cache read | Cache write | Phases |
| --------------- | ----- | ------ | ---------- | ----------- | ------ |
| spec (Opus)     | $113  | $37    | $13        | $64         | 131    |
| build (Sonnet)  | $98   | $20    | $51        | $27         | 71     |
| help (Opus)     | $35   | $8     | $3         | $24         | 159    |
| plan (Sonnet)   | $15   | $5     | $2         | $8          | 63     |
| verify (Sonnet) | $14   | $1     | $2         | $11         | 59     |

Build has about 70% of the tokens (264.9M of 381M), but they are cache reads at $0.20 per million.
Spec is the largest cost because every file it reads is written to cache at $8 per million.

The tasks that cost the most: AIDP-114 $27.95, AIDP-105 $22.60, AIDP-97 $22.47, AIDP-9 $20.62,
AIDP-5 $10.28.

## Findings

Savings are for the 18-day window.

| Finding                                                      | Evidence                                                                              | Saving or value                         | Task              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- | --------------------------------------- | ----------------- |
| A failing test command does not stop a run                   | 7 of 63 `test_command` events failed                                                  | A Verify pass means something           | AIDP-137          |
| Handoffs are cut blindly, the test output from the wrong end | `handoff.ts` `cut`; `test-command.ts` keeps the tail, the handoff then keeps the head | Correctness; about $5                   | AIDP-74, AIDP-119 |
| Spec runs on Opus at high effort, untested against Sonnet    | $113, of which $64 is cache writes; 33 of 60 specced tasks were redrafted             | About $50 if quality holds              | AIDP-148          |
| A Build session's context has no ceiling                     | Five phases reached 273–333K tokens and used 119M of 265M Build tokens                | About $15–25, and usage-limit headroom  | AIDP-149          |
| Every question help runs on Opus                             | 153 `suggest` helps, $32.56, 12 failed                                                | About $15                               | AIDP-150          |
| Nothing bounds a run's total spend                           | No task has `budget_usd`; the largest phase used 39.6M tokens                         | Bounds the tail                         | AIDP-79, AIDP-14  |
| The builder writes through Bash against its prompt           | At least 504 shell writes against 106 Edit and Write calls                            | Under $5; prompt and behaviour agree    | AIDP-151          |
| `list_tasks` and `read_task` return unbounded results        | 24K characters unfiltered; a description of 68K, a spec of 48K                        | Removes the cause of AIDP-123, AIDP-125 | AIDP-152          |
| The explorer subagent is never used                          | No `Agent` call in 63 Plan and 59 Verify phases                                       | Smaller prompts                         | AIDP-153          |
| The prompt prefix is not shared between processes            | Median first-message cache read is 0 for Build, Plan and Verify                       | Small; cause not found                  | AIDP-154          |

## What the figures say about each question

**The builder's tools.** Shell reads do not inflate context: a shell read adds about 2.7K tokens a
call (813 calls) and a `Read` 6.3K (27 calls), so adding Grep and Glob would save nothing. Shell
writes do not get past the guard, but are checked after the fact, by the PostToolUse hook and the
files gate (AIDP-30, done).

**The tail.** The five largest phases are first-attempt Builds of 101–145 messages whose context
grew about 2.3K tokens a message. None is a retry, and test runs are not the cause (0.9K tokens a
call). Only the largest, at 39.6M tokens, shows large results: one 258K-token cache rewrite on a
resume after more than an hour.

**Retries.** Each attempt is a fresh session with a handoff. Attempts 2 and 3 are 15 phases and
14.2M tokens, 5% of Build, with a median of 0.21M against 1.49M for attempt 1. Fresh is cheaper
than resuming a session that ended above 100K tokens of context.

**Handoff cuts.** Verify's first message has a median of 44.7K tokens, nearly all written to
cache: 2.59M of Verify's 2.77M cache writes. The proposal is to write the diff and the test output
to files in the run directory and hand over a summary, the failures, the exit code and the paths.

**Prompt caching.** The one-hour write rate is what is charged. It earns its cost in Build, Spec
and Plan, which have 58, 60 and 37 gaps of more than five minutes between messages. Verify and
Help have one such gap between them, so there it is a premium of about $13.

**Title and rephrase.** $0.31 in total; not worth a change.

**Wall-clock.** The setup command ran 293 times at a 9-second median, one hour in total. The test
command has a 106-second median, 2.5 hours in total. Long phases are the owner's waiting time:
Plan averages 168 minutes against a 10-minute median.

## Not verified

- Whether the runner is billed by token or by subscription.
- Tool result sizes, which are not stored. "Tokens added per call" is the difference between
  consecutive messages' contexts, so it includes the model's own output.
- Shell-write counts beyond a lower bound: `events.target` holds 200 characters of a command.
- What a cheaper model does to the quality of specs or suggestions.
- Whether Claude Code lets a caller choose the cache lifetime or compact earlier.
- Why six `log_step` calls each coincide with a context jump of about 76K tokens.
- The suite and the journeys, which were not run. AIDP-83 and AIDP-118 are known from their
  titles only.
