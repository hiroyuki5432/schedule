// 個人タブ — 1人の時間の使い方と、アウトプット（タスクと時間・完了・仕掛り）。
import { usePersistentState } from '@/hooks/usePersistentState'
import { Select } from '@/components/ui/Select'
import { EmptyState } from '@/components/ui/EmptyState'
import { TableSkeleton } from '@/components/ui/Skeleton'
import { summarize, timeStats } from '@/lib/outcomes'
import { cn } from '@/lib/format'
import {
  Kpi,
  OutcomeSelectors,
  Panel,
  PeriodSelect,
  WeeklyBars,
  hrs,
  md,
  pct,
  td,
  th,
  useAnalyticsBase,
  useOutcomes,
} from './shared'

export function PersonTab({ currentUserId }: { currentUserId: string }) {
  const base = useAnalyticsBase()
  const outcomes = useOutcomes(base)
  const [stored, setUser] = usePersistentState<string | null>('view:analytics:person', null)
  const userId = stored && base.memberName.has(stored) ? stored : currentUserId

  if (base.error || outcomes.error) {
    return (
      <div className="px-[22px]">
        <EmptyState compact title="読み込めませんでした" body="時間をおいて開き直してください" />
      </div>
    )
  }
  if (base.loading || outcomes.loading) {
    return (
      <div className="px-[22px]">
        <TableSkeleton />
      </div>
    )
  }

  const t = base.thresholds
  const mine = base.facts.filter((f) => f.userId === userId)
  const stats = timeStats(base.facts, base.days, t.hours_per_day, [userId], base.requiredIds)
  const owned = outcomes.list.filter((o) => o.ownerId === userId)
  const sum = summarize(owned, base.range.from, base.range.to)
  const byRow = new Map(outcomes.list.map((o) => [o.rowId, o]))

  // 時間を付けたタスクの一覧（タスク外は分類ごと）
  const perTask = new Map<string, { label: string; rowId: string | null; hours: number }>()
  for (const f of mine) {
    const key = f.rowId ?? `cat:${f.cats[0] ?? ''}`
    const label = f.rowId
      ? (base.tasks.get(f.rowId)?.label ?? '（削除されたタスク）')
      : `タスクなし：${f.cats[0] ?? '（未分類）'}`
    const cur = perTask.get(key) ?? { label, rowId: f.rowId, hours: 0 }
    cur.hours += f.hours
    perTask.set(key, cur)
  }
  const taskRows = [...perTask.values()].sort((a, b) => b.hours - a.hours)

  return (
    <div className="space-y-3 px-[22px]">
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-[12px] text-[var(--ink2)]">
          メンバー:
          <Select value={userId} onChange={(e) => setUser(e.target.value)}>
            {base.members.map((m) => (
              <option key={m.id} value={String(m.id)}>
                {m.name}
                {m.is_active ? '' : '（凍結）'}
              </option>
            ))}
          </Select>
        </label>
        <PeriodSelect base={base} />
        <OutcomeSelectors outcomes={outcomes} />
      </div>

      <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fit,minmax(150px,1fr))]">
        <Kpi label="実績時間" value={hrs(stats.hours)} note={`所定 ${hrs(stats.capacity)}`} />
        <Kpi
          label="稼働率"
          value={pct(stats.util)}
          note="実績 ÷ 所定"
          flag={stats.util != null && stats.util * 100 > t.util_max && `${t.util_max}%を超過`}
        />
        <Kpi
          label="完了タスク"
          value={`${sum.completed.length}件`}
          note={sum.unknownDate.length ? `ほか完了日不明 ${sum.unknownDate.length}件` : '期間内に完了'}
        />
        <Kpi
          label="予実比"
          value={sum.ratio == null ? '—' : `×${sum.ratio.toFixed(2)}`}
          note={`実績 ÷ 当初予定（${sum.ratioCount}件）`}
          flag={sum.ratio != null && sum.ratio > t.estimate_max && '見積より超過'}
        />
        <Kpi label="期限内完了率" value={pct(sum.onTimeRate)} note={`当初の期限と比較（${sum.onTimeCount}件）`} />
        <Kpi
          label="日報入力率"
          value={pct(stats.inputRate)}
          note="日報のある稼働日"
          flag={stats.inputRate != null && stats.inputRate * 100 < t.input_min && '数字が下ぶれしている可能性'}
        />
      </div>

      <Panel
        title="週ごとの時間の内訳"
        sub={`日報の分類別。タスク外の時間 ${pct(stats.nonTaskShare)}・1日に付けるタスク数の平均 ${stats.fragmentation?.toFixed(1) ?? '—'}`}
      >
        <WeeklyBars base={base} facts={mine} people={1} />
      </Panel>

      <Panel title="時間を使ったタスク（アウトプットと時間）" sub="この人が期間内に日報を付けたもの。時間の多い順">
        {taskRows.length === 0 ? (
          <EmptyState compact title="この期間の日報がありません" />
        ) : (
          <div className="max-h-[360px] overflow-auto">
            <table className="w-full border-collapse text-[12px] tabular-nums">
              <thead className="sticky top-0 bg-[var(--surface)]">
                <tr>
                  <th className={th}>タスク</th>
                  <th className={th}>担当</th>
                  <th className={cn(th, 'text-right')}>時間</th>
                  <th className={cn(th, 'text-right')}>割合</th>
                  <th className={th}>状況</th>
                </tr>
              </thead>
              <tbody>
                {taskRows.map((r) => {
                  const o = r.rowId ? byRow.get(r.rowId) : undefined
                  const owner = o?.ownerId
                  return (
                    <tr key={r.rowId ?? r.label} className="border-t border-[var(--line2)]">
                      <td className={cn(td, 'max-w-[360px] truncate', !r.rowId && 'italic text-[var(--ink3)]')} title={r.label}>
                        {r.label}
                      </td>
                      <td className={td}>
                        {!o ? '—' : owner === userId ? '本人' : owner ? (base.memberName.get(owner) ?? '—') : '担当なし'}
                      </td>
                      <td className={cn(td, 'text-right')}>{hrs(r.hours)}</td>
                      <td className={cn(td, 'text-right text-[var(--ink3)]')}>{pct(r.hours / (stats.hours || 1))}</td>
                      <td className={td}>
                        {o ? (o.done ? `完了${o.completedOn ? `（${md(o.completedOn)}）` : ''}` : '未完了') : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title="完了タスク（担当分）"
        sub="当初の予定・期限は、完了より前の週次の記録のうち最も古いもの。記録が無いものは比べない"
      >
        {sum.completed.length === 0 ? (
          <EmptyState
            compact
            title="この期間に完了と分かるタスクはありません"
            body={
              sum.unknownDate.length
                ? `完了しているが日付が分からないタスクが ${sum.unknownDate.length}件あります`
                : undefined
            }
          />
        ) : (
          <div className="overflow-auto">
            <table className="w-full border-collapse text-[12px] tabular-nums">
              <thead>
                <tr>
                  {['ID', 'タスク', '分類', '当初予定', '実績', '差', '引き直し', '当初期限', '完了日', '納期', '完了日の決め方'].map(
                    (h) => (
                      <th key={h} className={th}>
                        {h}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {[...sum.completed]
                  .sort((a, b) => a.completedOn!.localeCompare(b.completedOn!))
                  .map((o) => {
                    const diff = o.origPlanned && o.actual > 0 ? o.actual / o.origPlanned - 1 : null
                    const late = o.origDue ? o.completedOn! > o.origDue : null
                    return (
                      <tr key={o.rowId} className="border-t border-[var(--line2)]">
                        <td className={td}>{o.key}</td>
                        <td className={cn(td, 'max-w-[240px] truncate')} title={o.title}>
                          {o.title}
                        </td>
                        <td className={td}>{o.category}</td>
                        <td className={td}>{o.origPlanned == null ? '不明' : hrs(o.origPlanned)}</td>
                        <td className={td}>{hrs(o.actual)}</td>
                        <td
                          className={cn(td, diff != null && diff > t.estimate_max - 1 && 'font-semibold text-[var(--accent)]')}
                        >
                          {diff == null ? '—' : `${diff >= 0 ? '+' : ''}${Math.round(diff * 100)}%`}
                        </td>
                        <td className={td}>{o.replans}</td>
                        <td className={td}>{md(o.origDue)}</td>
                        <td className={td}>{md(o.completedOn)}</td>
                        <td className={cn(td, late && 'text-[var(--accent)]')}>
                          {late == null ? '—' : late ? '遅れ' : '期限内'}
                        </td>
                        <td className={cn(td, 'text-[var(--ink3)]')}>{o.basis}</td>
                      </tr>
                    )
                  })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="仕掛り中（担当分）" sub={`実績があって未完了のもの ${sum.wip.length}件。今の状態（期間の指定に関係なく）`}>
        {sum.wip.length === 0 ? (
          <EmptyState compact title="仕掛り中のタスクはありません" />
        ) : (
          <div className="overflow-auto">
            <table className="w-full border-collapse text-[12px] tabular-nums">
              <thead>
                <tr>
                  {['ID', 'タスク', '実績が付いた最初の週', '実績', '今の予定', '当初予定'].map((h) => (
                    <th key={h} className={th}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sum.wip.map((o) => (
                  <tr key={o.rowId} className="border-t border-[var(--line2)]">
                    <td className={td}>{o.key}</td>
                    <td className={cn(td, 'max-w-[280px] truncate')} title={o.title}>
                      {o.title}
                    </td>
                    <td className={td}>{md(o.firstActualWeek)}</td>
                    <td className={td}>{hrs(o.actual)}</td>
                    <td className={td}>{hrs(o.planned)}</td>
                    <td className={td}>{o.origPlanned == null ? '不明' : hrs(o.origPlanned)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  )
}
