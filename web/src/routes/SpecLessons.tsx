import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Field, Notice, Textarea } from '@zellige/react'
import { api } from '../api'
import { invalidField, invalidReason } from '../errors'
import type { Lesson, ProjectWithLinks } from '../types'

const MAX_LESSONS = 30
const PROBLEM = 'Enter a lesson of up to 500 characters.'

/** Where focus goes once the page shows what it is waiting for. */
interface Focus {
  ready: (lessons: Lesson[]) => boolean
  run: (lessons: Lesson[]) => void
}

/**
 * A project's standing spec lessons, closed at first. One place moves focus, because where it goes
 * after a removal depends on another lesson: its Edit button, or its field when it is being edited.
 */
export function SpecLessons({
  project,
  announce,
}: {
  project: ProjectWithLinks
  announce: (message: string) => void
}) {
  const client = useQueryClient()
  const lessons = project.lessons
  const [text, setText] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  const alert = useRef<HTMLDivElement>(null)
  /** Each lesson's Edit button, or its field while it is being edited. */
  const targets = useRef(new Map<string, HTMLElement>())
  const pending = useRef<Focus | null>(null)
  const [, setAsked] = useState(0)

  useEffect(() => {
    const next = pending.current
    if (next === null || !next.ready(lessons)) return
    pending.current = null
    next.run(lessons)
  })
  const focusWhen = (next: Focus) => {
    pending.current = next
    setAsked((count) => count + 1)
  }
  const focusLesson = (id: string) =>
    focusWhen({ ready: () => true, run: () => targets.current.get(id)?.focus() })
  const reread = () => client.invalidateQueries({ queryKey: ['projects'] })

  const add = useMutation({
    mutationFn: () => api.addLesson(project.key, text),
    onMutate: () => announce(''),
    onSuccess: async (added) => {
      setText('')
      await reread()
      announce(`Lesson added to ${project.key}.`)
      // The add that fills the list takes its field away: the new lesson is the place to be.
      focusWhen({
        ready: (now) => now.some((lesson) => lesson.id === added.id),
        run: (now) => {
          if (now.length >= MAX_LESSONS) targets.current.get(added.id)?.focus()
          else field.current?.focus()
        },
      })
    },
  })
  const full = invalidReason(add.error)?.reason === 'lesson_limit'
  const refused = full || invalidField(add.error) === 'text'

  useEffect(() => {
    if (add.error === null) return
    if (refused) field.current?.focus()
    else alert.current?.focus()
  }, [add.error, refused])

  const removed = (id: string, at: number) => {
    add.reset()
    focusWhen({
      ready: (now) => now.every((lesson) => lesson.id !== id),
      run: (now) => {
        const neighbour = now[at] ?? now[at - 1]
        if (neighbour) targets.current.get(neighbour.id)?.focus()
        else field.current?.focus()
      },
    })
  }

  return (
    <details className="lessons">
      <summary>{`Spec lessons of ${project.key} (${lessons.length})`}</summary>
      {lessons.length === 0 ? (
        <p className="muted">No spec lessons</p>
      ) : (
        <ol>
          {lessons.map((lesson, index) => (
            <LessonItem
              key={lesson.id}
              projectKey={project.key}
              lesson={lesson}
              number={index + 1}
              announce={announce}
              reread={reread}
              target={(node) => {
                if (node) targets.current.set(lesson.id, node)
                else targets.current.delete(lesson.id)
              }}
              focus={() => focusLesson(lesson.id)}
              removed={() => removed(lesson.id, index)}
            />
          ))}
        </ol>
      )}
      {lessons.length >= MAX_LESSONS ? (
        <p className="muted">
          {`${project.key} holds ${MAX_LESSONS} lessons, the most it can. Remove one to add another.`}
        </p>
      ) : (
        <form
          className="lesson-form"
          noValidate
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            add.mutate()
          }}
        >
          <Field
            label={`New spec lesson for ${project.key}`}
            hint={`Up to 500 characters. Given to every spec run and spec review of ${project.key}.`}
            error={
              full
                ? `${project.key} already holds ${MAX_LESSONS} lessons.`
                : refused
                  ? PROBLEM
                  : undefined
            }
          >
            <Textarea ref={field} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
            {add.isError && !refused ? 'The lesson could not be added. Try again.' : ''}
          </Notice>
          <Button type="submit" variant="primary" busy={add.isPending}>
            Add lesson
          </Button>
        </form>
      )}
    </details>
  )
}

/** One lesson: its text with Edit and Remove, or the form that edits it. */
function LessonItem({
  projectKey,
  lesson,
  number,
  announce,
  reread,
  target,
  focus,
  removed,
}: {
  projectKey: string
  lesson: Lesson
  number: number
  announce: (message: string) => void
  reread: () => Promise<void>
  target: (node: HTMLElement | null) => void
  focus: () => void
  removed: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const saveAlert = useRef<HTMLDivElement>(null)
  const removeAlert = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement | null>(null)
  const close = () => {
    setEditing(false)
    focus()
  }
  const save = useMutation({
    mutationFn: () => api.updateLesson(projectKey, lesson.id, value),
    onMutate: () => announce(''),
    onSuccess: async () => {
      await reread()
      announce(`Lesson saved for ${projectKey}.`)
      close()
    },
  })
  const remove = useMutation({
    mutationFn: () => api.removeLesson(projectKey, lesson.id),
    onMutate: () => announce(''),
    onSuccess: async () => {
      await reread()
      announce(`Lesson removed from ${projectKey}.`)
      removed()
    },
  })
  const refused = invalidField(save.error) === 'text'

  useEffect(() => {
    if (save.error === null) return
    if (refused) field.current?.focus()
    else saveAlert.current?.focus()
  }, [save.error, refused])
  useEffect(() => {
    if (remove.error !== null) removeAlert.current?.focus()
  }, [remove.error])

  if (editing) {
    return (
      <li>
        <form
          className="lesson-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            save.mutate()
          }}
        >
          <Field label={`Lesson ${number} of ${projectKey}`} error={refused ? PROBLEM : undefined}>
            <Textarea
              ref={(node) => {
                field.current = node
                target(node)
              }}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </Field>
          <Notice tone="danger" className="announce" ref={saveAlert} tabIndex={-1}>
            {save.isError && !refused ? 'The lesson could not be saved. Try again.' : ''}
          </Notice>
          <div className="lesson-actions">
            <Button type="submit" variant="primary" busy={save.isPending}>
              Save
            </Button>
            <Button type="button" onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      </li>
    )
  }
  return (
    <li>
      <p className="lesson-text">{lesson.text}</p>
      <div className="lesson-actions">
        <Button
          ref={target}
          type="button"
          onClick={() => {
            setValue(lesson.text)
            save.reset()
            remove.reset()
            setEditing(true)
            focus()
          }}
        >
          {`Edit lesson ${number} of ${projectKey}`}
        </Button>
        <Button type="button" busy={remove.isPending} onClick={() => remove.mutate()}>
          {`Remove lesson ${number} of ${projectKey}`}
        </Button>
      </div>
      <Notice tone="danger" className="announce" ref={removeAlert} tabIndex={-1}>
        {remove.isError ? 'The lesson could not be removed. Try again.' : ''}
      </Notice>
    </li>
  )
}
