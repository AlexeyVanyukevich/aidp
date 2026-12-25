// The container suite's global setup: asks the gate, builds the suite's images once, and removes
// everything the suite labelled, whether its tests passed or not.
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'
import { dockerEngine, type ContainerEngine } from '../../../src/container/engine.js'
import { ensureDefaultImage } from '../../../src/container/image.js'
import { containerGate } from './gate.js'

export interface Suite {
  /** The value of the `board.suite` label on all this suite makes. */
  id: string
  /** The default image, under a tag of the suite's own. */
  defaultTag: string
  /** Built on the default, with a stand-in for `claude`. */
  standInTag: string
  /** Built on an outdated default, by its label. */
  outdatedTag: string
  /** Not built on any default. */
  unrelatedTag: string
}

declare module 'vitest' {
  export interface ProvidedContext {
    /** Null when the suite is skipped. */
    containers: Suite | null
  }
}

export const SUITE_LABEL = 'board.suite'

async function docker(engine: ContainerEngine, args: string[]): Promise<string> {
  const result = await engine.run(args, { timeoutMs: 30 * 60_000 })
  if (result.code !== 0) throw new Error(`docker ${args[0]} failed:\n${result.stderr}`)
  return result.stdout
}

/** Builds `tag` from a Dockerfile and the files it copies. */
async function build(
  engine: ContainerEngine,
  suite: Suite,
  tag: string,
  dockerfile: string,
  files: string[] = [],
): Promise<void> {
  const context = mkdtempSync(join(tmpdir(), 'suite-image-'))
  try {
    writeFileSync(join(context, 'Dockerfile'), dockerfile)
    for (const file of files) copyFileSync(join(import.meta.dirname, file), join(context, file))
    await docker(engine, ['build', '-t', tag, '--label', `${SUITE_LABEL}=${suite.id}`, context])
  } finally {
    rmSync(context, { recursive: true, force: true })
  }
}

/** Removes what carries this suite's label: containers first, then volumes and images. */
async function sweep(engine: ContainerEngine, id: string): Promise<void> {
  const filter = `label=${SUITE_LABEL}=${id}`
  const listed = async (args: string[]) =>
    (await docker(engine, [...args, '-q', '--filter', filter])).split(/\s+/).filter(Boolean)
  for (const container of await listed(['ps', '-a']))
    await docker(engine, ['rm', '-f', '-v', container])
  for (const volume of await listed(['volume', 'ls']))
    await docker(engine, ['volume', 'rm', volume])
  const images = [...new Set(await listed(['image', 'ls']))]
  if (images.length > 0) await docker(engine, ['image', 'rm', '-f', ...images])
}

export async function setup(project: TestProject): Promise<() => Promise<void>> {
  const engine = dockerEngine()
  const gate = containerGate(
    await engine.run(['version', '--format', '{{.Server.Os}}']),
    process.platform,
    process.env.CI,
  )
  if (gate.action !== 'run') {
    const said = `The container suite is skipped: ${gate.reason}.`
    if (gate.action === 'fail') throw new Error(`${said} Ubuntu CI must run it.`)
    console.log(said)
    project.provide('containers', null)
    return async () => undefined
  }
  console.log('The container suite runs: a Linux container engine answers.')
  const id = randomBytes(4).toString('hex')
  const suite: Suite = {
    id,
    defaultTag: `aidp-suite-default-${id}`,
    standInTag: `aidp-suite-stand-in-${id}`,
    outdatedTag: `aidp-suite-outdated-${id}`,
    unrelatedTag: `aidp-suite-unrelated-${id}`,
  }
  try {
    await ensureDefaultImage(engine, { tag: suite.defaultTag, labels: { [SUITE_LABEL]: id } })
    await build(
      engine,
      suite,
      suite.standInTag,
      [
        `FROM ${suite.defaultTag}`,
        'USER root',
        'COPY stand-in-claude.ts /usr/local/lib/stand-in-claude.ts',
        `RUN rm -f /usr/local/bin/claude && printf '#!/bin/sh\\nexec node /usr/local/lib/stand-in-claude.ts "$@"\\n' > /usr/local/bin/claude && chmod 755 /usr/local/bin/claude`,
        'USER node',
        '',
      ].join('\n'),
      ['stand-in-claude.ts'],
    )
    await build(
      engine,
      suite,
      suite.outdatedTag,
      `FROM ${suite.defaultTag}\nLABEL board.image=outdated\n`,
    )
    await build(engine, suite, suite.unrelatedTag, 'FROM scratch\nLABEL made.by=suite\n')
  } catch (error) {
    await sweep(engine, id)
    throw error
  }
  project.provide('containers', suite)
  return () => sweep(engine, id)
}
