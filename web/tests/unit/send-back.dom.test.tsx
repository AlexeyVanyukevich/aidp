import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { fillRerunNote, noteLimitProblem, type PrReviewResult } from '../../src/card/approvals'
import { SendBack, SEND_BACK_BLANK } from '../../src/card/SendBack'
import { NOTE_LIMIT } from '../../src/errors'

const REVIEW: { result: PrReviewResult; createdAt: string } = {
  createdAt: '2026-11-20T10:30:00Z',
  result: {
    mode: 'code_review',
    verdict: 'changes',
    blockers: 1,
    findings: [
      {
        kind: 'bug',
        where: 'a.ts:1',
        text: 'Off by one',
        matters: 'm',
        destination: 'blocker',
        evidence: 'a.ts:1',
      },
    ],
    next_step: 'fix_by_hand',
    reasoning: 'r',
    unsure: 'u',
    commit: 'abcdef0123456789',
    skipped: [],
  } as unknown as PrReviewResult,
}

const setup = (props: { busy?: boolean; review?: typeof REVIEW } = {}) => {
  const onSend = vi.fn()
  const onAnnounce = vi.fn()
  render(
    <SendBack
      branch="board/PAY-1-r1"
      review={props.review}
      busy={props.busy ?? false}
      onSend={onSend}
      onAnnounce={onAnnounce}
    />,
  )
  const field = screen.getByRole('textbox')
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  return { onSend, onAnnounce, field, press }
}

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })

const BLANK: { name: string; text: string }[] = [
  { name: 'empty', text: '' },
  { name: 'spaces', text: '   ' },
  { name: 'whitespace', text: ' \n\t ' },
]

describe('Send back in the DOM', () => {
  it.each(BLANK)('a $name field is refused, marked invalid and focused', ({ text }) => {
    const { onSend, field, press } = setup()
    type(field, text)
    press('Send back')
    expect(onSend).not.toHaveBeenCalled()
    expect(field.getAttribute('aria-invalid')).toBe('true')
    const ids = (field.getAttribute('aria-describedby') ?? '').split(' ')
    const texts = ids.map((id) => document.getElementById(id)?.textContent)
    expect(texts).toContain(SEND_BACK_BLANK)
    expect(document.activeElement).toBe(field)
  })

  it.each([{ name: 'padded', text: '  change it  ', sent: 'change it' }])(
    'a $name note is sent trimmed, with no aria-invalid',
    ({ text, sent }) => {
      const { onSend, field, press } = setup()
      type(field, text)
      press('Send back')
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(sent)
      expect(field.getAttribute('aria-invalid')).toBeNull()
    },
  )

  it('typing after a blank press removes the error', () => {
    const { field, press } = setup()
    press('Send back')
    expect(screen.queryByText(SEND_BACK_BLANK)).not.toBeNull()
    type(field, 'x')
    expect(field.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByText(SEND_BACK_BLANK)).toBeNull()
  })

  it.each([
    { name: 'a note', text: 'change it' },
    { name: 'a blank field', text: '' },
  ])('a busy section ignores a press with $name', ({ text }) => {
    const { onSend, onAnnounce, field, press } = setup({ busy: true })
    type(field, text)
    press('Send back')
    expect(onSend).not.toHaveBeenCalled()
    expect(onAnnounce).not.toHaveBeenCalled()
  })

  it.each([{ name: 'one over the limit', note: 'a'.repeat(NOTE_LIMIT + 1) }])(
    'a note $name is refused and announced',
    ({ note }) => {
      const { onSend, onAnnounce, field, press } = setup()
      type(field, note)
      press('Send back')
      expect(onSend).not.toHaveBeenCalled()
      expect(onAnnounce).toHaveBeenCalledTimes(1)
      expect(onAnnounce).toHaveBeenCalledWith(noteLimitProblem(note))
      expect(document.activeElement).toBe(field)
    },
  )

  it.each([{ name: 'a blocker finding', review: REVIEW }])(
    'Fill note with $name fills the field and focuses it',
    ({ review }) => {
      const { field, press } = setup({ review })
      press('Use the pull request review')
      press('Fill note')
      const expected = fillRerunNote('', review.result, review.createdAt, ['in']).note
      expect(expected).not.toBe('')
      expect((field as HTMLTextAreaElement).value).toBe(expected)
      expect(document.activeElement).toBe(field)
    },
  )
})
