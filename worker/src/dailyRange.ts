import {kstTradingDay} from '../../src/marketSession'
import {LIVE_MAX_DAILY_RANGE_PCT} from '../../src/livePilotLimits'

const RANGE_DAYS = 20
/** KRX daily price limit is 30%; the extra point absorbs tick rounding. */
const PRICE_LIMIT_PCT = 31
/** The two sources may be a minute apart; a larger gap needs a second look before a sale. */
const SOURCE_GAP_PCT = 2
const MAX_BAR_AGE_MS = 14 * 24 * 3600_000

/** `current` is this source's own latest price of today, when it has one. */
export type DailyRange = {averagePct: number; previousClose: number; turnover: number; current?: number}
export type RangeDecision = 'pass' | 'range_too_wide' | 'price_suspect' | 'range_unverified'

/** Average daily range and usual (median) turnover over the last 20 completed sessions, gaps included. Null when unverifiable. */
export function parseDailyRange(xml: string, now: Date): DailyRange | null {
 const today = kstTradingDay(now).replaceAll('-', '')
 const all = [...xml.matchAll(/data="(\d{8})\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)"/g)]
  .map(([, day, , high, low, close, volume]) => ({day, high: Number(high), low: Number(low), close: Number(close), volume: Number(volume)}))
 const current = all.find(bar => bar.day === today)?.close
 const bars = all.filter(bar => bar.day < today)
  .slice(-(RANGE_DAYS + 1))
 if (bars.length !== RANGE_DAYS + 1) return null
 // Halted sessions are published with zero prices.
 if (bars.some((bar, index) => !(bar.low > 0 && bar.low <= bar.close && bar.close <= bar.high) ||
  (index > 0 && bar.day <= bars[index - 1].day))) return null
 const last = bars[RANGE_DAYS]
 const lastAt = Date.parse(last.day.slice(0, 4) + '-' + last.day.slice(4, 6) + '-' + last.day.slice(6) + 'T00:00:00+09:00')
 if (!Number.isFinite(lastAt) || now.getTime() - lastAt > MAX_BAR_AGE_MS) return null
 let sum = 0
 for (let index = 1; index < bars.length; index++) {
  const previous = bars[index - 1].close
  sum += Math.max(bars[index].high, previous) / Math.min(bars[index].low, previous) - 1
 }
 // The median ignores one-day volume spikes.
 const turnovers = bars.slice(1).map(bar => bar.close * bar.volume).sort((a, b) => a - b)
 return {averagePct: sum / RANGE_DAYS * 100, previousClose: last.close, turnover: turnovers[RANGE_DAYS / 2], ...(current ? {current} : {})}
}

/** 'no_history' means the source answered but the stock is halted or newly listed; null means no usable answer. */
export async function checkDailyRange(code: string, now = new Date()): Promise<DailyRange | 'no_history' | null> {
 if (!/^\d{6}$/.test(code)) return null
 try {
  const response = await fetch('https://fchart.stock.naver.com/sise.nhn?symbol=' + code +
   '&timeframe=day&count=40&requestType=0', {signal: AbortSignal.timeout(4_000)})
  if (!response.ok) return null
  const chart = await response.text()
  return parseDailyRange(chart, now) ?? (/data="\d{8}\|/.test(chart) ? 'no_history' : null)
 } catch { return null }
}
export async function readDailyRange(code: string, now = new Date()): Promise<DailyRange | null> {
 const range = await checkDailyRange(code, now)
 return range === 'no_history' ? null : range
}

/** A price outside the daily limit around an independent previous close cannot be real. */
export function isPriceSuspect(price: number, range: DailyRange): boolean {
 return Math.abs(price / range.previousClose - 1) * 100 > PRICE_LIMIT_PCT
}

/** Sellers check such a price again: it is impossible, or far from what the independent source shows now. */
export function needsSecondQuote(price: number, range: DailyRange): boolean {
 return isPriceSuspect(price, range) || (!!range.current && Math.abs(price / range.current - 1) * 100 > SOURCE_GAP_PCT)
}

/** New buys fail closed: no verified history, no order. */
export function entryRangeDecision(price: number, range: DailyRange | null): RangeDecision {
 if (!range) return 'range_unverified'
 if (isPriceSuspect(price, range)) return 'price_suspect'
 return range.averagePct < LIVE_MAX_DAILY_RANGE_PCT ? 'pass' : 'range_too_wide'
}
