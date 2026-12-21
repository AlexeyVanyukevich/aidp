import type { LintFinding, ParsedSpec } from './spec-parser.js'

/**
 * A lint finding in the Spec tab's words (`web/src/card/lint.ts`), for the spec-writer, which
 * reads what the owner reads. The web app keeps its own copy: it owns its words. Pure.
 */
export function lintText(finding: LintFinding): string {
  switch (finding.code) {
    case 'no_requirements':
      return 'The spec has no requirements.'
    case 'requirement_without_id':
      return `This requirement needs an id like R3: “${finding.text ?? ''}”.`
    case 'criterion_without_id':
      return `This criterion needs an id like AC3: “${finding.text ?? ''}”.`
    case 'criterion_without_requirement':
      return `${finding.id ?? ''} names no requirement.`
    case 'requirement_without_criterion':
      return `${finding.id ?? ''} has no acceptance criterion.`
    case 'unknown_requirement':
      return `${finding.id ?? ''} names ${finding.text ?? ''}, which is not a requirement.`
    case 'duplicate_id':
      return `${finding.id ?? ''} is used twice.`
    case 'unknown_marker':
      return `${finding.id ?? ''} has “${finding.text ?? ''}” in its parentheses, which is neither a requirement id nor owner.`
    case 'prose_in_list':
      return `Under ${finding.section ?? ''} every line must be an item or indented under one: “${finding.text ?? ''}”.`
    case 'no_project_commands':
      return 'The spec needs a ## Project commands section.'
    case 'commands_setup_missing':
      return 'Project commands needs one Setup item: “- Setup: `command`” or “- Setup: none”.'
    case 'commands_setup_repeated':
      return 'Project commands has more than one Setup item.'
    case 'commands_no_test':
      return 'Project commands needs at least one Test item: “- Test name (default): `command`”.'
    case 'commands_no_default':
      return 'Project commands needs one test command marked (default).'
    case 'commands_two_defaults':
      return 'Project commands marks more than one test command (default).'
    case 'commands_repeated_name':
      return `Project commands names “${finding.text ?? ''}” twice.`
    case 'commands_long_name':
      return `A test command’s name is 1 to 40 characters: “${finding.text ?? ''}”.`
    case 'commands_bad_command':
      return `A command is 1 to 500 characters and not blank: “${finding.text ?? ''}”.`
    case 'commands_unknown_item':
      return `Project commands holds only Setup and Test items, each command in backticks: “${finding.text ?? ''}”.`
  }
}

/** What `save_spec` answers (slice 3 spec, §7): the version, and what stands in its way. */
export function lintReply(version: number, parsed: ParsedSpec): string {
  if (parsed.approvable) return `Saved v${version}. Lint: clean.`
  return [
    `Saved v${version}. It cannot be approved yet:`,
    ...parsed.findings.map((finding) => `- ${lintText(finding)}`),
    ...parsed.openQuestions.map((question) => `- Open question: ${question}`),
    'Fix these and save again.',
  ].join('\n')
}
