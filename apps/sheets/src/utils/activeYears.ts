import spreadsheets from '../../data/spreadsheets.json'
import settings from '../config'

const DAY_MS = 24 * 60 * 60 * 1000

// years whose dynamic spreadsheet should be prewarmed / recached:
// always the current year, plus the next one once we are within
// `settings.nextYearLeadDays` of New Year (only if it is configured in spreadsheets.json)
export function getActiveYears(now: Date = new Date()): string[] {
  const currentYear = now.getFullYear()
  const years = [currentYear.toString()]

  const nextYear = (currentYear + 1).toString()
  const msUntilNextYear = new Date(currentYear + 1, 0, 1).getTime() - now.getTime()

  if (
    msUntilNextYear <= settings.nextYearLeadDays * DAY_MS &&
    nextYear in spreadsheets.dynamic
  ) {
    years.push(nextYear)
  }

  return years
}
