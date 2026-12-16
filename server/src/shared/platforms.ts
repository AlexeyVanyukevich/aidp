import { Type } from 'typebox'

/** The platforms a task can be specific to, in the order they are stored, returned and shown. */
export const PLATFORMS = ['windows', 'macos', 'ubuntu'] as const
export type Platform = (typeof PLATFORMS)[number]

export const PlatformList = Type.Array(Type.Union(PLATFORMS.map((value) => Type.Literal(value))))

/** Without duplicates, in the order of `PLATFORMS`. */
export function normalisePlatforms(given: readonly Platform[]): Platform[] {
  return PLATFORMS.filter((value) => given.includes(value))
}

export type HostOs = 'windows' | 'macos' | 'linux'

/** The board's own machine, from its Node platform; null for one the board has no name for. */
export function hostOs(platform: NodeJS.Platform): HostOs | null {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  if (platform === 'linux') return 'linux'
  return null
}
