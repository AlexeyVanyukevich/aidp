import { describe, expect, it } from 'vitest'
import { isLeftoverClaude } from '../../src/phases/process.js'

// AC7: the process a pid file names is ended only when it is the Claude Code that file recorded.
const WRITTEN = new Date('2026-12-01T13:31:10Z')
const before = (ms: number) => new Date(WRITTEN.getTime() - ms)

interface Row {
  name: string
  platform: NodeJS.Platform
  claudeBin: string
  described: { command: string; startedAt: Date } | null
  ends: boolean
}
const ROWS: Row[] = [
  {
    name: 'Windows: claude.exe started 1 s before its pid file',
    platform: 'win32',
    claudeBin: 'C:\\Tools\\Claude.exe',
    described: { command: 'claude.exe', startedAt: before(1_000) },
    ends: true,
  },
  {
    name: 'Windows: another program at that pid',
    platform: 'win32',
    claudeBin: 'C:\\Tools\\Claude.exe',
    described: { command: 'notepad.exe', startedAt: before(1_000) },
    ends: false,
  },
  {
    name: 'Windows: started after its pid file was written (a pid reused since)',
    platform: 'win32',
    claudeBin: 'C:\\Tools\\Claude.exe',
    described: { command: 'claude.exe', startedAt: new Date(WRITTEN.getTime() + 5_000) },
    ends: false,
  },
  {
    name: 'Windows: started 61 s before its pid file (the owner’s own Claude Code)',
    platform: 'win32',
    claudeBin: 'C:\\Tools\\Claude.exe',
    described: { command: 'claude.exe', startedAt: before(61_000) },
    ends: false,
  },
  {
    name: 'Windows: no such process',
    platform: 'win32',
    claudeBin: 'C:\\Tools\\Claude.exe',
    described: null,
    ends: false,
  },
  {
    name: 'Ubuntu: node running claude, as today',
    platform: 'linux',
    claudeBin: '/usr/local/bin/claude',
    described: {
      command: '/usr/bin/node -e setTimeout(() => {}, 30000) claude',
      startedAt: before(500),
    },
    ends: true,
  },
  {
    name: 'Ubuntu: sleep at that pid',
    platform: 'linux',
    claudeBin: '/usr/local/bin/claude',
    described: { command: 'sleep 30', startedAt: before(500) },
    ends: false,
  },
  {
    name: 'macOS: claude started 2 s before its pid file',
    platform: 'darwin',
    claudeBin: '/Users/u/.local/bin/claude',
    described: {
      command: '/Users/u/.local/bin/claude -p --input-format stream-json',
      startedAt: before(2_000),
    },
    ends: true,
  },
  {
    name: 'macOS: case matters off Windows',
    platform: 'darwin',
    claudeBin: '/Users/u/.local/bin/claude',
    described: { command: '/Users/u/.local/bin/CLAUDE -p', startedAt: before(2_000) },
    ends: false,
  },
  {
    name: 'Ubuntu: started more than 60 s before its pid file',
    platform: 'linux',
    claudeBin: '/usr/local/bin/claude',
    described: { command: '/usr/local/bin/claude -p', startedAt: before(60_001) },
    ends: false,
  },
]

describe('isLeftoverClaude', () => {
  it.each(ROWS)('$name: ended $ends', ({ platform, claudeBin, described, ends }) => {
    expect(isLeftoverClaude({ platform, claudeBin, described, pidFileWrittenAt: WRITTEN })).toBe(
      ends,
    )
  })
})
