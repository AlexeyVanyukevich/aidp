/**
 * A hosted board knows no path of this machine: its claims name every repository `null`, and the
 * runner puts its own clone there, `<home>/repos/<KEY>`, once, as the claim arrives. Everything
 * after reads a path, `linked.json` and the guard included.
 */
import { join } from 'node:path'
import type { Claimed, HelpWork, IdeasWork, LinkedProject, MockupWork, Work } from './contract.js'

const cloneAt = (home: string, key: string) => join(home, 'repos', key)

function own<T extends { repo_path: string | null; repo_kept?: boolean }>(
  home: string,
  key: string,
  project: T,
) {
  return project.repo_path === null
    ? { ...project, repo_path: cloneAt(home, key), repo_kept: true }
    : (project as T & { repo_path: string })
}

const ownLinks = (home: string, links: Claimed<LinkedProject>[]): LinkedProject[] =>
  links.map((link) => own(home, link.key, link))

export function withOwnClones(work: Claimed<Work>, home: string): Work {
  if (work.kind === 'cleanup') {
    const { repo_path, project_key } = work.run
    if (repo_path !== null) return work as Work
    if (project_key === undefined) throw new Error('a cleanup names neither a path nor a project')
    return { ...work, run: { ...work.run, repo_path: cloneAt(home, project_key) } } as Work
  }
  const { project, links } = work.run
  return {
    ...work,
    run: {
      ...work.run,
      project: own(home, project.key, project),
      ...(links === undefined ? {} : { links: ownLinks(home, links) }),
    },
  } as Work
}

export function helpWithOwnClones(help: Claimed<HelpWork>, home: string): HelpWork {
  const work = help.decision_work
  if (work === undefined || work === null) return help as HelpWork
  const key = help.run.project?.key
  if (work.repo_path === null && key === undefined)
    throw new Error('a help names neither a path nor a project')
  return {
    ...help,
    decision_work: { ...own(home, key ?? '', work), links: ownLinks(home, work.links) },
  } as HelpWork
}

export function ideasWithOwnClones(ideas: Claimed<IdeasWork>, home: string): IdeasWork {
  return {
    ...ideas,
    project: own(home, ideas.project.key, ideas.project),
    links: ownLinks(home, ideas.links),
  } as IdeasWork
}

export function mockupWithOwnClones(mockup: Claimed<MockupWork>, home: string): MockupWork {
  return {
    ...mockup,
    project: own(home, mockup.project.key, mockup.project),
    links: ownLinks(home, mockup.links),
  } as MockupWork
}
