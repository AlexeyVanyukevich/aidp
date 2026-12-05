import type { RefObject } from 'react'
import { Button, Field, Textarea } from '@zellige/react'

/**
 * Allow files, on a card blocked at the tests stage: the paths the run may change, one per line.
 * The field's error and hint go through `Field`; nothing here sets an ARIA attribute.
 */
export function AllowFilesForm({
  value,
  error,
  field,
  busy,
  onChange,
  onAllow,
}: {
  value: string
  error: string | undefined
  field: RefObject<HTMLTextAreaElement | null>
  busy: boolean
  onChange: (value: string) => void
  onAllow: () => void
}) {
  return (
    <div className="allow-files">
      <Field
        label="Files to allow"
        hint="One path per line, relative to the worktree. End a directory with /."
        error={error}
      >
        <Textarea
          ref={field}
          rows={3}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      <Button busy={busy} onClick={onAllow}>
        Allow files
      </Button>
    </div>
  )
}
