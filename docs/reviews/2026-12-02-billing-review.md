# Review: paying for the runner's model use

**Status:** a dated review, written on 2026-12-02 outside a session in this repository, and not
revised afterwards except to record what its verification found. **Its findings are unverified.**
A session in this repository checks each one against the code, `docs/architecture.md` and the
board, files what holds as an AIDP task, and records the task's key, or what was wrong, in the
last column of the findings table. `docs/architecture.md` is authoritative for what the board
does; the board holds what is wrong.

The question: should the runner keep being billed by token (an API key), or run on a Claude
subscription, or on another provider?

## Spend at list price

From `phases.reported_cost` in a dump of the board taken on 2026-11-26 (`board.dump`, untracked):
1,115 phases between 2026-10-26 and 2026-11-26, **$560.01** at list price. That is the cost if
the runner is billed by token; it is notional if the runner is signed in to a subscription.

| Week of    | Spend                            |
| ---------- | -------------------------------- |
| 2026-10-26 | $78.59                           |
| 2026-11-02 | $58.11                           |
| 2026-11-09 | $178.56                          |
| 2026-11-16 | $161.05                          |
| 2026-11-23 | $83.70 (Monday to Thursday only) |

| Phase  | To 2026-11-13 | 2026-11-14 to 2026-11-26 | Total   |
| ------ | ------------- | ------------------------ | ------- |
| spec   | $121.86       | $75.56                   | $197.42 |
| build  | $93.48        | $85.33                   | $178.81 |
| help   | $53.10        | $72.90                   | $126.00 |
| verify | $14.79        | $17.88                   | $32.67  |
| plan   | $14.05        | $10.76                   | $24.81  |

By model: Opus $323.42 (58%), Sonnet $236.32, Haiku $0.27. The busiest day cost $50.78
(2026-11-13); the most spent in any five hours, counting each phase at its start, was $25.73.

At this rate, billing by token costs about **$500–750 a month**, rising with the number of tasks.

Phase durations in `phases` include the time a run waits for the owner (medians: spec 6 min, plan
6 min, build 5 min; means 61, 106 and 25 min), so wall-clock length says little about how fast a
subscription's limits would be used.

## What the options are, as of 2026-12-02

From Anthropic's help center, pricing page and Claude Code documentation:

- **Billing by token (API key).** List price, no usage ceiling, and `reported_cost` is what is
  billed. If `ANTHROPIC_API_KEY` is set, Claude Code uses it instead of a signed-in subscription.
- **Max, $100 a month.** Five times Pro's usage in every five hours and every week. Has the
  five-hour window.
- **Ultra, $200 a month** (formerly Max 20x). Ten times Pro's weekly usage; verified accounts have
  no five-hour limit. Includes $200 a month of API credits, which `claude -p` can use only with an
  API key from the Claude Console organization linked to the plan.
- **`claude -p` on a subscription** draws from the subscription's limits. A separate monthly Agent
  SDK credit, announced for 2026-06-15, was paused; it may return.
- **Terms.** Signing in to the unmodified Claude Code binary with one's own subscription is
  allowed; advertised limits assume ordinary, individual use. A product that serves other people
  must use API keys, never the owner's subscription.
- **`--bare`** is the recommended mode for `-p` and is to become its default in a future release.
  Bare mode skips OAuth and keychain reads: authentication must come from `ANTHROPIC_API_KEY` or an
  `apiKeyHelper`.
- **Another provider.** Claude Code can be pointed at an Anthropic-compatible endpoint with
  `ANTHROPIC_BASE_URL` and a token, with the `opus`, `sonnet` and `haiku` aliases mapped by
  `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`. GLM's coding plan offers such an endpoint.

Neither Anthropic page states limits in tokens, so whether about $130 of list-price use a week
fits Ultra's weekly limit can only be measured.

## Proposal

Run the board on Ultra for two weeks while watching `/usage`, keeping an API key as the fallback
for when a limit is reached. Findings 1 to 3 below come first: without them a reached limit fails
runs, and nothing shows which way a phase was billed. Whatever the billing, the spend findings of
the 2026-11-13 review (AIDP-148, AIDP-149, AIDP-150) lower both the bill and the use of limits.

## Findings

| #   | Finding                                                                 | Evidence                                                                                                                                                                      | What to check                                                                                                                                                        | Task             |
| --- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| 1   | A reached usage limit is not handled                                    | No match for `rate.?limit`, `usage limit` or `billing` in `runner/src` or `server/src` outside tests. Claude Code's error categories include `rate_limit` and `billing_error` | What a phase does today when `claude` ends on a usage limit; whether it should block with a reason and resume after the reset, or retry on an API key                | AIDP-14          |
| 2   | Which credential a phase uses is invisible                              | `child-env.ts` passes the runner's whole environment, `ANTHROPIC_API_KEY` included, to `claude`; a set key overrides the subscription                                         | Whether the runner's environment can carry the key by accident; whether the stream's init event names the credential's source, so each phase can record it           | AIDP-186         |
| 3   | The Cost tab cannot say whether its dollars were billed                 | The 2026-11-13 review lists "whether the runner is billed by token or by subscription" as not verified                                                                        | Whether a phase or run should record its billing mode, so the Cost tab says "billed" or "notional"                                                                   | AIDP-186         |
| 4   | A future Claude Code may stop the runner using a subscription           | `claude-args.ts` passes `-p` without `--bare`; the documentation says `--bare` will become `-p`'s default and skips OAuth                                                     | How the runner would opt out of bare mode, or whether it should move to an API key or `apiKeyHelper`; whether the runner should pin or check the Claude Code version | AIDP-280         |
| 5   | Help has become the third-largest cost                                  | Help cost $53.10 to 2026-11-13 and $72.90 in the 13 days after; every help runs on Opus                                                                                       | Whether AIDP-150 should move up the Backlog                                                                                                                          | AIDP-150         |
| 6   | Another provider is reachable without code changes, but its cost is not | `agents.ts` names models by alias; `prices` is keyed by the model id in `reported_cost`                                                                                       | What model id and cost Claude Code reports when routed elsewhere; whether a per-project provider setting is worth a task, or is the owner's decision only            | owner's decision |

Finding 6 may end as a note for the owner rather than a task.
