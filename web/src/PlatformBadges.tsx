import { Fragment } from 'react'
import { Badge } from '@zellige/react'
import { distinguishing, PLATFORM_NAMES } from './platforms'
import type { Platform } from './types'

/** One badge per platform, each followed by a space so a link's accessible name reads as words. */
export function PlatformBadges({ platforms }: { platforms: readonly Platform[] }) {
  return distinguishing(platforms).map((platform) => (
    <Fragment key={platform}>
      <Badge>{PLATFORM_NAMES[platform]}</Badge>{' '}
    </Fragment>
  ))
}
