/** Where every run's container has what is the run's: the same in each. */
export const IN_CONTAINER = {
  worktree: '/board/worktree',
  linked: '/board/linked',
  runDir: '/board/run',
  claude: '/board/claude',
  runner: '/board/runner',
  platform: '/board/platform',
  docker: '/var/lib/docker',
  home: '/home/node',
} as const

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `text` with each path of the runner's machine replaced by its path in the container, in either
 * spelling of the separators, whatever lies below it included. The longest path goes first, so
 * `<worktree>-linked` is not read as the worktree.
 */
export function translatePaths(text: string, map: readonly (readonly [string, string])[]): string {
  let result = text
  for (const [host, inside] of [...map].sort((a, b) => b[0].length - a[0].length)) {
    const spelled = host.split(/[\\/]/).map(escaped).join('[\\\\/]')
    result = result.replace(
      new RegExp(`${spelled}((?:[\\\\/][^\\\\/\\s"'<>\`,)]+)*)`, 'g'),
      (_, rest: string) => `${inside}${rest.replaceAll('\\', '/')}`,
    )
  }
  return result
}
