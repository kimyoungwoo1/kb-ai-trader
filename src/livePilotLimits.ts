/** The one place to change the total live buy limit. Raising it above 50,000 KRW also needs
 * the CHECK constraints of live_order_journal and live_trial_candidates migrated in D1, and
 * live trading has to be approved again on the web because the stored approval names the limit. */
export const LIVE_BUY_LIMIT_WON = 50_000
export const LIVE_BUY_LIMIT_LABEL = LIVE_BUY_LIMIT_WON / 10_000 + '만원'
/** Live buys are limited to stocks whose 20-day average daily range stays below this.
 * 3% lost least in backtests; 4% gives the pilot enough buys to test. */
export const LIVE_MAX_DAILY_RANGE_PCT = 4
// Positions share the single LIVE_BUY_LIMIT_WON budget.
export const LIVE_MAX_POSITIONS = 3
export const LIVE_DAILY_BUYS = 3
export const LIVE_BUY_CONFIRMATION = LIVE_BUY_LIMIT_LABEL + ' 실주문 시작'
/** Automatic sale thresholds against the buy order price. The engine and the screen share them. */
export const LIVE_TAKE_PROFIT_RATIO = 1.05
export const LIVE_STOP_LOSS_RATIO = 0.97
export const LIVE_MAX_HOLDING_DAYS = 15
export const liveBuyRequiredCash = (price: number) => price + Math.ceil(price / 100)

// Ordinary KRX equity grid. Use this conservative grid when product metadata is unavailable.
export function liveOrderTick(price: number): number {
  if (price < 2_000) return 1
  if (price < 5_000) return 5
  if (price < 20_000) return 10
  if (price < 50_000) return 50
  if (price < 200_000) return 100
  if (price < 500_000) return 500
  return 1_000
}

export const isLiveOrderTick = (price: number) => price % liveOrderTick(price) === 0

/** The lowest orderable price at or above a value, and the highest at or below it. */
export const tickAtOrAbove = (value: number) => { const won = Math.ceil(value), tick = liveOrderTick(won); return Math.ceil(won / tick) * tick }
export const tickAtOrBelow = (value: number) => { const won = Math.floor(value), tick = liveOrderTick(won); return Math.floor(won / tick) * tick }
