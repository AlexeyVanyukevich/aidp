import { describe, expect, it } from 'vitest'
import { ConfigurationError, gitBashPath, projectShell, type FileKind } from '../../src/index.js'

/** Files as a case-insensitive Windows disk would hold them. */
function disk(...files: string[]): (file: string) => FileKind | null {
  const held = new Set(files.map((file) => file.toLowerCase()))
  return (file) => (held.has(file.toLowerCase()) ? 'file' : null)
}

const GIT = 'C:\\Program Files\\Git'
const BASH = `${GIT}\\bin\\bash.exe`

interface Row {
  name: string
  env: NodeJS.ProcessEnv
  files: string[]
  /** The bash found, or undefined when the start check refuses. */
  finds?: string
}
const ROWS: Row[] = [
  {
    name: 'git from cmd or PowerShell: <Git>\\cmd\\git.exe',
    env: { PATH: `C:\\Windows\\System32;${GIT}\\cmd` },
    files: [`${GIT}\\cmd\\git.exe`, BASH],
    finds: BASH,
  },
  {
    name: 'git from Git Bash: <Git>\\mingw64\\bin\\git.exe',
    env: { PATH: `${GIT}\\mingw64\\bin;${GIT}\\usr\\bin` },
    files: [`${GIT}\\mingw64\\bin\\git.exe`, BASH],
    finds: BASH,
  },
  {
    name: 'git from <Git>\\bin\\git.exe',
    env: { PATH: `${GIT}\\bin` },
    files: [`${GIT}\\bin\\git.exe`, BASH],
    finds: BASH,
  },
  {
    name: 'CLAUDE_CODE_GIT_BASH_PATH wins over the git on PATH',
    env: { PATH: `${GIT}\\cmd`, CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Git\\bin\\bash.exe' },
    files: [`${GIT}\\cmd\\git.exe`, BASH, 'D:\\Git\\bin\\bash.exe'],
    finds: 'D:\\Git\\bin\\bash.exe',
  },
  {
    name: 'AC12: CLAUDE_CODE_GIT_BASH_PATH names a missing file and no git is found',
    env: { PATH: 'C:\\Windows\\System32', CLAUDE_CODE_GIT_BASH_PATH: 'D:\\nope\\bash.exe' },
    files: [],
  },
  {
    name: 'AC12: CLAUDE_CODE_GIT_BASH_PATH names a missing file though git is found',
    env: { PATH: `${GIT}\\cmd`, CLAUDE_CODE_GIT_BASH_PATH: 'D:\\nope\\bash.exe' },
    files: [`${GIT}\\cmd\\git.exe`, BASH],
  },
  { name: 'no git on PATH', env: { PATH: 'C:\\Windows\\System32' }, files: [] },
  {
    name: 'git with no bash beside it',
    env: { PATH: `${GIT}\\cmd` },
    files: [`${GIT}\\cmd\\git.exe`],
  },
]

describe('gitBashPath on Windows', () => {
  it.each(ROWS)('$name', ({ env, files, finds }) => {
    const find = () => gitBashPath({ platform: 'win32', env, stat: disk(...files) })
    if (finds !== undefined) {
      expect(find()).toBe(finds)
      return
    }
    expect(find).toThrow(ConfigurationError)
    expect(find).toThrow(/CLAUDE_CODE_GIT_BASH_PATH/)
  })
})

describe('gitBashPath names whose PATH it searched', () => {
  it.each([
    { whose: undefined, says: "git is not on the runner's PATH" },
    { whose: 'server', says: "git is not on the server's PATH" },
  ])('$says', ({ whose, says }) => {
    expect(() =>
      gitBashPath({
        platform: 'win32',
        env: { PATH: 'C:\\Windows\\System32' },
        stat: disk(),
        ...(whose === undefined ? {} : { whose }),
      }),
    ).toThrow(says)
  })
})

describe('projectShell', () => {
  it('is sh on macOS and Ubuntu, whatever the environment', () => {
    expect(projectShell({ platform: 'linux', env: {} })).toBe('sh')
    expect(projectShell({ platform: 'darwin', env: {} })).toBe('sh')
  })

  it("is Git for Windows' bash on Windows", () => {
    expect(
      projectShell({
        platform: 'win32',
        env: { PATH: `${GIT}\\cmd` },
        stat: disk(`${GIT}\\cmd\\git.exe`, BASH),
      }),
    ).toBe(BASH)
  })
})
