// 月次計画: 週次グリッドの予定を月度ごとに 指図 × 担当 で集計し、担当が確定、
// マネージャが🔒する。時間はここでは入力しない（直すなら週次グリッド）。
import { Fragment, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as api from '@/api/client'
import { PageHeader } from '@/components/PageHeader'
import { Button } from '@/components/ui/Button'
import { MonthlyPlanSettingsModal } from '@/components/settings/MonthlyPlanSettingsModal'
import { StdHoursModal } from '@/components/settings/StdHoursModal'
import { useAuth } from '@/hooks/useAuth'
import { cn } from '@/lib/format'
import { ApiError } from '@/lib/http'
import { toast } from '@/lib/toast'
import {
  buildPlanTable,
  formatPlanHours,
  rowTotal,
  NO_MEMBER,
  shiftPeriod,
  stdGap,
  type Hours,
  type PlanBlock,
  type PlanTable,
  type Value,
} from '@/lib/monthlyPlan'
import type { MonthlyMember, MonthlyPlan } from '@/types/monthlyPlan'

const TIP = [
  '計画：担当が確定した値。— は未確定',
  '予定：週次グリッドの予定を、この月度の週だけ足した今の値。計画と違うとオレンジ',
  '実績：別の Excel から取り込みます（準備中）',
  '差分：実績 − 計画',
  '確定の取消・やり直しは締め日まで',
  '週は、週の始まりの日が入る月度に数えます',
].join('\n')

const md = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`

export function MonthlyPlanPage() {
  const { user } = useAuth()
  // null = 今の月度（サーバが締め日から決める）。
  const [period, setPeriod] = useState<string | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [showStd, setShowStd] = useState(false)

  const plan = useQuery({
    queryKey: ['monthly-plan', period],
    queryFn: () => api.getMonthlyPlan(period),
  })
  const settings = useQuery({
    queryKey: ['monthly-plan-settings'],
    queryFn: api.getMonthlyPlanSettings,
  })

  const data = plan.data
  const current = data?.period
  const isAdmin = user?.role === 'admin'

  const qc = useQueryClient()
  const act = useMutation({
    mutationFn: (run: () => Promise<MonthlyPlan>) => run(),
    onSuccess: (next) => qc.setQueryData(['monthly-plan', period], next),
    // できない理由はサーバが日本語で返す。
    onError: (e) => toast.show(e instanceof ApiError ? e.message : '操作できませんでした。', 'error'),
    onSettled: () => qc.invalidateQueries({ queryKey: ['monthly-plan'] }),
  })

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="月次計画"
        subtitle={data ? `${md(data.start)}〜${md(data.end)}・締め日 ${md(data.close_date)}` : undefined}
        actions={
          <>
            {current && (
              <div className="flex items-center gap-1">
                <Button variant="outline" aria-label="前の月" onClick={() => setPeriod(shiftPeriod(current, -1))}>
                  ‹
                </Button>
                <span className="min-w-[96px] text-center text-[14px] font-semibold">
                  {current.slice(0, 4)}年{Number(current.slice(5))}月度{data?.lock ? ' 🔒' : ''}
                </span>
                <Button variant="outline" aria-label="次の月" onClick={() => setPeriod(shiftPeriod(current, 1))}>
                  ›
                </Button>
              </div>
            )}
            {isAdmin && data && (
              <Button variant="outline" onClick={() => setShowStd(true)}>
                標準稼働時間
              </Button>
            )}
            {isAdmin && (
              <Button variant="outline" onClick={() => setShowSettings(true)} disabled={!settings.data}>
                設定
              </Button>
            )}
            <Button variant="outline" disabled title="準備中">
              実績を取り込む（Excel）
            </Button>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-auto px-[22px] pb-8">
        {plan.isError && (
          <div className="text-[13px] text-[var(--ink3)]">月次計画を読み込めませんでした。</div>
        )}
        {data && !data.configured && (
          <div className="text-[13px] text-[var(--ink2)]">
            {isAdmin
              ? '指図の列がまだ決まっていません。「設定」で選んでください。'
              : '指図の列がまだ決まっていません。管理者に設定を依頼してください。'}
          </div>
        )}
        {data?.configured && data.rows.length === 0 && (
          <div className="text-[13px] text-[var(--ink2)]">この月度の予定はまだありません。</div>
        )}
        {data?.configured && data.rows.length > 0 && (
          <Table
            table={buildPlanTable(data)}
            plan={data}
            userId={Number(user?.id)}
            isAdmin={isAdmin}
            busy={act.isPending}
            onAct={(run) => act.mutate(run)}
          />
        )}
      </div>
      {showStd && data && (
        <StdHoursModal fiscalYear={data.std.fiscal_year} onClose={() => setShowStd(false)} />
      )}
      {showSettings && settings.data && (
        <MonthlyPlanSettingsModal settings={settings.data} onClose={() => setShowSettings(false)} />
      )}
    </div>
  )
}

function Table({
  table,
  plan,
  userId,
  isAdmin,
  busy,
  onAct,
}: {
  table: PlanTable
  plan: MonthlyPlan
  userId: number
  isAdmin: boolean
  busy: boolean
  onAct: (run: () => Promise<MonthlyPlan>) => void
}) {
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const toggle = (key: string) =>
    setClosed((s) => {
      const next = new Set(s)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const members = new Map(plan.members.map((m) => [m.id, m]))
  // 合計の計画は、全員が確定するまで一部の人の分だけになる。
  const partial = !plan.lock && plan.members.some((m) => m.status === 'draft')

  // highlight: 担当ごとの欄だけ、計画と今の予定の違いに色を付ける（合計欄は付けない）。
  const four = (v: Value | undefined, highlight: boolean, muted = false) => (
    <>
      <td className="w-12 min-w-12 border-l border-[var(--line)] px-1.5 text-right">
        {v?.plan !== undefined ? (
          <span
            className={muted ? 'text-[var(--ink3)]' : undefined}
            title={muted ? '未確定の人の分は含みません' : undefined}
          >
            {formatPlanHours(v.plan)}
          </span>
        ) : v ? (
          <span className="text-[var(--ink3)]">—</span>
        ) : null}
      </td>
      <td
        className={cn(
          'w-12 min-w-12 px-1.5 text-right',
          highlight && v?.plan !== undefined && v.plan !== v.hours && 'bg-[#fdf0e9] text-[#b5562f]',
        )}
      >
        {formatPlanHours(v?.hours)}
      </td>
      <td className="w-12 min-w-12 px-1.5" />
      <td className="w-12 min-w-12 px-1.5" />
    </>
  )

  const cells = (hours: Hours) => (
    <>
      {table.columns.map((c) => (
        <Fragment key={c.id}>{four(hours[c.id], c.id !== NO_MEMBER)}</Fragment>
      ))}
      {four(Object.keys(hours).length ? rowTotal(hours) : undefined, false, partial)}
    </>
  )

  const small = 'rounded-[7px] px-2 py-0.5 text-[11px]'
  const link = 'text-[11px] font-normal text-[var(--ink3)] underline hover:text-[var(--ink)]'
  const pill = 'rounded-full px-2 py-px text-[11px] font-normal'
  const confirmedOn = (m: MonthlyMember) => {
    const d = new Date(m.confirmed_at ?? '')
    return (
      <span className={cn(pill, 'bg-[var(--line2)] text-[var(--ink2)]')}>
        確定 {d.getMonth() + 1}/{d.getDate()}
      </span>
    )
  }
  const cancelLink = (
    <button
      type="button"
      className={link}
      disabled={busy}
      title={`締め日（${md(plan.close_date)}）まで取り消せます`}
      onClick={() => onAct(() => api.cancelMonthlyPlan(plan.period))}
    >
      取消
    </button>
  )

  const confirmButton = (label: string, missing: string[]) => (
    <Button
      size="sm"
      className={small}
      disabled={busy || missing.length > 0}
      title={missing.length ? `指図が空の行があります：${missing.join('、')}` : undefined}
      onClick={() => onAct(() => api.confirmMonthlyPlan(plan.period))}
    >
      {label}
    </Button>
  )

  // ボタンは本人の列にだけ出す（サーバも本人の分しか確定しない）。
  const memberControl = (m: MonthlyMember) => {
    const mine = m.id === userId
    if (plan.lock) return m.confirmed_at ? confirmedOn(m) : null
    if (m.status === 'draft') {
      return mine ? (
        confirmButton('確定', m.missing_code)
      ) : (
        <span className={cn(pill, 'bg-[var(--line2)] text-[var(--ink3)]')}>未確定</span>
      )
    }
    if (!plan.open) return confirmedOn(m)
    if (m.status === 'stale') {
      return mine ? (
        <>
          {confirmButton('再確定', m.missing_code)}
          {cancelLink}
        </>
      ) : (
        <span className={cn(pill, 'bg-[#fdf0e9] text-[#b5562f]')}>予定が変わった</span>
      )
    }
    return (
      <>
        {confirmedOn(m)}
        {mine && cancelLink}
      </>
    )
  }

  const lockMonth = () => {
    const loose = table.total[NO_MEMBER]?.hours
    const note = loose ? `\n担当が空の ${loose} 時間は、計画に入りません。` : ''
    const noStd = plan.std.hours === null ? `\n標準稼働時間は未入力です（あとで入れれば表示されます）。` : ''
    if (window.confirm(`この月度を確定します。${note}${noStd}\nよろしいですか？`))
      onAct(() => api.lockMonthlyPlan(plan.period))
  }

  const totalControl = plan.lock ? (
    <>
      <span className={cn(pill, 'bg-[#d8ecdf] text-[#2c7a4b]')}>
        🔒 {plan.lock.locked_by_name}
      </span>
      {isAdmin && plan.open && (
        <button
          type="button"
          className={link}
          disabled={busy}
          title={`締め日（${md(plan.close_date)}）まで解除できます`}
          onClick={() => onAct(() => api.unlockMonthlyPlan(plan.period))}
        >
          解除
        </button>
      )}
    </>
  ) : isAdmin ? (
    <Button
      size="sm"
      className={small}
      disabled={busy || !plan.can_lock}
      title={plan.lock_blocker || 'この月度の計画と指図の対応を固定します'}
      onClick={lockMonth}
    >
      🔒 確定
    </Button>
  ) : null

  // 担当なしの列には標準が無い。合計の標準は、表に出ている人数分。
  const std = plan.std.hours
  const people = table.columns.filter((c) => c.id !== NO_MEMBER).length
  const stdTip =
    std === null
      ? ''
      : `${plan.std.fiscal_year}年度の式：${plan.std.formula}\n稼働日 ${plan.std.days}日。合計は ${people} 人分`
  const signed = (v: number | undefined) =>
    v === undefined ? null : (
      <span className={v > 0 ? 'text-[#b5562f]' : v < 0 ? 'text-[#2c7a4b]' : 'text-[var(--ink3)]'}>
        {v > 0 ? '+' : ''}
        {formatPlanHours(v) || '0'}
      </span>
    )
  const stdColumns = [
    ...table.columns.map((c) => ({
      key: c.id,
      std: c.id === NO_MEMBER || std === null ? null : std,
      total: table.total[c.id] as Value | undefined,
    })),
    {
      key: -1,
      std: std === null ? null : std * people,
      // 一部の人の計画だけで差を出すと読み違える。
      total: partial ? { hours: rowTotal(table.total).hours } : rowTotal(table.total),
    },
  ]
  const stdRow = (values: (c: (typeof stdColumns)[number]) => React.ReactNode[]) =>
    stdColumns.map((c) => (
      <Fragment key={c.key}>
        {values(c).map((v, i) => (
          <td key={i} className={cn('px-1.5 text-right', i === 0 && 'border-l border-[var(--line)]')}>
            {v}
          </td>
        ))}
      </Fragment>
    ))
  const info = (tip: string) => (
    <span
      className="ml-1 inline-block h-3.5 w-3.5 cursor-help rounded-full border border-current text-center text-[10px] leading-3"
      title={tip}
      aria-label={tip}
    >
      i
    </span>
  )

  const block = (b: PlanBlock, rowClass: string) => (
    <Fragment key={b.key}>
      <tr className={cn('border-b border-[var(--line2)] font-semibold', rowClass)}>
        <td className="py-1 pl-2 pr-3">
          <button
            type="button"
            className="flex items-center gap-1.5 text-left"
            aria-expanded={!closed.has(b.key)}
            onClick={() => toggle(b.key)}
          >
            <span className="w-3 text-[var(--ink3)]">{closed.has(b.key) ? '▸' : '▾'}</span>
            {b.code ?? b.label}
            {b.code && <span className="font-normal text-[var(--ink3)]">{b.label}</span>}
          </button>
        </td>
        {cells(b.hours)}
      </tr>
      {!closed.has(b.key) &&
        b.lines.map((l) => (
          <tr key={l.key} className="border-b border-[var(--line2)] text-[var(--ink2)]">
            <td className="py-1 pl-7 pr-3">{l.name}</td>
            {cells(l.hours)}
          </tr>
        ))}
    </Fragment>
  )

  return (
    <div className="inline-block max-w-full overflow-x-auto rounded-[10px] border border-[var(--line)] bg-[var(--surface)] align-top">
      <table className="border-collapse whitespace-nowrap text-[13px] tabular-nums">
        <thead>
          <tr className="border-b border-[var(--line)]">
            <th />
            {table.columns.map((c) => {
              const m = members.get(c.id)
              return (
                <th
                  key={c.id}
                  colSpan={4}
                  className="border-l border-[var(--line)] px-1.5 py-1.5 text-left font-semibold"
                >
                  <span className="flex items-center gap-1.5">
                    {c.name}
                    {m && memberControl(m)}
                  </span>
                </th>
              )
            })}
            <th colSpan={4} className="border-l border-[var(--line)] px-1.5 text-left font-semibold">
              <span className="flex items-center gap-1.5">
                合計
                {totalControl}
              </span>
            </th>
          </tr>
          <tr className="border-b border-[var(--line)] text-[11px] text-[var(--ink3)]">
            <th className="min-w-[220px] px-2 py-1 text-left font-medium">
              指図 / タスク（時間）
              <span
                className="ml-1 inline-block h-3.5 w-3.5 cursor-help rounded-full border border-current text-center text-[10px] leading-3"
                title={TIP}
                aria-label={TIP}
              >
                i
              </span>
            </th>
            {[...table.columns, { id: -1 }].map((c) => (
              <Fragment key={c.id}>
                <th className="border-l border-[var(--line)] px-1.5 text-right font-medium">計画</th>
                <th className="px-1.5 text-right font-medium">予定</th>
                <th className="px-1.5 text-right font-medium">実績</th>
                <th className="px-1.5 text-right font-medium">差分</th>
              </Fragment>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.blocks.map((b) => block(b, b.code ? '' : 'bg-[#fbece6]'))}
          <tr className="border-b border-t border-[var(--line)] font-semibold">
            <td className="px-2 py-1">有効工数 計</td>
            {cells(table.validTotal)}
          </tr>
          {block(table.invalid, 'text-[var(--ink2)]')}
          <tr className="border-t-2 border-[var(--line)] font-bold">
            <td className="px-2 py-1.5">総計（有効＋無効）</td>
            {cells(table.total)}
          </tr>
          {std === null ? (
            <tr className="border-t border-[var(--line2)] text-[var(--ink3)]">
              <td className="px-2 py-1">標準稼働時間</td>
              <td
                colSpan={(table.columns.length + 1) * 4}
                className="border-l border-[var(--line)] px-2 py-1 text-[12px]"
              >
                {plan.std.reason}
              </td>
            </tr>
          ) : (
            <>
              <tr className="border-t border-[var(--line2)] bg-[#f7f9fb] text-[var(--ink2)]">
                <td className="px-2 py-1">
                  標準稼働時間
                  {info(stdTip)}
                </td>
                {stdRow((c) => {
                  const h = c.std === null ? null : formatPlanHours(c.std) || '0'
                  return [h, h, h, null]
                })}
              </tr>
              <tr className="border-t border-[var(--line2)]">
                <td className="px-2 py-1">
                  標準との差
                  {info('総計 − 標準稼働時間。プラスは超過、マイナスは余力')}
                </td>
                {stdRow((c) => {
                  if (c.std === null) return [null, null, null, null]
                  const g = stdGap(c.total, c.std)
                  return [signed(g.plan), signed(g.hours), null, null]
                })}
              </tr>
            </>
          )}
        </tbody>
      </table>
    </div>
  )
}
