// 分析の指標 — 時間（日報だけで出る）と、成果（完了・予実・納期）。
//
// 成果の数字は「どう決めたか」が本体。完了日はどこにも保存されていないので、
//   1. 変更履歴で、状態が完了の値に変わった日
//   2. 最後のマイルストンの実績日
//   3. 週次の記録で、最初に完了と判定できた週（記録の最初から完了なら「以前から」で不明）
//   4. 決められない（不明）
// の順で決め、どれだったかを一覧に出す。当初の予定・期限は、完了より前の週次の記録の
// うち最も古いもの。無ければ比べない（最新の値と比べると、後から直した予定が
// いつも当たって見える）。
import { buildWeeks, dateCellText, fmtISO, parseDate } from './dates'
import { isBusinessDay } from './holidays'
import { deriveStatus, literalStatusBadge, makeIsRowDone, statusFromPhases } from './status'
import type { Fact } from './analytics'
import type { Column, Milestone, OutcomeData, OutcomeRow, Row } from '@/types/api'

// ---------------------------------------------------------------- 時間の指標

/** 期間内の稼働日（今日より先は含めない）。 */
export function businessDays(from: string, to: string, today: string, holidays?: string[]): string[] {
  const end = to < today ? to : today
  const out: string[] = []
  for (let d = parseDate(from); fmtISO(d) <= end; d.setDate(d.getDate() + 1)) {
    if (isBusinessDay(d, holidays)) out.push(fmtISO(d))
  }
  return out
}

export interface TimeStats {
  hours: number
  capacity: number
  /** 実績 ÷ 所定。所定が0なら null。 */
  util: number | null
  nonTaskShare: number | null
  /** 1人1日あたりに時間を付けたタスク数の平均。 */
  fragmentation: number | null
  /** 日報のある稼働日 ÷ 稼働日（日報を付ける人だけ）。 */
  inputRate: number | null
}

export function timeStats(
  facts: Fact[],
  days: string[],
  hoursPerDay: number,
  /** 対象の人（稼働・所定の分母）。 */
  userIds: string[],
  /** 日報を付けることになっている人。 */
  requiredIds: string[],
): TimeStats {
  const users = new Set(userIds)
  const list = facts.filter((f) => f.userId != null && users.has(f.userId))
  const hours = list.reduce((s, f) => s + f.hours, 0)
  const capacity = days.length * hoursPerDay * userIds.length
  const daySet = new Set(days)
  const perDay = new Map<string, Set<string>>()
  for (const f of list) {
    if (!f.rowId) continue
    const k = `${f.userId}|${f.date}`
    if (!perDay.has(k)) perDay.set(k, new Set())
    perDay.get(k)!.add(f.rowId)
  }
  const required = new Set(requiredIds.filter((u) => users.has(u)))
  const logged = new Set(
    list.filter((f) => required.has(f.userId!) && daySet.has(f.date)).map((f) => `${f.userId}|${f.date}`),
  )
  const slots = required.size * days.length
  return {
    hours,
    capacity,
    util: capacity ? hours / capacity : null,
    nonTaskShare: hours ? list.filter((f) => !f.rowId).reduce((s, f) => s + f.hours, 0) / hours : null,
    fragmentation: perDay.size ? [...perDay.values()].reduce((s, x) => s + x.size, 0) / perDay.size : null,
    inputRate: slots ? logged.size / slots : null,
  }
}

// ---------------------------------------------------------------- 成果の指標

export type DoneBasis = '変更履歴' | 'マイルストン実績日' | '週次の記録'

export interface TaskOutcome {
  rowId: string
  key: string
  title: string
  ownerId: string | null
  category: string
  done: boolean
  /** 完了日（不明なら null）。 */
  completedOn: string | null
  basis: DoneBasis | null
  /** 当初の予定時間・期限と、その元にした週。 */
  origPlanned: number | null
  origDue: string | null
  origWeek: string | null
  planned: number
  actual: number
  firstActualWeek: string | null
  replans: number
}

export interface TaskInput {
  row: Row
  key: string
  title: string
  ownerId: string | null
  category: string
  done: boolean
  milestones: Milestone[]
  planned: number
  actual: number
  firstActualWeek: string | null
}

export interface OutcomeContext {
  columns: Column[]
  memberName: Map<string, string>
  doneFilter?: { column_id: string; values: string[] }
}

/** 週次の記録の行が完了だったか。画面と同じ判定を通す。 */
export function snapshotDone(r: OutcomeRow, ctx: OutcomeContext): boolean {
  const row = { id: String(r.id), data: r.data } as unknown as Row
  const statusCol = ctx.columns.find((c) => c.type === 'status')
  const ms = (r.milestones ?? []) as Milestone[]
  let status = null
  if (statusCol?.config?.auto_from_milestones) {
    status = statusFromPhases(ms, { actualSum: r.actual })
  } else if (statusCol) {
    status = deriveStatus(row, statusCol)
    const raw = row.data[statusCol.id]
    if (!status && raw != null) status = literalStatusBadge(String(raw))
  }
  return makeIsRowDone(ctx.columns, ctx.memberName, ctx.doneFilter)({ row, status })
}

function doneLabels(ctx: OutcomeContext): { labels: Set<string>; values: Set<string> } {
  const f = ctx.doneFilter
  if (f?.column_id && f.values?.length) {
    const col = ctx.columns.find((c) => String(c.id) === String(f.column_id))
    return { labels: new Set(col ? [col.name] : []), values: new Set(f.values) }
  }
  return {
    labels: new Set(ctx.columns.filter((c) => c.type === 'status').map((c) => c.name)),
    values: new Set(['完了']),
  }
}

/** 最後のマイルストン（後ろにフェーズが無い◇）が達成済みなら、その実績日。 */
export function finalMilestoneDate(ms: Milestone[]): string | null {
  const sorted = [...ms].sort((a, b) => a.order - b.order || a.boundary_date.localeCompare(b.boundary_date))
  const last = [...sorted].reverse().find((m) => m.kind === 'milestone')
  if (!last || !last.done || !last.actual_date) return null
  const after = sorted.slice(sorted.indexOf(last) + 1)
  return after.some((m) => m.kind !== 'milestone') ? null : last.actual_date
}

export function taskOutcomes(tasks: TaskInput[], data: OutcomeData, ctx: OutcomeContext): TaskOutcome[] {
  const { labels, values } = doneLabels(ctx)
  const endCol = ctx.columns.find((c) => c.config?.sched_role === 'end')
  const snaps = [...data.snapshots].sort((a, b) => a.for_week.localeCompare(b.for_week))
  const history = new Map<string, Array<{ week: string; r: OutcomeRow }>>()
  for (const s of snaps) {
    for (const r of s.rows) {
      const id = String(r.id)
      if (!history.has(id)) history.set(id, [])
      history.get(id)!.push({ week: s.for_week, r })
    }
  }
  const events = new Map<string, OutcomeData['events']>()
  for (const e of data.events) {
    const id = String(e.row_id)
    if (!events.has(id)) events.set(id, [])
    events.get(id)!.push(e)
  }

  return tasks.map((t) => {
    const id = String(t.row.id)
    const hist = history.get(id) ?? []
    const evs = events.get(id) ?? []
    let completedOn: string | null = null
    let basis: DoneBasis | null = null
    if (t.done) {
      const changed = [...evs]
        .reverse()
        .find((e) => e.kind !== 'effort' && labels.has(e.field_label) && values.has(e.new_value ?? ''))
      if (changed) {
        completedOn = fmtISO(new Date(changed.created_at))
        basis = '変更履歴'
      } else if (finalMilestoneDate(t.milestones)) {
        completedOn = finalMilestoneDate(t.milestones)
        basis = 'マイルストン実績日'
      } else {
        const first = hist.findIndex((h) => snapshotDone(h.r, ctx))
        // 記録の最初から完了なら、いつ完了したかは分からない。
        if (first > 0) {
          completedOn = hist[first].week
          basis = '週次の記録'
        }
      }
    }

    // 当初の値: 予定が入っていて、まだ完了していない最初の記録。
    const orig = hist.find(
      (h) => h.r.planned > 0 && !snapshotDone(h.r, ctx) && (!completedOn || h.week <= completedOn),
    )
    let origDue: string | null = null
    if (orig) {
      const fromCol = endCol ? dateCellText(orig.r.data[endCol.id]) : ''
      if (/^\d{4}-\d{2}-\d{2}$/.test(fromCol)) origDue = fromCol
      else if (orig.r.last_planned_week) origDue = fmtISO(addDays(parseDate(orig.r.last_planned_week), 6))
    }

    // 引き直し: 入っていた期限・予定を変えた回数（予定は1日にまとめて1回）。
    const dueChanges = endCol
      ? evs.filter((e) => e.field_label === endCol.name && e.old_value).length
      : 0
    const planDays = new Set(
      evs
        .filter((e) => e.kind === 'effort' && e.field_label.startsWith('予定工数 ') && e.old_value)
        .map((e) => e.created_at.slice(0, 10)),
    )

    return {
      rowId: id,
      key: t.key,
      title: t.title,
      ownerId: t.ownerId,
      category: t.category,
      done: t.done,
      completedOn,
      basis,
      origPlanned: orig ? orig.r.planned : null,
      origDue,
      origWeek: orig?.week ?? null,
      planned: t.planned,
      actual: t.actual,
      firstActualWeek: t.firstActualWeek,
      replans: dueChanges + planDays.size,
    }
  })
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
}

export interface OutcomeSummary {
  completed: TaskOutcome[]
  /** 完了日が分からず、期間内かどうかを言えない完了タスク。 */
  unknownDate: TaskOutcome[]
  /** 予実比 = Σ実績 ÷ Σ当初予定（両方ある完了タスクだけ）。 */
  ratio: number | null
  ratioCount: number
  onTimeRate: number | null
  onTimeCount: number
  wip: TaskOutcome[]
}

export function summarize(list: TaskOutcome[], from: string, to: string): OutcomeSummary {
  const completed = list.filter((t) => t.completedOn && t.completedOn >= from && t.completedOn <= to)
  const rated = completed.filter((t) => t.origPlanned && t.actual > 0)
  const dated = completed.filter((t) => t.origDue)
  const plan = rated.reduce((s, t) => s + t.origPlanned!, 0)
  return {
    completed,
    unknownDate: list.filter((t) => t.done && !t.completedOn),
    ratio: plan ? rated.reduce((s, t) => s + t.actual, 0) / plan : null,
    ratioCount: rated.length,
    onTimeRate: dated.length ? dated.filter((t) => t.completedOn! <= t.origDue!).length / dated.length : null,
    onTimeCount: dated.length,
    wip: list.filter((t) => !t.done && t.actual > 0),
  }
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// ---------------------------------------------------------------- 打ち手

export interface Thresholds {
  hours_per_day: number
  util_max: number
  estimate_max: number
  input_min: number
  non_task_rise: number
  ontime_min: number
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  hours_per_day: 8,
  util_max: 105,
  estimate_max: 1.2,
  input_min: 90,
  non_task_rise: 3,
  ontime_min: 70,
}

export function readThresholds(raw: unknown): Thresholds {
  const r = (raw ?? {}) as Record<string, unknown>
  const out = { ...DEFAULT_THRESHOLDS }
  for (const k of Object.keys(out) as Array<keyof Thresholds>) {
    const n = Number(r[k])
    if (Number.isFinite(n) && n > 0) out[k] = n
  }
  return out
}

export type ActionMetric = { kind: 'share' | 'non_task' | 'util' | 'input'; value?: string }

export function metricLabel(m: ActionMetric): string {
  if (m.kind === 'share') return `「${m.value ?? ''}」の割合`
  if (m.kind === 'non_task') return 'タスク外の時間の割合'
  if (m.kind === 'util') return '稼働率'
  return '日報の入力率'
}

/** 指標の値（0〜1）。日報が無ければ null。 */
export function metricValue(
  m: ActionMetric,
  facts: Fact[],
  days: string[],
  hoursPerDay: number,
  userIds: string[],
  requiredIds: string[],
): number | null {
  if (!days.length) return null
  const daySet = new Set(days)
  const inRange = facts.filter((f) => daySet.has(f.date))
  if (!inRange.length) return null
  if (m.kind === 'share') {
    const total = inRange.reduce((s, f) => s + f.hours, 0)
    return total ? inRange.filter((f) => f.cats[0] === m.value).reduce((s, f) => s + f.hours, 0) / total : null
  }
  const st = timeStats(inRange, days, hoursPerDay, userIds, requiredIds)
  return m.kind === 'non_task' ? st.nonTaskShare : m.kind === 'util' ? st.util : st.inputRate
}

/** 週の始まりの列（グラフの横軸）。 */
export function weekColumns(from: string, to: string, weekStart: (d: Date) => Date): string[] {
  const first = weekStart(parseDate(from))
  const last = weekStart(parseDate(to))
  const n = Math.round((last.getTime() - first.getTime()) / (7 * 86400000)) + 1
  return buildWeeks(first, Math.max(0, n)).map(fmtISO)
}
