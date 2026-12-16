import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Checkbox, Notice } from '@zellige/react'
import { api } from '../api'
import { joinNames, PLATFORM_NAMES, PLATFORMS, warningLine } from '../platforms'
import type { Platform, TaskView } from '../types'

/**
 * The platforms a task is specific to, marked in every state. A change saves at once. A save
 * replaces the whole set, so only one is in flight: a change made meanwhile is sent once it
 * settles, and the checkboxes show the owner's set, not a refetch's, until the last save and the
 * refetch after it have landed. A failed save drops what was waiting and shows the saved set.
 * The checkboxes are never disabled, so focus stays where it is.
 */
export function PlatformsChoice({
  task,
  onStart,
  onSaved,
  onFail,
}: {
  task: TaskView
  onStart: () => void
  onSaved: (said: string) => void
  onFail: (error: unknown) => void
}) {
  const client = useQueryClient()
  const [local, setLocal] = useState<Platform[]>()
  /** The set the owner last asked for. */
  const wanted = useRef<Platform[]>([])
  /** Counts changes: a save or a refetch that ends knows whether one came after it began. */
  const change = useRef(0)
  const saving = useRef(false)

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['task', task.id] }),
      client.invalidateQueries({ queryKey: ['board'] }),
    ])

  const save = async () => {
    saving.current = true
    let sent: number
    let saved: TaskView
    try {
      do {
        sent = change.current
        saved = await api.patchTask(task.id, { platforms: wanted.current })
      } while (change.current !== sent)
    } catch (error) {
      saving.current = false
      sent = ++change.current
      onFail(error)
      await refresh()
      if (change.current === sent) setLocal(undefined)
      return
    }
    saving.current = false
    client.setQueryData<TaskView>(['task', task.id], saved)
    onSaved(
      saved.platforms.length === 0
        ? `${task.key} is not marked for a platform.`
        : `${task.key} is marked ${joinNames(saved.platforms)}.`,
    )
    await refresh()
    if (change.current === sent) setLocal(undefined)
  }

  const shown = local ?? task.platforms
  const toggle = (platform: Platform, checked: boolean) => {
    const next = PLATFORMS.filter((p) => (p === platform ? checked : shown.includes(p)))
    wanted.current = next
    change.current += 1
    setLocal(next)
    onStart()
    if (!saving.current) void save()
  }

  return (
    <fieldset className="platforms">
      <legend>Platforms</legend>
      {PLATFORMS.map((platform) => (
        <Checkbox
          key={platform}
          checked={shown.includes(platform)}
          onChange={(checked) => toggle(platform, checked)}
        >
          {PLATFORM_NAMES[platform]}
        </Checkbox>
      ))}
    </fieldset>
  )
}

/**
 * Says when the board's own machine is not one of the task's platforms. The region is in the card
 * empty and written a frame later, so a mismatch the card opens with is announced too.
 */
export function PlatformWarning({ task }: { task: TaskView }) {
  const line = warningLine(task.platforms, task.host_os) ?? ''
  const [text, setText] = useState('')
  useEffect(() => {
    const frame = requestAnimationFrame(() => setText(line))
    return () => cancelAnimationFrame(frame)
  }, [line])
  return <Notice className="announce">{text}</Notice>
}
