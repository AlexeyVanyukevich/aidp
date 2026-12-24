import { useEffect, useRef } from 'react'

const APP = 'AI Delivery Platform'

/** Names the document while mounted, and gives back the name it found when unmounted. */
export function useDocumentTitle(title: string | undefined): void {
  useEffect(() => {
    if (title === undefined) return undefined
    const before = document.title
    document.title = `${title} · ${APP}`
    return () => {
      document.title = before
    }
  }, [title])
}

let current: string | undefined

export type RedirectMarker = 'signed_in' | 'sign_in_failed' | undefined
let marker: RedirectMarker | 'unread' = 'unread'

/**
 * A provider sign-in ends in a full-page redirect to `/?signed_in=1` or `/?sign_in=failed`. The
 * marker is read once, removed from the address, and the page then shown counts as arrived, so
 * `usePage` moves focus to its `h1` although it is the first page loaded.
 */
export function readRedirectMarker(): RedirectMarker {
  if (marker !== 'unread') return marker
  const params = new URLSearchParams(window.location.search)
  marker =
    params.get('signed_in') === '1'
      ? 'signed_in'
      : params.get('sign_in') === 'failed'
        ? 'sign_in_failed'
        : undefined
  if (marker !== undefined) {
    params.delete('signed_in')
    params.delete('sign_in')
    const rest = params.toString()
    const { pathname, hash } = window.location
    window.history.replaceState(null, '', `${pathname}${rest === '' ? '' : `?${rest}`}${hash}`)
    current = 'redirect'
  }
  return marker
}

/**
 * Names a page and returns the ref for its `h1`, which must render from the first paint with
 * `tabIndex={-1}`. Arriving from another page moves focus to that heading — a client-side route
 * change otherwise leaves it on a link that is gone. The first page loaded keeps the browser's
 * focus, and StrictMode's second run of the effect sees the same id and does nothing.
 */
export function usePage(title: string | undefined, id: string) {
  useDocumentTitle(title)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const arrived = current !== undefined && current !== id
    current = id
    if (arrived) heading.current?.focus()
  }, [id])
  return heading
}
