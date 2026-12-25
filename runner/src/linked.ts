import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LinkedProject } from './contract.js'
import type { Git } from './git.js'
import {
  deleteDirectory,
  removeCheckout,
  type LogContext,
  type RemovalCaller,
} from './worktree-log.js'

/** One linked project's read-only checkout, as `linked.json` lists it. */
export interface LinkedCheckout extends LinkedProject {
  /** Where the checkout is: outside the run's worktree, so its status and diff never show it. */
  path: string
}

export const LINKED_FILE = 'linked.json'

type CheckoutGit = Pick<
  Git,
  'prepareDetachedWorktree' | 'removeWorktree' | 'pruneWorktrees' | 'ensureClone'
>

/** What `linked.json` says; empty when the run has no links or has not got to `prepare`. */
export function readLinked(runDir: string): LinkedCheckout[] {
  try {
    return JSON.parse(readFileSync(join(runDir, LINKED_FILE), 'utf8')) as LinkedCheckout[]
  } catch {
    return []
  }
}

/**
 * The guard's reader: a missing file is `[]`, but a present one that is not a list of checkouts
 * throws, because a guard that cannot see the links cannot check against them.
 */
export function readLinkedStrict(runDir: string): LinkedCheckout[] {
  const file = join(runDir, LINKED_FILE)
  if (!existsSync(file)) return []
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(
      `${LINKED_FILE} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `${LINKED_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const sound = (item: unknown): boolean =>
    typeof item === 'object' &&
    item !== null &&
    ['key', 'repo_path', 'path'].every(
      (field) => typeof (item as Record<string, unknown>)[field] === 'string',
    )
  if (!Array.isArray(value) || !value.every(sound))
    throw new Error(`${LINKED_FILE} is not a list of checkouts with a key, repo_path and path`)
  return value as LinkedCheckout[]
}

function writeLinked(runDir: string, checkouts: LinkedCheckout[]): void {
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, LINKED_FILE), JSON.stringify(checkouts))
}

/**
 * A detached worktree of each linked project's `origin/<base>`, never of the owner's own branch.
 * `linked.json` grows as each checkout is made, so a failure partway leaves a list that
 * `removeLinked` can still clear.
 */
export async function prepareLinked(
  git: CheckoutGit,
  links: LinkedProject[],
  dir: string,
  runDir: string,
  ctx: LogContext,
): Promise<void> {
  await removeLinked(git, dir, runDir, ctx, 'linked_prepare')
  if (links.length === 0) return
  const made: LinkedCheckout[] = []
  writeLinked(runDir, made)
  for (const link of links) {
    const path = join(dir, link.key)
    mkdirSync(dir, { recursive: true })
    // Listed before it is made: a worktree add that fails after creating the directory is
    // still cleared at the run's end.
    made.push({ ...link, path })
    writeLinked(runDir, made)
    await git.ensureClone(link)
    await git.prepareDetachedWorktree(link.repo_path, link.base_branch, path)
  }
}

/** A resumed run's checkouts that are gone from disk are made again, from the base's tip. */
export async function restoreLinked(git: CheckoutGit, runDir: string): Promise<void> {
  for (const checkout of readLinked(runDir)) {
    if (existsSync(checkout.path)) continue
    await git.ensureClone(checkout)
    await git.pruneWorktrees(checkout.repo_path)
    await git.prepareDetachedWorktree(checkout.repo_path, checkout.base_branch, checkout.path)
  }
}

/**
 * Removes every checkout `linked.json` lists, then the directory that held them, each through
 * the path guard and into the removal log under `caller`.
 */
export async function removeLinked(
  git: CheckoutGit,
  dir: string,
  runDir: string,
  ctx: LogContext,
  caller: RemovalCaller,
): Promise<void> {
  for (const checkout of readLinked(runDir)) {
    await removeCheckout(ctx, git, checkout.repo_path, caller, checkout.path)
    await git.pruneWorktrees(checkout.repo_path).catch(() => undefined)
  }
  await deleteDirectory(ctx, caller, dir)
  rmSync(join(runDir, LINKED_FILE), { force: true })
}

/** The checkouts as a handoff lists them. */
export function linkedForHandoff(runDir: string) {
  return readLinked(runDir).map((c) => ({
    key: c.key,
    name: c.name,
    github_repo: c.github_repo,
    base_branch: c.base_branch,
    path: c.path,
    note: c.note,
  }))
}

/**
 * The checkouts as a run's container has them: each under `dir` by its project's key. The file
 * keeps the runner's own paths, which the runner and a help read.
 */
export function linkedInContainer<T extends { key: string; path: string }>(
  listed: T[],
  dir: string,
): T[] {
  return listed.map((checkout) => ({ ...checkout, path: `${dir}/${checkout.key}` }))
}
