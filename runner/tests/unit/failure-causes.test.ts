import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/api.js'
import { boardRefusal, FAILURE_CAUSES } from '../../src/failure.js'
import { FAILURE_CAUSES as BOARD_CAUSES } from '../../../server/src/shared/vocabulary.js'

describe('the failure causes', () => {
  it('AC1: are the board’s list, value for value', () => {
    expect([...FAILURE_CAUSES]).toEqual([...BOARD_CAUSES])
  })
})

describe('the reason of a refused request', () => {
  it('AC9: names the request and the answer, and keeps the body as detail', () => {
    const body = { error: 'validation_error', message: 'bad' }
    const failure = boardRefusal(
      new ApiError(400, `POST /api/runner/events answered 400: ${JSON.stringify(body)}`, body),
    )
    expect(failure.cause).toBe('board_refused')
    expect(failure.reason).toBe(
      "The board refused the runner's request POST /api/runner/events with HTTP 400: validation_error: bad",
    )
    expect(failure.detail).toEqual({
      method: 'POST',
      path: '/api/runner/events',
      status: 400,
      body,
    })
  })

  it('AC9: says so when the board’s answer was not JSON', () => {
    const failure = boardRefusal(new ApiError(502, 'GET /api/x answered 502: <html>'))
    expect(failure.reason).toBe("The board refused the runner's request GET /api/x with HTTP 502")
    expect(failure.reason).not.toContain('<html>')
  })
})
