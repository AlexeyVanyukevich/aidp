import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Notice } from '@zellige/react'
import { useAnnouncer } from '../announce'
import { api } from '../api'
import { usePage } from '../page'
import { KeyPanel } from '../runners/KeyPanel'
import { RemoveRunnerDialog } from '../runners/RemoveRunnerDialog'
import { RunnerForm } from '../runners/RunnerForm'
import { RunnerList } from '../runners/RunnerList'
import type { RunnerInput, RunnerView } from '../types'

const KEY = ['runners']

/** The signed-in user's own runners, on a hosted board. */
export function Runners() {
  const heading = usePage('Runners', 'runners')
  const client = useQueryClient()
  const runners = useQuery({ queryKey: KEY, queryFn: api.runners })
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects })
  const { message, announce } = useAnnouncer()
  const [added, setAdded] = useState<{ name: string; key: string }>()
  const [removing, setRemoving] = useState<RunnerView>()
  const list = useRef<HTMLUListElement>(null)
  const alert = useRef<HTMLDivElement>(null)
  const removed = useRef(false)
  const [afterDone, setAfterDone] = useState(false)
  const reread = () => client.invalidateQueries({ queryKey: KEY })
  const choices = projects.data ?? []

  // Once the dialog is gone: until then focus stays inside it.
  useEffect(() => {
    if (removing === undefined && removed.current) {
      removed.current = false
      list.current?.focus()
    }
  }, [removing])

  const add = async (input: RunnerInput) => {
    const made = await api.addRunner(input)
    setAdded({ name: made.runner.name, key: made.key })
    announce(`${made.runner.name} was added. Its key is shown once.`)
    await reread()
  }
  const save = async (runner: RunnerView, input: RunnerInput) => {
    await api.updateRunner(runner.id, input)
    await reread()
  }
  const allow = useMutation({
    mutationFn: ({ runner, on }: { runner: RunnerView; on: boolean }) =>
      api.setRunnerAllowUntested(runner.id, on),
    onMutate: () => announce(''),
    onSuccess: async (_saved, { runner, on }) => {
      await reread()
      announce(`Allow an untested Claude Code on ${runner.name}: ${on ? 'on' : 'off'}.`)
    },
    // The checkbox shows the stored value, so it is back as it was.
    onError: () => alert.current?.focus(),
  })
  const remove = useMutation({
    mutationFn: (runner: RunnerView) => api.removeRunner(runner.id),
    onSuccess: async (_none, runner) => {
      await reread()
      removed.current = true
      setRemoving(undefined)
      announce(`${runner.name} was removed.`)
    },
  })

  return (
    <main className="page">
      <h1 ref={heading} tabIndex={-1}>
        Runners
      </h1>
      <Notice className="announce">{message}</Notice>
      <Notice tone="danger" className="announce" ref={alert} tabIndex={-1}>
        {allow.isError
          ? `${allow.variables.runner.name}: the change could not be saved. The switch is back to ${allow.variables.runner.allow_untested ? 'on' : 'off'}.`
          : ''}
      </Notice>
      <RunnerList
        onAllow={(runner, on) => allow.mutate({ runner, on })}
        runners={runners.data}
        failed={runners.isError}
        projects={choices}
        listRef={list}
        onSave={save}
        onRemove={(runner) => {
          remove.reset()
          setRemoving(runner)
        }}
      />
      {added === undefined ? (
        <>
          <h2>Add a runner</h2>
          <p>
            A runner runs the setup and test commands of the projects it serves, on your machine.
            Any member of those projects can change those commands, so register a runner only for
            projects whose members you trust.
          </p>
          <RunnerForm
            projects={choices}
            submitLabel="Add runner"
            focusName={afterDone}
            onSubmit={add}
          />
        </>
      ) : (
        <KeyPanel
          name={added.name}
          runnerKey={added.key}
          onDone={() => {
            setAfterDone(true)
            setAdded(undefined)
          }}
        />
      )}
      {removing === undefined ? null : (
        <RemoveRunnerDialog
          runner={removing}
          busy={remove.isPending}
          failed={remove.isError}
          onCancel={() => setRemoving(undefined)}
          onConfirm={() => remove.mutate(removing)}
        />
      )}
    </main>
  )
}
