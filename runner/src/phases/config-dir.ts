import { posix, win32 } from 'node:path'

/**
 * Claude Code's configuration directory: `CLAUDE_CONFIG_DIR` when set and not empty, otherwise
 * `.claude` under the home directory. Absolute, without a trailing separator, by the rules of the
 * platform it is for. The settings rule and the guard both read it here, so they cannot disagree.
 */
export function configDir(
  env: { CLAUDE_CONFIG_DIR?: string | undefined },
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix
  const set = env.CLAUDE_CONFIG_DIR
  return path.resolve(set !== undefined && set !== '' ? set : path.join(home, '.claude'))
}

/**
 * An absolute path as Claude Code's permission rules match it: as it is on macOS and Ubuntu, and
 * on Windows in POSIX form with a lowercase drive, `C:\Users\u` as `/c/Users/u`.
 */
export function rulePath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path
  const drive = /^([a-z]):[\\/]?/i.exec(path)
  const rest = path.slice(drive?.[0].length ?? 0).replaceAll('\\', '/')
  return drive === null ? `/${rest.replace(/^\/+/, '')}` : `/${drive[1]!.toLowerCase()}/${rest}`
}
