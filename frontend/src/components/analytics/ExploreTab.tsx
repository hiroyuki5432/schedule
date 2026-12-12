// 自由分析 — 日報の時間を、好きな軸でツリーに束ね・開いて掘り下げ・絞り込む。
//
// 軸（どの列を中心に見るか）・掘り下げる順・絞り込み・期間の組み合わせを「ビュー」と
// して名前を付けて保存・共有できる。軸はコードに固定せず、開いた時点の
// シートの列・日報の分類の段から作る（lib/analytics.ts）ので、列や分類を増やしても
// 作り直しは要らない。
//
// シートの列の値は、ダッシュボードと同じく画面の関数（shownValue: ステータス・参照・
// 数式も画面どおり）で求める。サーバは日報を (人, 日, タスク, 分類) でまとめて返すだけ。
import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as api from '@/api/client'
import { useMembers, useOrg, useSheets, useWeekStartWeekday } from '@/hooks/useSheets'
import { useScheduleData } from '@/hooks/useScheduleData'
import { useComputedValues } from '@/hooks/useComputedValues'
import { usePersistentState } from '@/hooks/usePersistentState'
import { Card, CardBody } from '@/components/ui/Card'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { EmptyState } from '@/components/ui/EmptyState'
import { TableSkeleton } from '@/components/ui/Skeleton'
import { shownValue } from '@/lib/dashboard'
import { ApiError } from '@/lib/http'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/format'
import {
  MEASURES,
  PERIODS,
  periodKey,
  toFacts,
  buildDims,
  buildTree,
  expandedTo,
  defaultConfig,
  displayValue,
  filterFacts,
  fmtMeasure,
  groupFacts,
  isSpecial,
  measureOf,
  periodLabel,
  pinnedDims,
  reconcileConfig,
  resolvePeriod,
  withColNames,
} from '@/lib/analytics'
import type { Dim, DimGroup, Fact, Group, Measure, Period, TreeNode, ViewConfig } from '@/lib/analytics'
import type { AnalysisView } from '@/types/api'

const TOP_N = 10
const MAX_COLS = 60
const GROUP_ORDER: DimGroup[] = ['分類', 'シートの列', 'タスク', '人', '時間']

/** 比べるときは列名の控え（colNames）を除く — 列名が変わっただけで「変更あり」にしない。
 *  キーの順序も無視する（DB の JSONB はキーを並べ替えて返す）。 */
const sameCfg = (a: unknown, b: unknown) => {
  const strip = (c: unknown) => stableJson({ ...(c as object), colNames: undefined })
  return strip(a) === strip(b)
}
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(',')}}`
  }
  return JSON.stringify(v)
}

export function ExploreTab() {
  const qc = useQueryClient()
  const weekStartWeekday = useWeekStartWeekday()
  const orgQ = useOrg()
  const closing = useMemo(() => orgQ.data?.settings?.closing ?? {}, [orgQ.data])
  const membersQ = useMembers()
  const members = useMemo(() => membersQ.data ?? [], [membersQ.data])
  const sheetsQ = useSheets()
  const sheets = useMemo(() => (sheetsQ.data ?? []).filter((s) => !s.is_master), [sheetsQ.data])
  const viewsQ = useQuery({ queryKey: ['analysis-views'], queryFn: api.getAnalysisViews })
  const views = useMemo(() => viewsQ.data ?? [], [viewsQ.data])

  const [viewId, setViewId] = usePersistentState<string | null>('view:analytics:viewId', null)
  const [stored, setStored] = usePersistentState<ViewConfig | null>('view:analytics:cfg', null)
  const [openFilter, setOpenFilter] = useState<string | null>(null)
  // ツリーの開閉（値の道のり）と、「ほか N件」を開いたところ
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [more, setMore] = useState<Set<string>>(new Set())
  const [newName, setNewName] = useState('')
  const [newShared, setNewShared] = useState(false)
  const [busy, setBusy] = useState(false)

  const levelsGuess = ['大分類', '中分類']
  const sheetId = stored?.sheetId ?? sheets[0]?.id ?? null
  const period: Period = stored?.period ?? defaultConfig(levelsGuess, null).period
  const range = useMemo(
    () => resolvePeriod(period, new Date(), weekStartWeekday, closing),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(period), weekStartWeekday, JSON.stringify(closing)],
  )
  const factsQ = useQuery({
    queryKey: ['analytics-worklog', range.from, range.to],
    queryFn: () => api.getWorklogFacts(range.from, range.to),
    enabled: !!orgQ.data,
  })
  const levels = factsQ.data?.category_levels ?? levelsGuess

  // シートの列の値（画面どおり）
  const grid = useScheduleData({ sheetId: sheetId ?? undefined, weekStartWeekday, members, asOfWeek: null })
  const { computedValue } = useComputedValues(grid.columns, members)
  const memberName = useMemo(() => new Map(members.map((m) => [String(m.id), m.name])), [members])

  const facts: Fact[] = useMemo(() => toFacts(factsQ.data?.facts), [factsQ.data])

  const dims = useMemo(() => {
    const tasks = new Map(
      (factsQ.data?.tasks ?? []).map((t) => [
        String(t.id),
        { sheetId: String(t.sheet_id), parentId: t.parent_row_id == null ? null : String(t.parent_row_id), label: t.label },
      ]),
    )
    const sheetName = new Map((sheetsQ.data ?? []).map((s) => [String(s.id), s.name]))
    const models = new Map(grid.rows.map((m) => [String(m.row.id), m]))
    const columns = grid.columns.map((c) => ({ id: String(c.id), name: c.name }))
    const colById = new Map(grid.columns.map((c) => [String(c.id), c]))
    const cache = new Map<string, string | undefined>()
    return buildDims({
      memberName: (id) => memberName.get(id),
      levels,
      weekStartWeekday,
      closing,
      task: (id) => tasks.get(id),
      sheetName: (id) => sheetName.get(id),
      columns,
      colValue: (colId, rowId) => {
        const k = `${colId}:${rowId}`
        if (cache.has(k)) return cache.get(k)
        const m = models.get(rowId)
        const col = colById.get(colId)
        const v = m && col ? shownValue(m, col, memberName, computedValue) : undefined
        cache.set(k, v)
        return v
      },
    })
  }, [factsQ.data, sheetsQ.data, grid.rows, grid.columns, memberName, computedValue, levels, weekStartWeekday, closing])
  const dimMap = useMemo(() => new Map(dims.map((d) => [d.key, d])), [dims])

  const ready = !!factsQ.data && !grid.loading && !!sheetsQ.data
  const { cfg, notes } = useMemo(() => {
    if (!ready) return { cfg: stored ?? defaultConfig(levels, sheetId), notes: [] as string[] }
    return reconcileConfig(stored ?? defaultConfig(levels, sheetId), dimMap, levels, sheetId)
  }, [ready, stored, dimMap, levels, sheetId])

  const current = views.find((v) => String(v.id) === viewId) ?? null
  const dirty = current ? !sameCfg(stored ?? cfg, current.config) : true
  const columnsForNames = useMemo(() => grid.columns.map((c) => ({ id: String(c.id), name: c.name })), [grid.columns])

  const resetTree = () => {
    setOpen(new Set())
    setMore(new Set())
  }
  /** keepTree: 段の並びが変わらない操作（指標・列の軸・期間）は開閉を保つ。 */
  const update = (fn: (c: ViewConfig) => void, keepTree = false) => {
    const next: ViewConfig = JSON.parse(JSON.stringify(cfg))
    fn(next)
    setStored(withColNames(next, columnsForNames))
    if (!keepTree) resetTree()
  }

  const openView = (v: AnalysisView | null) => {
    setViewId(v ? String(v.id) : null)
    setStored(v ? (v.config as unknown as ViewConfig) : null)
    resetTree()
    setOpenFilter(null)
  }

  const save = async (asNew: boolean) => {
    const config = withColNames(cfg, columnsForNames) as unknown as Record<string, unknown>
    setBusy(true)
    try {
      if (!asNew && current) {
        const v = await api.updateAnalysisView(String(current.id), { name: current.name, shared: current.shared, config })
        toast.show(`ビュー「${v.name}」を上書き保存しました`, 'success')
      } else {
        const v = await api.createAnalysisView({ name: newName, shared: newShared, config })
        setViewId(String(v.id))
        setNewName('')
        toast.show(`ビュー「${v.name}」を保存しました${v.shared ? '（組織全員に共有）' : ''}`, 'success')
      }
      await qc.invalidateQueries({ queryKey: ['analysis-views'] })
    } catch (e) {
      toast.show(e instanceof ApiError ? e.message : 'ビューを保存できませんでした', 'error')
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!current || !window.confirm(`ビュー「${current.name}」を削除します。よろしいですか？`)) return
    try {
      await api.deleteAnalysisView(String(current.id))
      await qc.invalidateQueries({ queryKey: ['analysis-views'] })
      setViewId(null)
      toast.show(`ビュー「${current.name}」を削除しました`, 'success')
    } catch (e) {
      toast.show(e instanceof ApiError ? e.message : 'ビューを削除できませんでした', 'error')
    }
  }

  // --- 結果 -------------------------------------------------------------------
  // 値を1つに絞った軸はツリーの段から外す（条件を外せば戻る）。
  const axisKeys = useMemo(() => {
    const kept = cfg.rows.filter((k) => !(cfg.filters[k]?.length === 1))
    return kept.length ? kept : cfg.rows
  }, [cfg])
  const axes = useMemo(() => axisKeys.map((k) => dimMap.get(k)).filter((d): d is Dim => !!d), [axisKeys, dimMap])
  const pinned = pinnedDims(cfg, [])
  const list = useMemo(() => (ready ? filterFacts(facts, dimMap, cfg, []) : []), [ready, facts, dimMap, cfg])
  const totalHours = list.reduce((s, f) => s + f.hours, 0)
  const treeRows = useMemo(() => buildTree(list, axes, open, more, TOP_N), [list, axes, open, more])
  const colDim = cfg.col ? dimMap.get(cfg.col) : undefined
  const colKeys = useMemo(() => (colDim ? groupFacts(list, colDim).map((g) => g.key) : []), [list, colDim])

  const dimLabel = (k: string) => dimMap.get(k)?.label ?? k
  const mv = (fs: Fact[]) => measureOf(fs, cfg.measure, totalHours)
  const maxTop = Math.max(1e-9, ...treeRows.filter((r): r is TreeNode => r.kind === 'node' && r.level === 0).map((r) => r.hours))
  const toggle = (path: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (!next.delete(path)) next.add(path)
      return next
    })
  /** この行の値（上の段の値も）で絞る。 */
  const pin = (node: TreeNode) => {
    update((c) => {
      node.values.forEach((v, i) => (c.filters[axisKeys[i]] = [v]))
    })
  }

  const dimOptions = (exclude: string[]) =>
    GROUP_ORDER.map((grp) => {
      const ds = dims.filter((d) => d.group === grp && !exclude.includes(d.key))
      if (!ds.length) return null
      return (
        <optgroup key={grp} label={grp}>
          {ds.map((d) => (
            <option key={d.key} value={d.key}>
              {d.label}
            </option>
          ))}
        </optgroup>
      )
    })

  if (sheetsQ.isLoading || viewsQ.isLoading) {
    return (
      <div className="px-[22px]">
        <TableSkeleton />
      </div>
    )
  }

  return (
    <div className="pb-10">
      <div className="space-y-3 px-[22px]">
        {/* ビュー */}
        <Card>
          <CardBody className="space-y-0 py-2">
            <Row label="ビュー">
              <Select
                value={current ? String(current.id) : ''}
                onChange={(e) => openView(views.find((v) => String(v.id) === e.target.value) ?? null)}
              >
                <option value="">（保存していない見方）</option>
                {views.map((v) => (
                  <option key={v.id} value={String(v.id)}>
                    {v.name}
                    {v.shared ? '（共有）' : ''}
                  </option>
                ))}
              </Select>
              {current && (
                <span className="text-[11px] text-[var(--ink3)]">
                  {current.shared ? '組織全員に共有' : '自分だけ'}・作成: {current.owner_name || '—'}
                </span>
              )}
              {current && dirty && <Pill warn>未保存の変更あり</Pill>}
              <span className="flex-1" />
              <Button
                size="sm"
                variant="outline"
                disabled={!current || !current.can_edit || !dirty || busy}
                title={current && !current.can_edit ? '他の人が作ったビューは上書きできません。名前を付けて保存してください' : ''}
                onClick={() => save(false)}
              >
                上書き保存
              </Button>
              <input
                className="w-44 rounded-[9px] border border-[var(--line)] px-2.5 py-1.5 text-[12px]"
                placeholder="新しいビューの名前"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                maxLength={255}
              />
              <label className="flex items-center gap-1 text-[11px] text-[var(--ink2)]">
                <input type="checkbox" checked={newShared} onChange={(e) => setNewShared(e.target.checked)} />
                組織全員に共有
              </label>
              <Button size="sm" disabled={!newName.trim() || busy} onClick={() => save(true)}>
                名前を付けて保存
              </Button>
              <Button size="sm" variant="ghost" disabled={!current || !current.can_edit} onClick={remove}>
                削除
              </Button>
            </Row>

            {/* 軸 */}
            <Row label="行の軸" hint="掘り下げる順">
              <div className="flex flex-wrap items-center gap-1.5">
                {cfg.rows.map((k, i) => (
                  <span key={k} className="flex items-center gap-1">
                    {i > 0 && <span className="text-[var(--ink3)]">→</span>}
                    <span
                      className={cn(
                        'inline-flex items-center gap-0.5 rounded-full border py-0.5 pl-2.5 pr-1 text-[12px]',
                        axisKeys.includes(k)
                          ? 'border-[var(--line)] bg-[var(--canvas)]'
                          : 'border-dashed border-[var(--line)] text-[var(--ink3)]',
                      )}
                    >
                      {i + 1}. {dimLabel(k)}
                      <ChipBtn
                        title="前へ"
                        disabled={i === 0}
                        onClick={() => update((c) => ([c.rows[i - 1], c.rows[i]] = [c.rows[i], c.rows[i - 1]]))}
                      >
                        ‹
                      </ChipBtn>
                      <ChipBtn
                        title="後へ"
                        disabled={i === cfg.rows.length - 1}
                        onClick={() => update((c) => ([c.rows[i + 1], c.rows[i]] = [c.rows[i], c.rows[i + 1]]))}
                      >
                        ›
                      </ChipBtn>
                      <ChipBtn
                        title="この軸を外す"
                        disabled={cfg.rows.length === 1}
                        onClick={() => update((c) => void c.rows.splice(i, 1))}
                      >
                        ×
                      </ChipBtn>
                    </span>
                  </span>
                ))}
              </div>
              <Select
                value=""
                onChange={(e) => e.target.value && update((c) => void c.rows.push(e.target.value))}
              >
                <option value="">＋ 軸を足す</option>
                {dimOptions(cfg.rows)}
              </Select>
            </Row>
            <Row label="列の軸">
              <Select value={cfg.col ?? ''} onChange={(e) => update((c) => void (c.col = e.target.value || null), true)}>
                <option value="">なし</option>
                {dimOptions(['task'])}
              </Select>
              <Label>指標</Label>
              <Select value={cfg.measure} onChange={(e) => update((c) => void (c.measure = e.target.value as Measure), true)}>
                {Object.entries(MEASURES).map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </Select>
              <Label>期間</Label>
              <Select
                value={periodKey(cfg.period)}
                onChange={(e) =>
                  update((c) => {
                    const hit = PERIODS.find(([k]) => k === e.target.value)
                    c.period = hit ? hit[1] : { kind: 'fixed', from: range.from, to: range.to }
                  }, true)
                }
              >
                {PERIODS.map(([k, p]) => (
                  <option key={k} value={k}>
                    {periodLabel(p)}
                  </option>
                ))}
                <option value="fixed">日付を指定</option>
              </Select>
              {cfg.period.kind === 'fixed' && (
                <>
                  <DateInput value={cfg.period.from} onChange={(v) => update((c) => void (c.period = { kind: 'fixed', from: v, to: range.to }), true)} />
                  〜
                  <DateInput value={cfg.period.to} onChange={(v) => update((c) => void (c.period = { kind: 'fixed', from: range.from, to: v }), true)} />
                </>
              )}
              <span className="text-[11px] text-[var(--ink3)]">
                {range.from} 〜 {range.to}
                {cfg.period.kind !== 'fixed' && '（開いた日から数える）'}
              </span>
              {sheets.length > 1 && (
                <>
                  <Label>列の元</Label>
                  <Select
                    value={sheetId ?? ''}
                    title="「シートの列」の軸をどのシートから取るか"
                    onChange={(e) => update((c) => void (c.sheetId = e.target.value))}
                  >
                    {sheets.map((s) => (
                      <option key={s.id} value={String(s.id)}>
                        {s.name}
                      </option>
                    ))}
                  </Select>
                </>
              )}
            </Row>

            {/* 絞り込み */}
            <Row label="絞り込み">
              <Toggle on={cfg.members.length === 0} onClick={() => update((c) => void (c.members = []))}>
                全員
              </Toggle>
              {members
                .filter((m) => m.is_active || cfg.members.includes(String(m.id)))
                .map((m) => {
                  const id = String(m.id)
                  const on = cfg.members.includes(id)
                  return (
                    <Toggle
                      key={id}
                      on={on}
                      onClick={() =>
                        update((c) => void (c.members = on ? c.members.filter((x) => x !== id) : [...c.members, id]))
                      }
                    >
                      {m.name}
                    </Toggle>
                  )
                })}
              {Object.entries(cfg.filters).map(([k, vals]) => (
                <span
                  key={k}
                  className="inline-flex cursor-pointer items-center gap-0.5 rounded-full border border-[#cce3fd] bg-[#eef4fc] py-0.5 pl-2.5 pr-1 text-[12px]"
                  onClick={() => setOpenFilter(k)}
                  title="押すと値を選び直せます"
                >
                  {dimLabel(k)}: {vals.length === 0 ? '（なし）' : vals.slice(0, 3).map((v) => displayValue(k, v, new Set())).join('、')}
                  {vals.length > 3 && ` ほか${vals.length - 3}`}
                  <ChipBtn
                    title="条件を外す"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (openFilter === k) setOpenFilter(null)
                      update((c) => void delete c.filters[k])
                    }}
                  >
                    ×
                  </ChipBtn>
                </span>
              ))}
              <Select value="" onChange={(e) => e.target.value && setOpenFilter(e.target.value)}>
                <option value="">＋ 条件</option>
                {dimOptions(Object.keys(cfg.filters))}
              </Select>
            </Row>
            {openFilter && dimMap.has(openFilter) && (
              <FilterEditor
                dim={dimMap.get(openFilter)!}
                candidates={groupFacts(filterFacts(facts, dimMap, cfg, [], openFilter), dimMap.get(openFilter)!)}
                selected={cfg.filters[openFilter]}
                onChange={(vals) =>
                  update((c) => {
                    if (vals == null) delete c.filters[openFilter]
                    else c.filters[openFilter] = vals
                  })
                }
                onClose={() => setOpenFilter(null)}
              />
            )}
          </CardBody>
        </Card>

        {notes.length > 0 && (
          <div className="rounded-[10px] border border-[#f1c9b8] bg-[#fbeee8] px-4 py-2.5 text-[12px] text-[var(--accent)]">
            {notes.map((n) => (
              <div key={n}>⚠ {n}</div>
            ))}
            <div className="mt-1 text-[var(--ink2)]">保存し直すまで、ビューの設定そのものは変わりません。</div>
          </div>
        )}

        {/* 結果 */}
        <Card>
          <CardBody>
            {factsQ.isError ? (
              <EmptyState
                compact
                title="日報を読み込めませんでした"
                body={factsQ.error instanceof ApiError ? factsQ.error.message : '時間をおいて開き直してください'}
              />
            ) : !ready || axes.length === 0 ? (
              <TableSkeleton />
            ) : (
              <>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <div className="text-[14px] font-semibold">{MEASURES[cfg.measure]}</div>
                  <div className="text-[11px] text-[var(--ink3)]">
                    {periodLabel(cfg.period)}（{range.from}〜{range.to}）・日報 {list.reduce((s, f) => s + f.count, 0)}件・
                    {fmtMeasure(totalHours, 'hours')}
                  </div>
                  <span className="flex-1" />
                  {axes.length > 1 && (
                    <>
                      <span className="text-[11px] text-[var(--ink2)]">表示:</span>
                      {axes.slice(1).map((_, i) => (
                        <Button key={i} size="sm" variant="outline" onClick={() => setOpen(expandedTo(list, axes, i + 2))}>
                          {i + 2}段目まで
                        </Button>
                      ))}
                      <Button size="sm" variant="ghost" onClick={() => setOpen(new Set())}>
                        1段目だけ
                      </Button>
                    </>
                  )}
                </div>

                {list.length === 0 ? (
                  <EmptyState
                    compact
                    title="該当する日報がありません"
                    body={
                      Object.keys(cfg.filters).length || cfg.members.length
                        ? '絞り込みの条件に合う日報がありません。条件の値が今のデータに無い可能性があります'
                        : 'この期間に入力された日報がありません。期間を広げてください'
                    }
                  />
                ) : (
                  <div className="overflow-auto">
                    {colKeys.length > MAX_COLS && (
                      <div className="mb-1 text-[11px] text-[var(--accent)]">
                        列の軸の値が {colKeys.length} 個あるため、先頭の {MAX_COLS} 個だけ表にしています（合計は全部の値で計算）
                      </div>
                    )}
                    <table className="w-full border-collapse text-[12px] tabular-nums">
                      <thead>
                        <tr className="text-[11px] text-[var(--ink2)]">
                          <th className="sticky left-0 bg-[var(--surface)] px-2 py-1.5 text-left font-medium">
                            {axes.map((d) => d.label).join(' › ')}
                          </th>
                          {colDim &&
                            colKeys.slice(0, MAX_COLS).map((k) => (
                              <th key={k} className="whitespace-nowrap px-2 py-1.5 text-right font-medium">
                                {displayValue(colDim.key, k, pinned)}
                              </th>
                            ))}
                          <th className="px-2 py-1.5 text-right font-medium">合計</th>
                          <th className="w-[140px]" />
                          <th className="whitespace-nowrap px-2 py-1.5 text-right font-medium">親に対して</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {treeRows.map((r) =>
                          r.kind === 'more' ? (
                            <tr key={`more:${r.path}`} className="border-t border-[var(--line2)]">
                              <td className="sticky left-0 bg-[var(--surface)] px-2 py-1">
                                <span className="inline-flex items-center">
                                  <Guides guides={r.guides} level={r.level} last />
                                  <button
                                    className="text-[var(--green)] underline"
                                    onClick={() => setMore(new Set(more).add(r.path))}
                                  >
                                    ほか {r.count}件（{fmtMeasure(mv(r.facts), cfg.measure)}）を表示
                                  </button>
                                </span>
                              </td>
                              <td colSpan={colKeys.slice(0, MAX_COLS).length + 4} />
                            </tr>
                          ) : (
                            <tr
                              key={r.path}
                              className={cn(
                                'group h-[30px] border-t border-[var(--line2)] hover:bg-[#f3f7f4]',
                                r.level === 0 && 'font-semibold',
                                !r.leaf && 'cursor-pointer',
                              )}
                              onClick={() => !r.leaf && toggle(r.path)}
                            >
                              <td className="sticky left-0 whitespace-nowrap bg-[var(--surface)] px-2 group-hover:bg-[#f3f7f4]">
                                <span className="inline-flex items-center gap-1">
                                  <Guides guides={r.guides} level={r.level} last={r.last} />
                                  {r.leaf ? (
                                    <span className="w-[18px] text-center text-[var(--ink3)]">·</span>
                                  ) : (
                                    <button
                                      type="button"
                                      aria-expanded={r.open}
                                      aria-label={r.open ? '閉じる' : '開く'}
                                      className="h-[18px] w-[18px] rounded-[4px] border border-[var(--line)] text-[10px] leading-4 text-[var(--ink2)] hover:border-[var(--green)]"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        toggle(r.path)
                                      }}
                                    >
                                      {r.open ? '▾' : '▸'}
                                    </button>
                                  )}
                                  <span
                                    className={cn('inline-block max-w-[300px] truncate', isSpecial(r.key) && 'italic text-[var(--ink3)]')}
                                    title={r.key}
                                  >
                                    {displayValue(axes[r.level].key, r.key, new Set([...pinned, ...axisKeys.slice(0, r.level)]))}
                                  </span>
                                  {!r.leaf && <span className="text-[11px] font-normal text-[var(--ink3)]">{r.childCount}</span>}
                                </span>
                              </td>
                              {colDim &&
                                colKeys.slice(0, MAX_COLS).map((k) => {
                                  const fs = r.facts.filter((f) => colDim.get(f) === k)
                                  return (
                                    <td key={k} className={cn('px-2 text-right', !fs.length && 'text-[var(--ink3)]')}>
                                      {fs.length ? fmtMeasure(mv(fs), cfg.measure) : '·'}
                                    </td>
                                  )
                                })}
                              <td className="px-2 text-right font-semibold">{fmtMeasure(mv(r.facts), cfg.measure)}</td>
                              <td className="px-1">
                                <div
                                  className="h-2 rounded-r-[3px] bg-[var(--green-l)]"
                                  style={{ width: `${Math.max(1, (r.hours / maxTop) * 100)}%` }}
                                />
                              </td>
                              <td className="px-2 text-right text-[11px] font-normal text-[var(--ink3)]">
                                {Math.round((r.hours / (r.parentHours || 1)) * 100)}%
                              </td>
                              <td className="whitespace-nowrap px-1 text-right font-normal">
                                <button
                                  type="button"
                                  className="invisible text-[11px] text-[var(--green)] group-hover:visible focus-visible:visible"
                                  title="この値だけの表にする（絞り込みに追加）"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    pin(r)
                                  }}
                                >
                                  この値で絞る
                                </button>
                              </td>
                            </tr>
                          ),
                        )}
                        <tr className="border-t-2 border-[var(--line)] font-semibold">
                          <td className="sticky left-0 bg-[var(--surface)] px-2 py-1.5">合計</td>
                          {colDim &&
                            colKeys.slice(0, MAX_COLS).map((k) => (
                              <td key={k} className="px-2 py-1.5 text-right">
                                {fmtMeasure(mv(list.filter((f) => colDim.get(f) === k)), cfg.measure)}
                              </td>
                            ))}
                          <td className="px-2 py-1.5 text-right">{fmtMeasure(mv(list), cfg.measure)}</td>
                          <td colSpan={3} />
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  )
}

/** ツリーの罫線。上の段は縦線を続けるか、直前の段は ├ か └。 */
function Guides({ guides, level, last }: { guides: boolean[]; level: number; last: boolean }) {
  if (level === 0) return null
  return (
    <>
      {guides.map((on, i) => (
        <span key={i} className="relative inline-block h-[30px] w-[22px]">
          {on && <span className="absolute bottom-0 left-[10px] top-0 border-l border-[#d9d3c3]" />}
        </span>
      ))}
      <span className="relative inline-block h-[30px] w-[22px]">
        <span className={cn('absolute left-[10px] top-0 border-l border-[#d9d3c3]', last ? 'h-[15px]' : 'h-full')} />
        <span className="absolute left-[10px] top-[15px] w-[10px] border-t border-[#d9d3c3]" />
      </span>
    </>
  )
}

// --- 小さな部品 ----------------------------------------------------------------
function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-dashed border-[var(--line2)] py-2 last:border-b-0">
      <div className="w-20 shrink-0 text-[11px] leading-tight text-[var(--ink2)]">
        {label}
        {hint && <div className="text-[10px] text-[var(--ink3)]">（{hint}）</div>}
      </div>
      {children}
    </div>
  )
}

function Label({ children }: { children: React.ReactNode }) {
  return <span className="ml-2 text-[11px] text-[var(--ink2)]">{children}</span>
}

function Pill({ children, warn }: { children: React.ReactNode; warn?: boolean }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px]',
        warn ? 'bg-[#f6ddd3] text-[var(--accent)]' : 'bg-[var(--line2)] text-[var(--ink2)]',
      )}
    >
      {children}
    </span>
  )
}

function ChipBtn(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className="px-1 text-[var(--ink3)] hover:text-[var(--ink)] disabled:opacity-30 disabled:hover:text-[var(--ink3)]"
    />
  )
}

function Toggle({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'rounded-full border px-2.5 py-0.5 text-[12px]',
        on ? 'border-[var(--green)] bg-[var(--green)] text-white' : 'border-[var(--line)] bg-[var(--surface)] text-[var(--ink2)]',
      )}
    >
      {children}
    </button>
  )
}

function DateInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <input
      type="date"
      className="rounded-[9px] border border-[var(--line)] px-2 py-1 text-[12px]"
      value={value}
      onChange={(e) => e.target.value && onChange(e.target.value)}
    />
  )
}

/** 条件の値を選ぶ。候補は「この条件以外を当てたときに出てくる値」。 */
function FilterEditor({
  dim,
  candidates,
  selected,
  onChange,
  onClose,
}: {
  dim: Dim
  candidates: Group[]
  /** undefined = 絞り込まない（全部含む）。 */
  selected: string[] | undefined
  /** null = 条件を外す（全部含む）。 */
  onChange: (vals: string[] | null) => void
  onClose: () => void
}) {
  const values = candidates.map((g) => g.key)
  // 保存した値が今のデータに無くても、黙って消さずに見せる。
  const stale = (selected ?? []).filter((v) => !values.includes(v))
  const all = [...values, ...stale]
  const isOn = (v: string) => !selected || selected.includes(v)
  const toggle = (v: string) => {
    const next = all.filter((x) => (x === v ? !isOn(x) : isOn(x)))
    onChange(next.length === all.length && stale.length === 0 ? null : next)
  }
  return (
    <div className="my-2 rounded-[10px] border border-[#cce3fd] bg-[#f7fafe] px-3 py-2">
      <div className="mb-1.5 flex items-center gap-3 text-[12px]">
        <b>{dim.label} — 含める値</b>
        <button className="text-[var(--green)] underline" onClick={() => onChange(null)}>
          すべて
        </button>
        <button className="text-[var(--green)] underline" onClick={() => onChange([])}>
          すべて外す
        </button>
        <span className="flex-1" />
        <button className="text-[var(--ink2)]" onClick={onClose}>
          閉じる
        </button>
      </div>
      <div className="flex max-h-48 flex-wrap gap-x-4 gap-y-1 overflow-auto">
        {all.map((v) => (
          <label key={v} className="flex items-center gap-1 text-[12px]">
            <input type="checkbox" checked={isOn(v)} onChange={() => toggle(v)} />
            <span className={cn(isSpecial(v) && 'italic text-[var(--ink3)]')}>{v}</span>
            {stale.includes(v) && <span className="text-[10px] text-[var(--accent)]">（今のデータに無い値）</span>}
            {!stale.includes(v) && (
              <span className="text-[10px] text-[var(--ink3)]">
                {fmtMeasure(candidates.find((g) => g.key === v)?.hours ?? 0, 'hours')}
              </span>
            )}
          </label>
        ))}
      </div>
    </div>
  )
}
