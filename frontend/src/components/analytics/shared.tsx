// 個人・組織・打ち手タブで共通のデータ取得と部品。
import { useMemo } from 'react'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import * as api from '@/api/client'
import { useMembers, useOrg, useSheets, useWeekStartWeekday } from '@/hooks/useSheets'
import { useScheduleData } from '@/hooks/useScheduleData'
import { useComputedValues } from '@/hooks/useComputedValues'
import { usePersistentState } from '@/hooks/usePersistentState'
import { Card, CardBody } from '@/components/ui/Card'
import { Select } from '@/components/ui/Select'
import { fmtISO, startOfWeek } from '@/lib/dates'
import { categoryColumnCandidates, defaultCategoryColumn, shownValue } from '@/lib/dashboard'
import { makeIsRowDone } from '@/lib/status'
import { PERIODS, periodKey, periodLabel, resolvePeriod, toFacts } from '@/lib/analytics'
import type { Fact, Period } from '@/lib/analytics'
import { businessDays, readThresholds, taskOutcomes } from '@/lib/outcomes'
import type { TaskInput, TaskOutcome } from '@/lib/outcomes'
import { cn } from '@/lib/format'

/** 6色（色覚の見分けを確かめた順。7つ目以降は「その他」にまとめる）。 */
export const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17']
export const OTHER = 'その他（まとめ）'

export const pct = (v: number | null | undefined) => (v == null ? '—' : `${Math.round(v * 100)}%`)
export const hrs = (v: number) => `${Math.round(v * 10) / 10}h`
export const md = (iso: string | null | undefined) => {
  if (!iso) return '—'
  const [, m, d] = iso.split('-').map(Number)
  return `${m}/${d}`
}

export const th = 'whitespace-nowrap px-2 py-1.5 text-left text-[11px] font-medium text-[var(--ink2)]'
export const td = 'whitespace-nowrap px-2 py-1.5'

/** 期間・メンバー・日報・しきい値。 */
export function useAnalyticsBase() {
  const weekStartWeekday = useWeekStartWeekday()
  const orgQ = useOrg()
  const closing = useMemo(() => orgQ.data?.settings?.closing ?? {}, [orgQ.data])
  const thresholds = useMemo(() => readThresholds(orgQ.data?.settings?.analytics), [orgQ.data])
  const membersQ = useMembers()
  const members = useMemo(() => membersQ.data ?? [], [membersQ.data])
  const [period, setPeriod] = usePersistentState<Period>('view:analytics:period', { kind: 'months', n: 3 })
  const today = fmtISO(new Date())
  const periodJson = JSON.stringify(period)
  const range = useMemo(
    () => resolvePeriod(period, new Date(), weekStartWeekday, closing),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [periodJson, weekStartWeekday, closing, today],
  )
  const factsQ = useQuery({
    queryKey: ['analytics-worklog', range.from, range.to],
    queryFn: () => api.getWorklogFacts(range.from, range.to),
    enabled: !!orgQ.data,
  })
  const facts: Fact[] = useMemo(() => toFacts(factsQ.data?.facts), [factsQ.data])
  const tasks = useMemo(
    () => new Map((factsQ.data?.tasks ?? []).map((t) => [String(t.id), t])),
    [factsQ.data],
  )
  const days = useMemo(
    () => businessDays(range.from, range.to, today, closing.holidays),
    [range.from, range.to, today, closing.holidays],
  )
  const activeIds = useMemo(() => members.filter((m) => m.is_active).map((m) => String(m.id)), [members])
  const requiredIds = useMemo(
    () => members.filter((m) => m.is_active && m.worklog_required).map((m) => String(m.id)),
    [members],
  )
  const memberName = useMemo(() => new Map(members.map((m) => [String(m.id), m.name])), [members])
  return {
    weekStartWeekday,
    closing,
    thresholds,
    members,
    memberName,
    activeIds,
    requiredIds,
    period,
    setPeriod,
    range,
    today,
    days,
    facts,
    tasks,
    loading: !factsQ.data || membersQ.isLoading,
    error: factsQ.error,
  }
}
export type AnalyticsBase = ReturnType<typeof useAnalyticsBase>

/** 1枚のスケジュールの「タスクごとの成果」（完了・当初の予定と期限・実績）。 */
export function useOutcomes(base: AnalyticsBase) {
  const sheetsQ = useSheets()
  const sheets = useMemo(
    () => (sheetsQ.data ?? []).filter((s) => s.has_week_grid && !s.is_master),
    [sheetsQ.data],
  )
  const [stored, setSheetId] = usePersistentState<string | null>('view:analytics:outcomeSheet', null)
  const sheetId = sheets.some((s) => String(s.id) === stored)
    ? stored!
    : sheets[0]
      ? String(sheets[0].id)
      : undefined
  const [catChoice, setCatChoice] = usePersistentState<string | null>(
    sheetId ? `view:analytics:${sheetId}:category` : null,
    null,
  )
  const grid = useScheduleData({
    sheetId,
    weekStartWeekday: base.weekStartWeekday,
    members: base.members,
    asOfWeek: null,
  })
  const effortQ = useQuery({
    queryKey: ['effort', sheetId],
    queryFn: () => api.getEffort(sheetId!),
    enabled: !!sheetId,
  })
  const dataQ = useQuery({
    queryKey: ['analytics-outcomes', sheetId],
    queryFn: () => api.getOutcomes(sheetId!),
    enabled: !!sheetId,
  })
  const { computedValue } = useComputedValues(grid.columns, base.members)

  const categoryColumns = useMemo(() => categoryColumnCandidates(grid.columns), [grid.columns])
  const categoryColumn =
    categoryColumns.find((c) => String(c.id) === catChoice) ?? defaultCategoryColumn(grid.columns)

  const list: TaskOutcome[] = useMemo(() => {
    if (!dataQ.data || !effortQ.data) return []
    const sums = new Map<string, { p: number; a: number; first: string | null }>()
    for (const e of effortQ.data) {
      const k = String(e.row_id)
      const s = sums.get(k) ?? { p: 0, a: 0, first: null }
      s.p += Number(e.planned_hours ?? 0)
      const a = Number(e.actual_hours ?? 0)
      s.a += a
      if (a > 0 && (!s.first || e.week_start < s.first)) s.first = e.week_start
      sums.set(k, s)
    }
    const doneFilter = grid.detail?.sheet?.settings?.done_filter
    const isDone = makeIsRowDone(grid.columns, base.memberName, doneFilter)
    // 子を持つ親は数えず、子で数える（ダッシュボードと同じ）。
    const inputs: TaskInput[] = grid.rows
      .filter((m) => !m.hasChildren)
      .map((m) => {
        const s = sums.get(String(m.row.id)) ?? { p: 0, a: 0, first: null }
        return {
          row: m.row,
          key: m.keyValue,
          title: m.title,
          ownerId: m.assigneeId ? String(m.assigneeId) : null,
          category: categoryColumn
            ? shownValue(m, categoryColumn, base.memberName, computedValue) || '（空欄）'
            : '（分類なし）',
          done: isDone(m),
          milestones: m.milestones,
          planned: s.p,
          actual: s.a,
          firstActualWeek: s.first,
        }
      })
    return taskOutcomes(inputs, dataQ.data, {
      columns: grid.columns,
      memberName: base.memberName,
      doneFilter,
    })
  }, [dataQ.data, effortQ.data, grid.rows, grid.columns, grid.detail, base.memberName, categoryColumn, computedValue])

  return {
    sheets,
    sheetId,
    setSheetId,
    categoryColumns,
    categoryColumn,
    setCategory: setCatChoice,
    list,
    loading: sheetsQ.isLoading || (!!sheetId && (grid.loading || !dataQ.data || !effortQ.data)),
    error: dataQ.error,
  }
}
export type Outcomes = ReturnType<typeof useOutcomes>

// ---------------------------------------------------------------- 部品

export function PeriodSelect({ base }: { base: AnalyticsBase }) {
  return (
    <label className="flex items-center gap-2 text-[12px] text-[var(--ink2)]">
      期間:
      <Select
        value={periodKey(base.period)}
        onChange={(e) => {
          const hit = PERIODS.find(([k]) => k === e.target.value)
          if (hit) base.setPeriod(hit[1])
        }}
      >
        {PERIODS.map(([k, p]) => (
          <option key={k} value={k}>
            {periodLabel(p)}
          </option>
        ))}
      </Select>
      <span className="text-[11px] text-[var(--ink3)]">
        {base.range.from}〜{base.range.to}
      </span>
    </label>
  )
}

export function OutcomeSelectors({ outcomes }: { outcomes: Outcomes }) {
  return (
    <>
      <label className="flex items-center gap-2 text-[12px] text-[var(--ink2)]">
        成果を見るシート:
        <Select value={outcomes.sheetId ?? ''} onChange={(e) => outcomes.setSheetId(e.target.value)}>
          {outcomes.sheets.map((s) => (
            <option key={s.id} value={String(s.id)}>
              {s.name}
            </option>
          ))}
        </Select>
      </label>
      {outcomes.categoryColumns.length > 0 && (
        <label className="flex items-center gap-2 text-[12px] text-[var(--ink2)]">
          分類の列:
          <Select
            value={outcomes.categoryColumn ? String(outcomes.categoryColumn.id) : ''}
            onChange={(e) => outcomes.setCategory(e.target.value)}
          >
            {!outcomes.categoryColumn && <option value="">（選んでください）</option>}
            {outcomes.categoryColumns.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </Select>
        </label>
      )}
    </>
  )
}

export function Kpi({ label, value, note, flag }: { label: string; value: string; note?: string; flag?: string | false }) {
  return (
    <div className="rounded-[12px] border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5">
      <div className="text-[11px] text-[var(--ink2)]">{label}</div>
      <div className="mt-0.5 text-[22px] font-semibold tabular-nums">{value}</div>
      {note && <div className="text-[11px] text-[var(--ink3)]">{note}</div>}
      {flag && <div className="text-[11px] text-[var(--accent)]">▲ {flag}</div>}
    </div>
  )
}

export function Panel({
  title,
  sub,
  className,
  children,
}: {
  title: string
  sub?: string
  className?: string
  children: ReactNode
}) {
  return (
    <Card className={cn('min-w-0', className)}>
      <CardBody>
        <div className="text-[13px] font-semibold">{title}</div>
        {sub && <div className="mb-2 text-[11px] text-[var(--ink3)]">{sub}</div>}
        {children}
      </CardBody>
    </Card>
  )
}

export function Legend({ names }: { names: string[] }) {
  return (
    <div className="mb-2 flex flex-wrap gap-3 text-[11px] text-[var(--ink2)]">
      {names.map((n, i) => (
        <span key={n} className="inline-flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: SERIES[i] }} />
          {n}
        </span>
      ))}
    </div>
  )
}

/** 分類（1段目）を時間の多い順に。7つ目以降は「その他」にまとめる。 */
export function topCategories(facts: Fact[]): { names: string[]; of: (f: Fact) => number } {
  const sums = new Map<string, number>()
  for (const f of facts) {
    const k = f.cats[0] || '（未分類）'
    sums.set(k, (sums.get(k) ?? 0) + f.hours)
  }
  const sorted = [...sums.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
  const names = sorted.length > SERIES.length ? [...sorted.slice(0, SERIES.length - 1), OTHER] : sorted
  const index = new Map(names.map((n, i) => [n, i]))
  return { names, of: (f) => index.get(f.cats[0] || '（未分類）') ?? names.length - 1 }
}

/** 週ごとの積み上げ棒と、所定時間の線。 */
export function WeeklyBars({ base, facts, people }: { base: AnalyticsBase; facts: Fact[]; people: number }) {
  const cats = topCategories(facts)
  const weekOf = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number)
    return fmtISO(startOfWeek(new Date(y, m - 1, d), base.weekStartWeekday))
  }
  const weeks = new Map<string, { v: number[]; cap: number }>()
  const slot = (w: string) => {
    let s = weeks.get(w)
    if (!s) {
      s = { v: cats.names.map(() => 0), cap: 0 }
      weeks.set(w, s)
    }
    return s
  }
  for (const d of base.days) slot(weekOf(d)).cap += base.thresholds.hours_per_day * people
  for (const f of facts) slot(weekOf(f.date)).v[cats.of(f)] += f.hours
  const keys = [...weeks.keys()].sort()
  const sumOf = (v: number[]) => v.reduce((a, b) => a + b, 0)
  const max = Math.max(1, ...keys.map((k) => Math.max(weeks.get(k)!.cap, sumOf(weeks.get(k)!.v))))
  const H = 180
  return (
    <>
      <Legend names={cats.names} />
      <div className="overflow-x-auto">
        <div className="flex items-end gap-1" style={{ height: H + 34, minWidth: keys.length * 26 }}>
          {keys.map((k) => {
            const w = weeks.get(k)!
            const tip = `${md(k)}の週\n${cats.names.map((n, i) => `${n}: ${hrs(w.v[i])}`).join('\n')}\n計 ${hrs(sumOf(w.v))} ／ 所定 ${hrs(w.cap)}`
            return (
              <div key={k} className="flex min-w-[20px] flex-1 flex-col items-center" title={tip}>
                <div className="relative flex w-full max-w-[34px] flex-col-reverse" style={{ height: H }}>
                  {w.v.map((v, i) =>
                    v > 0 ? (
                      <div
                        key={i}
                        className="w-full border-t-2 border-[var(--surface)]"
                        style={{ height: (v / max) * H, background: SERIES[i] }}
                      />
                    ) : null,
                  )}
                  {w.cap > 0 && (
                    <div
                      className="absolute -left-0.5 -right-0.5 border-t-2 border-dashed border-[var(--ink)]"
                      style={{ bottom: (w.cap / max) * H }}
                    />
                  )}
                </div>
                <div className="mt-1 text-[10px] text-[var(--ink3)]">{md(k)}</div>
              </div>
            )
          })}
        </div>
      </div>
      <div className="text-[11px] text-[var(--ink3)]">
        点線は所定時間（稼働日 × {base.thresholds.hours_per_day}h × 人数。今日より先は含めない）
      </div>
    </>
  )
}
