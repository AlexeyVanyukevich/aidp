import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { hostIdentity } from '../../../src/container/run-container.js'
import { cleanUp, docker, git, inBox, suite, suiteRun } from './fixtures.js'

/** Whether anything on this machine's loopback takes a connection to `port`. */
const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

const PORT = 38_555

describe.skipIf(suite === null)('what keeps two runs apart', () => {
  afterAll(cleanUp)

  it('lets two runs publish one port, none of it on this machine (AC18)', async () => {
    const runs = [suiteRun(), suiteRun()]
    for (const run of runs) {
      const said = await inBox(
        run.box,
        `docker run -d -p ${PORT}:80 busybox:stable sleep 300 && docker ps --format '{{.Ports}}'`,
      )
      expect(said.code, said.output).toBe(0)
      expect(said.output).toContain(`:${PORT}->80/tcp`)
    }
    expect(await listening(PORT)).toBe(false)
  })

  it('mounts exactly the run’s own, its links and the board’s code read-only (AC18)', async () => {
    const run = suiteRun()
    await run.box.ensure()
    const mounts = JSON.parse(
      await docker('inspect', '--format', '{{json .Mounts}}', `board-run-${run.id}`),
    ) as { Type: string; Source: string; Destination: string; RW: boolean }[]
    expect(mounts.map((m) => `${m.Destination} ${m.RW ? 'rw' : 'ro'} ${m.Type}`).sort()).toEqual([
      '/board/claude rw bind',
      '/board/linked/KIT ro bind',
      '/board/platform/package.json ro bind',
      '/board/platform/src ro bind',
      '/board/run rw bind',
      '/board/runner/bin ro bind',
      '/board/runner/package.json ro bind',
      '/board/runner/src ro bind',
      '/board/worktree rw bind',
      '/var/lib/docker rw volume',
    ])
    expect(mounts.filter((m) => m.Source.includes('docker.sock'))).toEqual([])
  })

  it('commits as the owner, over HTTPS, with no credential (AC21)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-git-'))
    const config = join(dir, 'gitconfig')
    writeFileSync(
      config,
      '[user]\n\tname = The Owner\n\temail = owner@host.example\n[credential]\n\thelper = store\n',
    )
    const before = readFileSync(config, 'utf8')
    const global = process.env.GIT_CONFIG_GLOBAL
    // The runner's own git now reads this file, as it reads the owner's.
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      const run = suiteRun({
        identity: () => hostIdentity([dir]),
        env: {
          BOARD_CLAUDE_TOKEN: 'suite-token',
          GH_TOKEN: 'host-gh',
          GITHUB_TOKEN: 'host-github',
        },
      })
      const committed = await inBox(run.box, 'git commit -q --allow-empty -m two')
      expect(committed).toEqual({ code: 0, output: '' })
      expect(git(run.worktree, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(
        'The Owner <owner@host.example>|The Owner <owner@host.example>',
      )
      const read = await inBox(
        run.box,
        'git ls-remote --get-url ssh://git@github.com/x/y.git; git config --get-all credential.helper; env | grep -ci "GH_TOKEN\\|GITHUB_TOKEN"; ls ~/.ssh ~/.git-credentials 2>/dev/null; true',
        run.box.commandEnv(),
      )
      expect(read.output).toBe('https://github.com/x/y.git\n0\n')
      expect(readFileSync(config, 'utf8')).toBe(before)
    } finally {
      if (global === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = global
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves what the container writes to this machine’s user (AC29)', async () => {
    // Linux keeps ownership on a mount, so only this user's will do there; elsewhere any id shows
    // that the container's user takes the one it is given.
    const { getuid, getgid } = process
    const user =
      process.platform === 'linux' && getuid !== undefined && getgid !== undefined
        ? { uid: getuid(), gid: getgid() }
        : { uid: 4242, gid: 4343 }
    const run = suiteRun({ user })
    expect(await inBox(run.box, 'id -u; id -g; stat -c %u:%g /home/node')).toEqual({
      code: 0,
      output: `${user.uid}\n${user.gid}\n${user.uid}:${user.gid}\n`,
    })
    const said = await inBox(
      run.box,
      'mkdir made && echo one > made/file && echo two > /board/run/file && git add made && git commit -qm made',
    )
    expect(said.code, said.output).toBe(0)
    for (const file of [join(run.worktree, 'made', 'file'), join(run.runDir, 'file')]) {
      expect(readFileSync(file, 'utf8')).toMatch(/one|two/)
      writeFileSync(file, 'changed here\n')
      expect(readFileSync(file, 'utf8')).toBe('changed here\n')
      rmSync(file)
    }
    // git refuses a repository another user owns, so a log that answers is the proof.
    expect(git(run.worktree, 'log', '-1', '--format=%s')).toBe('made')
    rmSync(join(run.worktree, 'made'), { recursive: true })
  })
})
