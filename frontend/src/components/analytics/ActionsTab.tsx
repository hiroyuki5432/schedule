// 打ち手タブ — 兆候（今の値としきい値）と打ち手の候補、施策の記録と前後の比較。
import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as api from '@/api/client'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { Select } from '@/components/ui/Select'
import { TableSkeleton } from '@/components/ui/Skeleton'
import { toFacts } from '@/lib/analytics'
import { fmtISO, parseDate } from '@/lib/dates'
import { periodForDate } from '@/lib/period'
import { businessDays, median, metricLabel, metricValue, summarize, timeStats } from '@/lib/outcomes'
import type { ActionMetric, Thresholds } from '@/lib/outcomes'
import { ApiError } from '@/lib/http'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/format'
import { TeamToggles, useTeam } from './team'
import { OutcomeSelectors, Panel, PeriodSelect, pct, td, th, useAnalyticsBase, useOutcomes } from './shared'

const SPAN_DAYS = 28
const shift = (iso: string, n: number) => {
  const d = parseDate(iso)
  return fmtISO(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n))
}

const THRESHOLD_LABELS: Array<[keyof Thresholds, string]> = [
  ['hours_per_day', '1日の所定時間（h）'],
  ['util_max', '稼働率の上限（%）'],
  ['estimate_max', '見積の超過（実績÷予定の上限）'],
  ['input_min', '日報入力率の下限（%）'],
  ['non_task_rise', 'タスク外の増加（月の差・ポイント）'],
  ['ontime_min', '期限内完了率の下限（%）'],
]

const input = 'rounded-[9px] border border-[var(--line)] bg-[var(--surface)] px-2.5 py-1.5 text-[12px]'

export function ActionsTab({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient()
  const base = useAnalyticsBase()
  const outcomes = useOutcomes(base)
  const team = useTeam(base.activeIds)
  const actionsQ = useQuery({ queryKey: ['analysis-actions'], queryFn: api.getAnalysisActions })
  const actions = useMemo(() => actionsQ.data ?? [], [actionsQ.data])

  // 施策の前後を比べる日報（開始日の前後4週）。サーバが受け付ける3年まで。
  const actionRange = useMemo(() => {
    if (!actions.length) return null
    const starts = actions.map((a) => a.started_on).sort()
    const to = shift(starts[starts.length - 1], SPAN_DAYS - 1)
    const floor = shift(to, -365 * 3)
    const from = shift(starts[0], -SPAN_DAYS)
    return { from: from < floor ? floor : from, to }
  }, [actions])
  const actionFactsQ = useQuery({
    queryKey: ['analytics-worklog', actionRange?.from, actionRange?.to],
    queryFn: () => api.getWorklogFacts(actionRange!.from, actionRange!.to),
    enabled: !!actionRange,
  })
  const actionFacts = useMemo(() => toFacts(actionFactsQ.data?.facts), [actionFactsQ.data])

  const [draft, setDraft] = useState({ started_on: base.today, title: '', kind: 'non_task', value: '' })
  const [editing, setEditing] = useState<Record<string, string> | null>(null)

  if (base.error || outcomes.error || actionsQ.isError) {
    return (
      <div className="px-[22px]">
        <EmptyState compact title="読み込めませんでした" body="時間をおいて開き直してください" />
      </div>
    )
  }
  if (base.loading || outcomes.loading || actionsQ.isLoading) {
    return (
      <div className="px-[22px]">
        <TableSkeleton />
      </div>
    )
  }

  const t = base.thresholds
  const ids = team.ids
  const set = new Set(ids)
  const facts = base.facts.filter((f) => f.userId != null && set.has(f.userId))
  const per = base.members
    .filter((m) => set.has(String(m.id)))
    .map((m) => ({ m, s: timeStats(base.facts, base.days, t.hours_per_day, [String(m.id)], base.requiredIds) }))
  const sum = summarize(
    outcomes.list.filter((o) => o.ownerId != null && set.has(o.ownerId)),
    base.range.from,
    base.range.to,
  )
  const estBad = [...new Set(sum.completed.map((o) => o.category))]
    .map((c) => ({
      c,
      m: median(
        sum.completed
          .filter((o) => o.category === c && o.origPlanned && o.actual > 0)
          .map((o) => o.actual / o.origPlanned!),
      ),
    }))
    .filter((x) => x.m != null && x.m > t.estimate_max)
  const over = per.filter((p) => p.s.util != null && p.s.util * 100 > t.util_max).map((p) => p.m.name)
  const lowInput = per.filter((p) => p.s.inputRate != null && p.s.inputRate * 100 < t.input_min).map((p) => p.m.name)

  // タスク外の割合を、期間の最初の月と最後の終わった月で比べる（途中の月は比べない）。
  const thisMonth = periodForDate(base.today, base.closing).label
  const monthly = new Map<string, { all: number; non: number }>()
  for (const f of facts) {
    const k = periodForDate(f.date, base.closing).label
    if (k >= thisMonth) continue
    const v = monthly.get(k) ?? { all: 0, non: 0 }
    v.all += f.hours
    if (!f.rowId) v.non += f.hours
    monthly.set(k, v)
  }
  const ms = [...monthly.keys()].sort()
  const nonShare = (k: string) => monthly.get(k)!.non / monthly.get(k)!.all
  const first = ms[0]
  const last = ms[ms.length - 1]
  const rise = ms.length > 1 ? (nonShare(last) - nonShare(first)) * 100 : null

  const noData = facts.length === 0
  const signals: Array<{ sign: string; metric: string; value: string; hit: boolean | null; move: string }> = [
    {
      sign: '特定の人の稼働が高い',
      metric: `稼働率 > ${t.util_max}%`,
      value: over.join('、') || 'なし',
      hit: noData ? null : over.length > 0,
      move: '担当の再配分、並行して持つ数の上限を決める',
    },
    {
      sign: '特定の分類で見積が甘い',
      metric: `実績÷当初予定の中央値 > ×${t.estimate_max}`,
      value: estBad.map((x) => `${x.c} ×${x.m!.toFixed(2)}`).join('、') || 'なし',
      hit: sum.ratioCount === 0 ? null : estBad.length > 0,
      move: '見積の係数・テンプレ化、着手前レビュー。引き直しが多ければ要件の確定が問題',
    },
    {
      sign: 'タスク外の時間が増えている',
      metric: `タスク外の割合が ${t.non_task_rise}ポイント以上増`,
      value: rise == null ? '終わった月が2つ以上必要' : `${first} ${pct(nonShare(first))} → ${last} ${pct(nonShare(last))}`,
      hit: rise == null ? null : rise >= t.non_task_rise,
      move: '定例会議の棚卸し、問い合わせ窓口の一本化',
    },
    {
      sign: '期限に間に合っていない',
      metric: `期限内完了率 < ${t.ontime_min}%`,
      value: pct(sum.onTimeRate),
      hit: sum.onTimeRate == null ? null : sum.onTimeRate * 100 < t.ontime_min,
      move: '遅れたタスクの引き直し回数と待ち時間を見て、原因を分ける',
    },
    {
      sign: '数字そのものが信用できない',
      metric: `日報入力率 < ${t.input_min}%`,
      value: lowInput.join('、') || 'なし',
      hit: base.days.length === 0 ? null : lowInput.length > 0,
      move: '分析より先に入力の負担を下げる（入力の簡略化・リマインド）',
    },
  ]

  const cat1 = [
    ...new Set([...facts, ...actionFacts].map((f) => f.cats[0]).filter((v): v is string => !!v)),
  ].sort()

  const valueAround = (metric: ActionMetric, from: string, to: string) =>
    metricValue(
      metric,
      actionFacts.filter((f) => f.userId != null && set.has(f.userId)),
      businessDays(from, to, base.today, base.closing.holidays),
      t.hours_per_day,
      ids,
      base.requiredIds,
    )

  const add = async () => {
    const metric: ActionMetric =
      draft.kind === 'share'
        ? { kind: 'share', value: draft.value || cat1[0] }
        : { kind: draft.kind as ActionMetric['kind'] }
    try {
      await api.createAnalysisAction({ started_on: draft.started_on, title: draft.title, note: '', metric })
      setDraft({ ...draft, title: '' })
      await qc.invalidateQueries({ queryKey: ['analysis-actions'] })
    } catch (e) {
      toast.show(e instanceof ApiError ? e.message : '記録できませんでした', 'error')
    }
  }
  const remove = async (id: string, title: string) => {
    if (!window.confirm(`施策の記録「${title}」を削除します。よろしいですか？`)) return
    try {
      await api.deleteAnalysisAction(id)
      await qc.invalidateQueries({ queryKey: ['analysis-actions'] })
    } catch (e) {
      toast.show(e instanceof ApiError ? e.message : '削除できませんでした', 'error')
    }
  }
  const saveThresholds = async () => {
    const next = Object.fromEntries(Object.entries(editing!).map(([k, v]) => [k, Number(v)]))
    if (Object.values(next).some((v) => !Number.isFinite(v) || v <= 0)) {
      toast.show('0より大きい数字を入れてください', 'error')
      return
    }
    try {
      await api.updateOrg({ settings: { analytics: next } })
      await qc.invalidateQueries({ queryKey: ['org'] })
      setEditing(null)
    } catch (e) {
      toast.show(e instanceof ApiError ? e.message : '保存できませんでした', 'error')
    }
  }

  return (
    <div className="space-y-3 px-[22px]">
      <div className="flex flex-wrap items-center gap-4">
        <PeriodSelect base={base} />
        <OutcomeSelectors outcomes={outcomes} />
      </div>
      <TeamToggles members={base.members} team={team} />

      <Panel title="兆候と打ち手" sub="判定は下のしきい値によります。データが足りないものは「判定できない」と出します">
        <div className="overflow-auto">
          <table className="w-full min-w-[640px] border-collapse text-[12px]">
            <thead>
              <tr>
                {['兆候', '見る指標', '今の値', '判定', '打ち手の候補'].map((h) => (
                  <th key={h} className={th}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {signals.map((s) => (
                <tr key={s.sign} className="border-t border-[var(--line2)] align-top">
                  <td className="w-[18%] px-2 py-1.5">{s.sign}</td>
                  <td className="w-[20%] px-2 py-1.5 text-[var(--ink3)]">{s.metric}</td>
                  <td className="w-[24%] px-2 py-1.5">{s.value}</td>
                  <td className={td}>
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[11px]',
                        s.hit == null
                          ? 'bg-[var(--line2)] text-[var(--ink3)]'
                          : s.hit
                            ? 'bg-[#f6ddd3] text-[var(--accent)]'
                            : 'bg-[#d8ecdf] text-[#2c7a4b]',
                      )}
                    >
                      {s.hit == null ? '判定できない' : s.hit ? '▲ 該当' : '問題なし'}
                    </span>
                  </td>
                  <td className="px-2 py-1.5">{s.move}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {isAdmin && (
          <div className="mt-3">
            {editing == null ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setEditing(Object.fromEntries(THRESHOLD_LABELS.map(([k]) => [k, String(t[k])])))}
              >
                しきい値を変える
              </Button>
            ) : (
              <div className="flex flex-wrap items-end gap-3">
                {THRESHOLD_LABELS.map(([k, label]) => (
                  <label key={k} className="text-[11px] text-[var(--ink2)]">
                    {label}
                    <input
                      type="number"
                      step="any"
                      min="0"
                      className={cn(input, 'mt-0.5 block w-32')}
                      value={editing[k]}
                      onChange={(e) => setEditing({ ...editing, [k]: e.target.value })}
                    />
                  </label>
                ))}
                <Button size="sm" onClick={saveThresholds}>
                  保存
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                  やめる
                </Button>
              </div>
            )}
          </div>
        )}
      </Panel>

      <Panel
        title="施策の記録"
        sub="いつ・何をしたかを残すと、開始日の前後4週の値を日報から計算して並べます（上で選んだ対象の人の値）"
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input
            type="date"
            aria-label="開始日"
            className={input}
            value={draft.started_on}
            onChange={(e) => setDraft({ ...draft, started_on: e.target.value })}
          />
          <input
            className={cn(input, 'w-72')}
            aria-label="施策"
            placeholder="施策（例: 定例会議を週1回にする）"
            maxLength={255}
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
          <span className="text-[11px] text-[var(--ink2)]">見る指標:</span>
          <Select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
            <option value="non_task">タスク外の時間の割合</option>
            <option value="share">分類の割合</option>
            <option value="util">稼働率</option>
            <option value="input">日報の入力率</option>
          </Select>
          {draft.kind === 'share' && (
            <Select value={draft.value || cat1[0] || ''} onChange={(e) => setDraft({ ...draft, value: e.target.value })}>
              {cat1.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          )}
          <Button
            size="sm"
            disabled={!draft.title.trim() || !draft.started_on || (draft.kind === 'share' && !cat1.length)}
            onClick={add}
          >
            記録する
          </Button>
        </div>
        {actions.length === 0 ? (
          <div className="text-[12px] text-[var(--ink3)]">まだ記録がありません</div>
        ) : (
          <div className="overflow-auto">
            <table className="w-full border-collapse text-[12px] tabular-nums">
              <thead>
                <tr>
                  {['開始日', '施策', '見る指標', '前4週', '後4週', '記録した人', ''].map((h, i) => (
                    <th key={i} className={th}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {actions.map((a) => {
                  const metric = a.metric as ActionMetric
                  const afterEnd = shift(a.started_on, SPAN_DAYS - 1)
                  const ready = !!actionFactsQ.data
                  const before = ready ? valueAround(metric, shift(a.started_on, -SPAN_DAYS), shift(a.started_on, -1)) : null
                  const after = ready ? valueAround(metric, a.started_on, afterEnd) : null
                  return (
                    <tr key={a.id} className="border-t border-[var(--line2)]">
                      <td className={td}>{a.started_on}</td>
                      <td className="px-2 py-1.5">{a.title}</td>
                      <td className={td}>{metricLabel(metric)}</td>
                      <td className={td}>{pct(before)}</td>
                      <td className={td}>
                        {pct(after)}
                        {afterEnd >= base.today && <span className="ml-1 text-[11px] text-[var(--ink3)]">（途中）</span>}
                      </td>
                      <td className={cn(td, 'text-[var(--ink3)]')}>{a.owner_name || '—'}</td>
                      <td className={td}>
                        {a.can_edit && (
                          <button
                            type="button"
                            className="text-[11px] text-[var(--ink3)] underline"
                            onClick={() => remove(a.id, a.title)}
                          >
                            削除
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  )
}
