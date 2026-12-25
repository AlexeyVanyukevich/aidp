import { afterAll, describe, expect, it } from 'vitest'
import { TESTED_CLAUDE_SERIES } from '../../../src/claude-version.js'
import { cleanUp, docker, images, inBox, suite, suiteRun } from './fixtures.js'

describe.skipIf(suite === null)('the images of a run’s container (AC17)', () => {
  afterAll(cleanUp)

  it('holds git, Node 24, the tested Claude Code and Docker in the default, not as root', async () => {
    const { defaultTag, id } = images()
    const said = await docker(
      'run',
      '--rm',
      '--label',
      `board.suite=${id}`,
      defaultTag,
      'sh',
      '-c',
      'id -u && git --version && node --version && claude --version && docker --version',
    )
    const [user, gitSaid, node, claude, dockerSaid] = said.split('\n')
    expect(Number(user)).toBeGreaterThan(0)
    expect(gitSaid).toMatch(/^git version /)
    expect(node).toMatch(/^v24\./)
    expect(claude).toMatch(new RegExp(`^${TESTED_CLAUDE_SERIES.replaceAll('.', '\\.')}\\.\\d+`))
    expect(dockerSaid).toMatch(/^Docker version /)
  })

  it('makes a run’s container from an image built on the default', async () => {
    const run = suiteRun()
    const said = await inBox(run.box, 'claude --version && docker version -f ok && id -un')
    expect(said).toEqual({ code: 0, output: '2.1.0 (Claude Code)\nok\nnode\n' })
  })

  it.each([
    { name: 'built on an outdated default', tag: () => images().outdatedTag },
    { name: 'not built on the default', tag: () => images().unrelatedTag },
  ])('blocks a run whose image is $name, naming it', async ({ tag }) => {
    const run = suiteRun({ isolation: { run_image: tag(), container_env: [] } })
    await expect(run.box.ensure()).rejects.toMatchObject({
      output: expect.stringContaining(`${tag()} is not built on`),
    })
    expect(await docker('ps', '-aq', '--filter', `name=board-run-${run.id}`)).toBe('')
  })
})
