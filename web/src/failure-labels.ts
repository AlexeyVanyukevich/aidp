import type { FailureCause } from './types'

/** A short label for each cause: the tile's badge and the Timeline's rows say it, not a sentence. */
export const FAILURE_LABELS: Record<FailureCause, string> = {
  phase_failed: 'Phase failed',
  verify_failed: 'Verify failed',
  attempt_limit: 'Attempt limit',
  no_commit: 'No commit',
  no_change: 'No change',
  test_command: 'Test command',
  files_gate: 'Files gate',
  base_conflict: 'Base conflict',
  build_stopped: 'Build stopped',
  git_step: 'Git step',
  start_failed: 'Process did not start',
  board_refused: 'Board refused',
  worktree_gone: 'Worktree gone',
  pr_closed: 'Pull request closed',
  cancelled: 'Cancelled',
  runner_lost: 'Runner lost',
  runner_removed: 'Runner removed',
  member_removed: 'Member removed',
  other: 'Other',
}
