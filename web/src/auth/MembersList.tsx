import { useState, type FormEvent, type ReactNode, type Ref } from 'react'
import { Button, Field, Input, Notice } from '@zellige/react'
import type { Member } from '../types'

/** A project's members; the owner also adds and removes them. */
export function MembersList({
  members,
  isOwner,
  onAdd,
  onRemove,
  error,
  listRef,
  children,
}: {
  members: Member[]
  isOwner: boolean
  onAdd: (email: string) => void
  onRemove: (member: Member) => void
  error: string | undefined
  /** The list itself, which takes focus after a removal. */
  listRef?: Ref<HTMLUListElement>
  /** Shown to the owner after the add form: the invitation form for people with no account. */
  children?: ReactNode
}) {
  const [email, setEmail] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onAdd(email)
    setEmail('')
  }
  return (
    <>
      <h2>Members</h2>
      <Notice tone="danger" className="announce">
        {error ?? ''}
      </Notice>
      <ul ref={listRef} tabIndex={-1} className="projects" aria-label="Members">
        {members.map((member) => (
          <li key={member.user_id}>
            {member.email} ({member.role})
            {isOwner && member.role !== 'owner' ? (
              <Button type="button" onClick={() => onRemove(member)}>
                {`Remove ${member.email}`}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {isOwner ? (
        <form className="register" onSubmit={submit}>
          <Field
            label="Email of the person to add"
            hint="For someone with no account, create an invitation link below."
          >
            <Input
              name="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <Button type="submit" variant="primary">
            Add member
          </Button>
        </form>
      ) : null}
      {isOwner ? children : null}
    </>
  )
}
