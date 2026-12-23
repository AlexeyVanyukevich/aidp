/** The Report page's two date fields: `yyyy-mm-dd` in the reader's zone, '' when cleared. */
export interface DayRange {
  from: string
  to: string
}

const two = (n: number) => String(n).padStart(2, '0')
const dayOf = (date: Date) =>
  `${String(date.getFullYear()).padStart(4, '0')}-${two(date.getMonth() + 1)}-${two(date.getDate())}`

/** The last 30 days: today and the 29 before it. */
export function defaultDays(today: Date): DayRange {
  const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29)
  return { from: dayOf(first), to: dayOf(today) }
}

/** Local midnight at the start of `day`, `later` days on. */
function startOf(day: string, later = 0): string {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number)
  const at = new Date(2000, 0, 1)
  // Unlike the constructor, this takes a year below 100 as written.
  at.setFullYear(year, month - 1, date + later)
  return at.toISOString()
}

/** Both days are inclusive; the route takes `from <= time < to`, and nothing for an open end. */
export function instants({ from, to }: DayRange): { from?: string; to?: string } {
  return {
    ...(from === '' ? {} : { from: startOf(from) }),
    ...(to === '' ? {} : { to: startOf(to, 1) }),
  }
}

export const wrongOrder = ({ from, to }: DayRange): boolean => from !== '' && to !== '' && from > to

export function rangeText({ from, to }: DayRange): string {
  if (from !== '' && to !== '') return `Report shows ${from} to ${to}.`
  if (to !== '') return `Report shows everything up to ${to}.`
  if (from !== '') return `Report shows everything from ${from}.`
  return 'Report shows all time.'
}
