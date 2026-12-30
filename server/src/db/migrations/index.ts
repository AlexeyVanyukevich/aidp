import type { Migration } from 'kysely/migration'
import * as initial from './001_initial.js'
import * as pauseAndResume from './002_pause_and_resume.js'
import * as draftedSpecs from './003_drafted_specs.js'
import * as setupCommand from './004_setup_command.js'
import * as planKeptFrom from './005_plan_kept_from.js'
import * as projectLinks from './006_project_links.js'
import * as projectTestCommands from './007_project_test_commands.js'
import * as titleRuns from './008_title_runs.js'
import * as helps from './009_helps.js'
import * as rephrase from './010_rephrase.js'
import * as decisionHelps from './011_decision_helps.js'
import * as proposals from './012_proposals.js'
import * as pullRequestReview from './013_pull_request_review.js'
import * as batchSuggest from './014_batch_suggest.js'
import * as reviewShape from './015_review_shape.js'
import * as approvalNote from './016_approval_note.js'
import * as buildReports from './017_build_reports.js'
import * as runsContinuesRun from './018_runs_continues_run.js'
import * as proposalsKind from './019_proposals_kind.js'
import * as platforms from './020_platforms.js'
import * as users from './021_users.js'
import * as repoKept from './022_repo_kept.js'
import * as ideas from './023_ideas.js'
import * as start from './024_start.js'
import * as githubToken from './025_github_token.js'
import * as runFailures from './026_run_failures.js'
import * as cacheWrite5m from './027_cache_write_5m.js'
import * as invitations from './028_invitations.js'
import * as pullResults from './029_pull_results.js'
import * as userIdentities from './030_user_identities.js'
import * as specPrototypes from './031_spec_prototypes.js'
import * as projectRuns from './032_project_runs.js'
import * as mockups from './033_mockups.js'
import * as runners from './034_runners.js'
import * as projectPaths from './035_project_paths.js'
import * as runnerSightings from './036_runner_sightings.js'
import * as boardSettings from './037_board_settings.js'
import * as claudeAccounts from './038_claude_accounts.js'
import * as projectLessons from './039_project_lessons.js'

/**
 * Listed rather than discovered from disk: a file provider imports at runtime, which fails
 * wherever TypeScript cannot be loaded directly, such as Vitest's global setup. Keys are the
 * names Kysely records; they apply in lexicographic order, so keep the numeric prefix.
 */
export const migrations: Record<string, Migration> = {
  '001_initial': initial,
  '002_pause_and_resume': pauseAndResume,
  '003_drafted_specs': draftedSpecs,
  '004_setup_command': setupCommand,
  '005_plan_kept_from': planKeptFrom,
  '006_project_links': projectLinks,
  '007_project_test_commands': projectTestCommands,
  '008_title_runs': titleRuns,
  '009_helps': helps,
  '010_rephrase': rephrase,
  '011_decision_helps': decisionHelps,
  '012_proposals': proposals,
  '013_pull_request_review': pullRequestReview,
  '014_batch_suggest': batchSuggest,
  '015_review_shape': reviewShape,
  '016_approval_note': approvalNote,
  '017_build_reports': buildReports,
  '018_runs_continues_run': runsContinuesRun,
  '019_proposals_kind': proposalsKind,
  '020_platforms': platforms,
  '021_users': users,
  '022_repo_kept': repoKept,
  '023_ideas': ideas,
  '024_start': start,
  '025_github_token': githubToken,
  '026_run_failures': runFailures,
  '027_cache_write_5m': cacheWrite5m,
  '028_invitations': invitations,
  '029_pull_results': pullResults,
  '030_user_identities': userIdentities,
  '031_spec_prototypes': specPrototypes,
  '032_project_runs': projectRuns,
  '033_mockups': mockups,
  '034_runners': runners,
  '035_project_paths': projectPaths,
  '036_runner_sightings': runnerSightings,
  '037_board_settings': boardSettings,
  '038_claude_accounts': claudeAccounts,
  '039_project_lessons': projectLessons,
}
