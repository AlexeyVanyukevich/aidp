import { useState, type FormEvent } from 'react'
import { Button, Field, Input, Notice } from '@zellige/react'

interface FormProps<T extends unknown[]> {
  onSubmit: (...values: T) => void
  /** The page's words for what went wrong, announced where the form ends. */
  error: string | undefined
  busy: boolean
}

export function SignInForm({ onSubmit, error, busy }: FormProps<[string, string]>) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onSubmit(email, password)
  }
  return (
    <form className="register" onSubmit={submit}>
      <Field label="Email">
        <Input
          name="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Password">
        <Input
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Notice tone="danger" className="announce">
        {error ?? ''}
      </Notice>
      <Button type="submit" variant="primary" busy={busy}>
        Sign in
      </Button>
    </form>
  )
}

export function ChangePasswordForm({ onSubmit, error, busy }: FormProps<[string, string]>) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onSubmit(current, next)
  }
  return (
    <form className="register" onSubmit={submit}>
      <Field label="Current password">
        <Input
          name="current"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </Field>
      <Field label="New password" hint="At least 12 characters.">
        <Input
          name="next"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
      </Field>
      <Notice tone="danger" className="announce">
        {error ?? ''}
      </Notice>
      <Button type="submit" variant="primary" busy={busy}>
        Change password
      </Button>
    </form>
  )
}
