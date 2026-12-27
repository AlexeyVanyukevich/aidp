import { useEffect, useRef, useState } from 'react'
import { Button, Notice } from '@zellige/react'

/** The key of a runner just added, shown this once with what to put where. */
export function KeyPanel({
  name,
  runnerKey,
  onDone,
}: {
  name: string
  runnerKey: string
  onDone: () => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [copied, setCopied] = useState<boolean>()
  useEffect(() => heading.current?.focus(), [])
  const lines = `BOARD_URL=${window.location.origin}\nRUNNER_KEY=${runnerKey}`
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(lines)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>{`Key of ${name}`}</h2>
      <p>
        Copy it now: it is not shown again. Put the first two lines in the <code>.env</code> of the
        checkout on that machine, then run the last.
      </p>
      <pre className="key-lines">{`${lines}\n./run runner`}</pre>
      <p className="runner-actions">
        <Button type="button" variant="primary" onClick={() => void copy()}>
          Copy
        </Button>
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </p>
      {/* One status region for both outcomes, so a refusal is announced as a status too. */}
      <Notice className={copied === false ? 'announce zl-notice--danger' : 'announce'}>
        {copied === undefined
          ? ''
          : copied
            ? 'The two lines are copied.'
            : 'The lines could not be copied. Select them and copy them by hand.'}
      </Notice>
    </>
  )
}
