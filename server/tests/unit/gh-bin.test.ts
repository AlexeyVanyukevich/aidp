import { describe, expect, it } from 'vitest'
import type { FileKind } from '@board/platform'
import { resolveGhBin } from '../../src/modules/runs/gh-bin.js'

const disk =
  (...files: string[]) =>
  (file: string): FileKind | null =>
    files.some((f) => f.toLowerCase() === file.toLowerCase()) ? 'file' : null

interface Row {
  name: string
  bin: string
  env: NodeJS.ProcessEnv
  files: string[]
  /** The program the server will start. */
  starts: string
  /** Whether that program resolved. */
  finds: boolean
  /** Text the one warning line holds, or null when there is none. */
  warns: string | null
}
const ROWS: Row[] = [
  {
    name: 'a bare gh found on PATH',
    bin: 'gh',
    env: { PATH: 'C:\\Windows;C:\\Program Files\\GitHub CLI' },
    files: ['C:\\Program Files\\GitHub CLI\\gh.exe'],
    starts: 'C:\\Program Files\\GitHub CLI\\gh.exe',
    finds: true,
    warns: null,
  },
  {
    name: 'an absolute gh.exe',
    bin: 'D:\\tools\\gh.exe',
    env: { PATH: '' },
    files: ['D:\\tools\\gh.exe'],
    starts: 'D:\\tools\\gh.exe',
    finds: true,
    warns: null,
  },
  {
    name: 'AC11: a GH_BIN that resolves to nothing',
    bin: 'D:\\nope\\gh.exe',
    env: { PATH: '' },
    files: [],
    starts: 'D:\\nope\\gh.exe',
    finds: false,
    warns: 'GH_BIN=D:\\nope\\gh.exe: does not exist',
  },
  {
    name: "AC11: gh not on the server's PATH",
    bin: 'gh',
    env: { PATH: 'C:\\Windows' },
    files: [],
    starts: 'gh',
    finds: false,
    warns: "not found on the server's PATH",
  },
]

describe('resolveGhBin', () => {
  it.each(ROWS)('$name', ({ bin, env, files, starts, finds, warns }) => {
    const lines: string[] = []
    const found = resolveGhBin(bin, {
      platform: 'win32',
      env,
      stat: disk(...files),
      warn: (line) => lines.push(line),
    })
    expect(found).toEqual({ bin: starts, found: finds })
    if (warns === null) expect(lines).toEqual([])
    else {
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(warns)
      expect(lines[0]).not.toContain("runner's")
      expect(lines[0]).not.toContain('cannot be read')
    }
  })
})
