/** A longer stretch between two reads of the clock was not all spent awake. */
const LONGEST_AWAKE_MS = 10_000
/** What such a stretch counts as awake; the rest of it was slept. */
const AWAKE_AFTER_SLEEP_MS = 1_000

/** The time between reads of a clock, split into what the machine was awake for and slept. */
export class AwakeTime {
  private last: number
  private awake = 0
  private slept = 0

  constructor(start: number) {
    this.last = start
  }

  read(now: number): void {
    // A clock that went back counts as neither.
    const stretch = Math.max(now - this.last, 0)
    this.last = now
    const awake = stretch > LONGEST_AWAKE_MS ? AWAKE_AFTER_SLEEP_MS : stretch
    this.awake += awake
    this.slept += stretch - awake
  }

  get awakeMs(): number {
    return this.awake
  }

  get sleptMs(): number {
    return Math.round(this.slept)
  }
}
