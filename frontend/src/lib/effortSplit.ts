// 月の工数を週へ営業日の比で割る（スケジュールの月表示の入力）。
//
// サーバ側の親の未割当（backend/app/effort_rollup.py）は、営業日ではなく「見積と
// 子の予定の差」の比で週に載せるが、どちらも合計は入れた数字に必ず一致させる。
import { fmtISO, parseDate } from './dates'
import { isBusinessDay } from './holidays'

/** 7日間（week_start から）の営業日数。 */
export function weekBusinessDays(weekStartIso: string, holidays?: string[]): number {
  let n = 0
  const d0 = parseDate(weekStartIso)
  for (let i = 0; i < 7; i++) {
    const d = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + i)
    if (isBusinessDay(fmtISO(d), holidays)) n++
  }
  return n
}

/** `total` を週ごとの営業日の比で 0.01 単位に割る。端数は営業日の一番多い週
 *  （同数なら前の週）へ寄せ、合計は必ず `total`。営業日が1日も無ければ均等。 */
export function splitByBusinessDays(
  total: number,
  weekStarts: string[],
  holidays?: string[],
): number[] {
  const n = weekStarts.length
  if (n === 0) return []
  if (!total) return weekStarts.map(() => 0)
  let w = weekStarts.map((ws) => weekBusinessDays(ws, holidays))
  if (w.every((x) => x === 0)) w = w.map(() => 1)
  const sum = w.reduce((a, b) => a + b, 0)
  const cents = Math.round(total * 100)
  const parts = w.map((x) => Math.round((cents * x) / sum))
  let big = 0
  w.forEach((x, i) => {
    if (x > w[big]) big = i
  })
  parts[big] += cents - parts.reduce((a, b) => a + b, 0)
  return parts.map((c) => c / 100)
}
