import { useId } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import type { SpecView } from '../types'
import { PageFrame } from './PageFrame'

/**
 * A spec version's prototype: the page in a sandboxed frame, the width to read it at, its
 * states and the parts the kit lacks. `level` is the heading level that skips none: 3 on the
 * Spec tab, 4 at the gate. A version with none whose previous version had one says so.
 */
export function PrototypeSection({
  spec,
  previous,
  level,
}: {
  spec: SpecView
  previous: SpecView | undefined
  level: 3 | 4
}) {
  const headingId = useId()
  const own = useQuery({
    queryKey: ['prototype', spec.id],
    queryFn: () => api.specPrototype(spec.id),
  })
  const earlier = useQuery({
    queryKey: ['prototype', previous?.id],
    queryFn: () => api.specPrototype(previous!.id),
    enabled: own.data === null && previous !== undefined,
  })

  if (own.data === undefined) return null
  if (own.data === null) {
    if (previous === undefined || earlier.data === undefined || earlier.data === null) return null
    return (
      <p className="muted">
        Spec v{spec.version} has no prototype; v{previous.version} had one.
      </p>
    )
  }
  const prototype = own.data
  const Heading = level === 3 ? 'h3' : 'h4'
  const title = `Prototype v${spec.version}`
  return (
    <section aria-labelledby={headingId} className="prototype">
      <Heading id={headingId}>{title}</Heading>
      <PageFrame html={prototype.html} title={title} widthLabel="Prototype width" />
      <ul aria-label={`States of ${title}`}>
        {prototype.states.map((state) => (
          <li key={state}>{state}</li>
        ))}
      </ul>
      {prototype.kit_gaps.length > 0 && (
        <ul aria-label={`Kit gaps of ${title}`}>
          {prototype.kit_gaps.map((gap) => (
            <li key={gap}>{gap}</li>
          ))}
        </ul>
      )}
    </section>
  )
}
