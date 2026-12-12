// 組織タブ — 時間配分の偏りと推移、見積の当たり具合、メンバーの一覧（名前順）。
import { EmptyState } from '@/components/ui/EmptyState'
import { TableSkeleton } from '@/components/ui/Skeleton'
import { periodForDate } from '@/lib/period'
import { median, summarize, timeStats } from '@/lib/outcomes'
import { cn } from '@/lib/format'
import { TeamToggles, useTeam } from './team'
import {
  Kpi,
  Legend,
  OutcomeSelectors,
  Panel,
  PeriodSelect,
  SERIES,
  WeeklyBars,
  hrs,
  pct,
  td,
  th,
  topCategories,
  useAnalyticsBase,
  useOutcomes,
} from './shared'

const RAMP = ['#f4f8fd', '#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac']

export function OrgTab() {
  const base = useAnalyticsBase()
  const outcomes = useOutcomes(base)
  const team = useTeam(base.activeIds)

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

  const ids = team.ids
  const set = new Set(ids)
  const facts = base.facts.filter((f) => f.userId != null && set.has(f.userId))
  const t = base.thresholds
  const stats = timeStats(base.facts, base.days, t.hours_per_day, ids, base.requiredIds)
  const tasks = outcomes.list.filter((o) => o.ownerId != null && set.has(o.ownerId))
  const sum = summarize(tasks, base.range.from, base.range.to)
  const cats = topCategories(facts)

  const members = base.members.filter((m) => set.has(String(m.id)))
  const share = members.map((m) => {
    const v = cats.names.map(() => 0)
    for (const f of facts) if (f.userId === String(m.id)) v[cats.of(f)] += f.hours
    const total = v.reduce((a, b) => a + b, 0)
    return { m, v, total }
  })

  const months = new Map<string, number[]>()
  for (const f of facts) {
    const k = periodForDate(f.date, base.closing).label
    let v = months.get(k)
    if (!v) {
      v = cats.names.map(() => 0)
      months.set(k, v)
    }
    v[cats.of(f)] += f.hours
  }

  const rated = sum.completed.filter((o) => o.origPlanned && o.actual > 0)
  const byCategory = [...new Set(rated.map((o) => o.category))].sort().map((c) => {
    const list = rated.filter((o) => o.category === c)
    return { c, list, m: median(list.map((o) => o.actual / o.origPlanned!))! }
  })
  const LO = 0.4
  const HI = 2
  const x = (v: number) => `${((Math.min(HI, Math.max(LO, v)) - LO) / (HI - LO)) * 100}%`

  return (
    <div className="space-y-3 px-[22px]">
      <div className="flex flex-wrap items-center gap-4">
        <PeriodSelect base={base} />
        <OutcomeSelectors outcomes={outcomes} />
      </div>
      <TeamToggles members={base.members} team={team} />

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
        <Kpi
          label="期限内完了率"
          value={pct(sum.onTimeRate)}
          note={`当初の期限と比較（${sum.onTimeCount}件）`}
          flag={sum.onTimeRate != null && sum.onTimeRate * 100 < t.ontime_min && `${t.ontime_min}%未満`}
        />
        <Kpi
          label="日報入力率"
          value={pct(stats.inputRate)}
          note="日報を付ける人の平均"
          flag={stats.inputRate != null && stats.inputRate * 100 < t.input_min && '数字が下ぶれしている可能性'}
        />
      </div>

      {facts.length === 0 ? (
        <Panel title="日報">
          <EmptyState compact title="この期間の日報がありません" />
        </Panel>
      ) : (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(460px,100%),1fr))]">
          <Panel title="人 × 分類" sub="各人の時間の何割がどこへ行っているか。濃いほど割合が高い">
            <div className="overflow-auto">
              <table className="w-full border-separate border-spacing-0.5 text-[11px] tabular-nums">
                <thead>
                  <tr>
                    <th />
                    {cats.names.map((c) => (
                      <th key={c} className="px-1 text-center font-medium text-[var(--ink2)]">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {share.map(({ m, v, total }) => (
                    <tr key={m.id}>
                      <td className="whitespace-nowrap pr-2 text-right">{m.name}</td>
                      {v.map((h, i) => {
                        const p = total ? h / total : 0
                        const k = Math.min(RAMP.length - 1, Math.floor(p / 0.1))
                        return (
                          <td
                            key={i}
                            className="rounded-[3px] py-1.5 text-center"
                            style={{ background: RAMP[k], color: k >= 4 ? '#fff' : undefined }}
                            title={`${m.name} × ${cats.names[i]}: ${hrs(h)}`}
                          >
                            {total ? pct(p) : '—'}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="月ごとの時間配分の推移" sub="対象の人の合計に占める割合（月は締め日どおり）">
            <Legend names={cats.names} />
            <div className="space-y-2">
              {[...months.entries()].sort().map(([k, v]) => {
                const total = v.reduce((a, b) => a + b, 0)
                return (
                  <div key={k} className="flex items-center gap-2">
                    <span className="w-14 text-right text-[11px] text-[var(--ink2)]">{k}</span>
                    <div className="flex h-7 flex-1 gap-0.5">
                      {v.map((h, i) =>
                        h > 0 ? (
                          <div
                            key={i}
                            className="flex items-center justify-center overflow-hidden rounded-[2px] text-[10px] font-semibold text-white"
                            style={{ width: `${(h / total) * 100}%`, background: SERIES[i] }}
                            title={`${k} ${cats.names[i]}: ${pct(h / total)}（${hrs(h)}）`}
                          >
                            {h / total >= 0.09 ? pct(h / total) : ''}
                          </div>
                        ) : null,
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </Panel>

          <Panel title="全体の週ごとの時間">
            <WeeklyBars base={base} facts={facts} people={ids.length} />
          </Panel>

          <Panel
            title={`見積の当たり具合（${outcomes.categoryColumn?.name ?? '分類'}別）`}
            sub="完了タスクごとの 実績 ÷ 当初予定（点）と中央値（太線）。×1.0 より右は見積が甘い"
          >
            {byCategory.length === 0 ? (
              <EmptyState
                compact
                title="比べられる完了タスクがありません"
                body="当初の予定は週次の記録から取ります。記録が増えると表示されます"
              />
            ) : (
              <div className="space-y-1">
                {byCategory.map(({ c, list, m }) => (
                  <div key={c} className="flex items-center gap-2">
                    <span className="w-28 truncate text-right text-[11px]" title={c}>
                      {c}
                    </span>
                    <div className="relative h-7 flex-1">
                      <div className="absolute bottom-0 top-0 border-l border-[var(--ink)]" style={{ left: x(1) }} />
                      {list.map((o) => (
                        <span
                          key={o.rowId}
                          className="absolute top-2.5 h-2.5 w-2.5 -translate-x-1/2 rounded-full border border-white bg-[#257de0] opacity-60"
                          style={{ left: x(o.actual / o.origPlanned!) }}
                          title={`${o.key} ${o.title}\n当初 ${hrs(o.origPlanned!)} → 実績 ${hrs(o.actual)}`}
                        />
                      ))}
                      <span className="absolute top-1 h-5 w-[3px] -translate-x-1/2 rounded bg-[var(--ink)]" style={{ left: x(m) }} />
                    </div>
                    <span className={cn('w-24 text-[11px] tabular-nums', m > t.estimate_max && 'font-semibold text-[var(--accent)]')}>
                      ×{m.toFixed(2)}（{list.length}件）
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      )}

      <Panel title="メンバー一覧" sub="名前の順。順位を付ける並べ替えは置いていません">
        <div className="overflow-auto">
          <table className="w-full border-collapse text-[12px] tabular-nums">
            <thead>
              <tr>
                {['メンバー', '実績', '稼働率', 'タスク外', '完了', '予実比', '期限内', '仕掛り', '日報入力率'].map((h) => (
                  <th key={h} className={th}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...members]
                .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
                .map((m) => {
                  const id = String(m.id)
                  const s = timeStats(base.facts, base.days, t.hours_per_day, [id], base.requiredIds)
                  const o = summarize(
                    outcomes.list.filter((x) => x.ownerId === id),
                    base.range.from,
                    base.range.to,
                  )
                  const warn = 'font-semibold text-[var(--accent)]'
                  return (
                    <tr key={id} className="border-t border-[var(--line2)]">
                      <td className={td}>{m.name}</td>
                      <td className={td}>{hrs(s.hours)}</td>
                      <td className={cn(td, s.util != null && s.util * 100 > t.util_max && warn)}>{pct(s.util)}</td>
                      <td className={td}>{pct(s.nonTaskShare)}</td>
                      <td className={td}>{o.completed.length}件</td>
                      <td className={cn(td, o.ratio != null && o.ratio > t.estimate_max && warn)}>
                        {o.ratio == null ? '—' : `×${o.ratio.toFixed(2)}`}
                      </td>
                      <td className={td}>{pct(o.onTimeRate)}</td>
                      <td className={td}>{o.wip.length}件</td>
                      <td className={cn(td, s.inputRate != null && s.inputRate * 100 < t.input_min && warn)}>
                        {pct(s.inputRate)}
                      </td>
                    </tr>
                  )
                })}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  )
}
