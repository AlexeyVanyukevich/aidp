/** A place in the code a spec cites: `path:line` or `path:start-end`, as written in backticks. */
export interface Citation {
  path: string
  start: number
  end: number
  text: string
}

export interface CitationFinding {
  citation: Citation
  problem: string
}

const HEADING = /^##\s+(.+?)\s*#*\s*$/
const READ = new Set(['context', 'requirements'])
const TICKED = /`([^`\n]+)`/g
const PLACE = /^([^:\s]+):(\d+)(?:-(\d+))?$/

/**
 * The cited places in `## Context` and `## Requirements`, once each, in order of first
 * appearance. A token that is not backtick-wrapped `path:line[-end]`, whose path has no `/` and
 * no dot-extension, or that sits in another section, is not a place. Pure.
 */
export function findCitations(markdown: string): Citation[] {
  const found = new Map<string, Citation>()
  let reading = false
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = HEADING.exec(line.trimEnd())
    if (heading?.[1] !== undefined) {
      reading = READ.has(heading[1].toLowerCase())
      continue
    }
    if (!reading) continue
    for (const match of line.matchAll(TICKED)) {
      const token = match[1] ?? ''
      const parts = PLACE.exec(token)
      const path = parts?.[1]
      if (path === undefined || !(path.includes('/') || /\.[A-Za-z0-9]+$/.test(path))) continue
      if (found.has(token)) continue
      const start = Number(parts?.[2])
      const end = parts?.[3] === undefined ? start : Number(parts[3])
      found.set(token, { path, start, end, text: token })
    }
  }
  return [...found.values()]
}

/** The number of lines in `text`, not counting the empty piece after a final newline. */
export function lineCountOf(text: string): number {
  if (text === '') return 0
  const pieces = text.split(/\r\n|\r|\n/)
  return text.endsWith('\n') || text.endsWith('\r') ? pieces.length - 1 : pieces.length
}

/**
 * What does not hold among `places`. `lookup` gives a file's line count, or null when the file is
 * not there. Pure.
 */
export function citationFindings(
  places: Citation[],
  lookup: (path: string) => number | null,
): CitationFinding[] {
  const findings: CitationFinding[] = []
  for (const citation of places) {
    const lines = lookup(citation.path)
    if (lines === null) {
      findings.push({ citation, problem: 'no such file' })
      continue
    }
    const { start, end } = citation
    if (start === 0 || start > lines || end > lines || end < start)
      findings.push({
        citation,
        problem: `line out of range; the file has ${lines} line${lines === 1 ? '' : 's'}`,
      })
  }
  return findings
}
