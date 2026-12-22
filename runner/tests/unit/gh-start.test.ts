import { describe, expect, it } from 'vitest'
import { ConfigurationError, type FileKind } from '@board/platform'
import { ghForRunner } from '../../src/daemon.js'

// The runner's start decision about the GitHub CLI (AIDP-298), on Windows' rules over an injected
// file system so that no row depends on the machine's own PATH, which has a gh on CI's runners.
const FILES: Record<string, FileKind> = {
  'c:\\tools\\gh.exe': 'file',
  'c:\\npm\\gh.cmd': 'file',
}
const stat = (file: string): FileKind | null => FILES[file.toLowerCase()] ?? null
const where = (path: string) => ({ platform: 'win32' as const, env: { PATH: path }, stat })

const LINE =
  "board-cli: gh not found on the runner's PATH: pull requests need a github.com git credential or BOARD_GITHUB_TOKEN"

interface Row {
  name: string
  /** GH_BIN as the config keeps it: null when unset or empty. */
  ghBin: string | null
  path: string
  /** The program found and the line printed, or the refusal's text. */
  gives: { bin: string | null; line: string | null } | { refuses: string }
}

const ROWS: Row[] = [
  {
    name: 'unset, with gh.exe on PATH: found, nothing said',
    ghBin: null,
    path: 'C:\\empty;C:\\tools',
    gives: { bin: 'C:\\tools\\gh.exe', line: null },
  },
  {
    name: 'unset, with no gh anywhere: none, and the line',
    ghBin: null,
    path: 'C:\\empty',
    gives: { bin: null, line: LINE },
  },
  {
    name: 'unset, with only a gh.cmd: refused, naming the shim',
    ghBin: null,
    path: 'C:\\npm',
    gives: { refuses: 'C:\\npm\\gh.cmd' },
  },
  {
    name: 'set to a missing absolute path: refused',
    ghBin: 'C:\\nowhere\\gh.exe',
    path: 'C:\\tools',
    gives: { refuses: 'does not exist' },
  },
  {
    name: 'set to a bare name not on PATH: refused, as before',
    ghBin: 'no-such-gh-binary',
    path: 'C:\\tools',
    gives: { refuses: "not found on the runner's PATH" },
  },
  {
    name: 'set to gh, found: as before',
    ghBin: 'gh',
    path: 'C:\\tools',
    gives: { bin: 'C:\\tools\\gh.exe', line: null },
  },
]

describe('ghForRunner', () => {
  it.each(ROWS)('$name', ({ ghBin, path, gives }) => {
    const decide = () => ghForRunner(ghBin, where(path))
    if ('refuses' in gives) {
      expect(decide).toThrow(ConfigurationError)
      expect(decide).toThrow(gives.refuses)
      return
    }
    expect(decide()).toEqual(gives)
  })
})
