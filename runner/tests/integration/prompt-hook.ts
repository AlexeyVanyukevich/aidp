import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { projectShell } from '@board/platform'

/** The repository's root, which Claude Code gives a hook as `CLAUDE_PROJECT_DIR`. */
export const ROOT = resolve(import.meta.dirname, '../../..')

interface Settings {
  hooks: { UserPromptSubmit: { hooks: { command: string }[] }[] }
}

/**
 * Runs the `UserPromptSubmit` hook as Claude Code does: the command written in
 * `.claude/settings.json`, through `sh` on macOS and Ubuntu and Git Bash on Windows, with
 * `CLAUDE_PROJECT_DIR` set and outside a board run. It names no hook file, so a base run that
 * puts back the base's settings and hooks runs the base's hook.
 */
export function runPromptHook(prompt: string): SpawnSyncReturns<string> {
  const settings = JSON.parse(readFileSync(join(ROOT, '.claude/settings.json'), 'utf8')) as Settings
  const command = settings.hooks.UserPromptSubmit[0]?.hooks[0]?.command
  if (command === undefined) throw new Error('.claude/settings.json has no UserPromptSubmit hook')
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: ROOT }
  delete env['BOARD_RUN_ID']
  return spawnSync(projectShell({ platform: process.platform, env }), ['-c', command], {
    input: JSON.stringify({ prompt }),
    env,
    encoding: 'utf8',
  })
}
