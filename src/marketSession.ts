const kst = (date: Date) => new Date(date.getTime() + 9 * 3_600_000)

export const kstTradingDay = (date = new Date()) => kst(date).toISOString().slice(0, 10)

/** Weekdays without a KRX session, from the exchange's yearly list. Add each new year in December. */
const KRX_CLOSED: Readonly<Record<string, readonly string[]>> = {
  2026: ['12-25', '12-31'], // Only the days still ahead when this list was added.
  2027: ['01-01', '02-08', '02-09', '03-01', '05-03', '05-05', '05-13', '07-19', '08-16',
    '09-14', '09-15', '09-16', '10-04', '10-11', '12-27', '12-31'],
}
/** First session of the year and the college entrance exam day open at 10:00. */
const KRX_LATE_OPEN = ['2027-01-04', '2027-11-18']

/** Without this year's list only weekends are known, so holidays would count as open. */
export const hasKrxCalendar = (year: number) => !!KRX_CLOSED[year]
export const isKrxHoliday = (day: string) => !!KRX_CLOSED[day.slice(0, 4)]?.includes(day.slice(5))
export const krxOpenMinute = (day: string) => KRX_LATE_OPEN.includes(day) ? 600 : 540

export function isKrxRegularSession(date = new Date()): boolean {
  const local = kst(date), day = kstTradingDay(date)
  const weekday = local.getUTCDay()
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes()
  return weekday >= 1 && weekday <= 5 && !isKrxHoliday(day) && minutes >= krxOpenMinute(day) && minutes < 930
}
