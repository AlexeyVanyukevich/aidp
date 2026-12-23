import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { FailureLine, failureAnnouncement } from '../../src/card/FailureLine'

describe('the state line of a Failed card (AC13)', () => {
  it('says the last run did not finish, with its reason', () => {
    const html = renderToStaticMarkup(
      <FailureLine reason="the build made no commit on attempt 3" />,
    )
    expect(html).toContain('The last run did not finish: the build made no commit on attempt 3.')
  })
  it('announces the key and the reason', () => {
    expect(failureAnnouncement('PAY-1', 'boom')).toBe('PAY-1 failed: boom')
  })
})
