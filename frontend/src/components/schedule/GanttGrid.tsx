// The continuous weekly gantt grid.
//
//  Layout = three horizontal zones inside one scroll container:
//   1. PINNED (sticky-left): ID (key_value + milestone/delete) + 件名 (title).
//      Only these stay put during horizontal scroll, so the gantt stays usable
//      on narrow viewports.
//   2. ATTR block (scrolls): 担当 / ステータス / custom columns / 予定計.
//   3. WEEK area (scrolls, virtualized): ~1yr of thin weekly columns.
//  Colored cells = phase color where hours > 0; numbers overlaid; change-points
//  in accent color; milestone diamonds at boundaries; today/as-of line.
//  Clicking a week cell turns it into an inline <input>; Enter/blur saves.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { useCellRange, selectionStyle } from '@/hooks/useCellRange'
import type { CellEdit } from '@/hooks/useCellRange'
import { ID_CELL, parseCellText, parseTsv } from '@/lib/cellRange'
import { NoteMark, monthCellKey, noteHoverProps, noteKey, noteTip, weekCellKey } from '@/components/CellNotes'
import { FillHandle } from '@/components/FillHandle'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { ScheduleRowModel } from '@/hooks/useScheduleData'
import { InlineCell } from '@/components/schedule/InlineCell'
import { ColumnHeaderMenu } from '@/components/schedule/ColumnHeaderMenu'
import { ContextMenu } from '@/components/ui/ContextMenu'
import { ColumnSettingsModal } from '@/components/settings/ColumnSettingsModal'
import type { MenuAnchor } from '@/components/ui/ContextMenu'
import { filterKindOf } from '@/lib/colFilter'
import type { ColFilter, ColFilterOptions } from '@/lib/colFilter'
import { ID_COL_KEY, defaultColWidth, fitWidth, useColumnWidths } from '@/lib/colWidth'
import { useComputedValues } from '@/hooks/useComputedValues'
import { Avatar } from '@/components/ui/Avatar'
import { Badge } from '@/components/ui/Badge'
import { FilterIcon, PlusIcon } from '@/components/ui/icons'
import { isComputed } from '@/lib/computed'
import { cn, fmtHours, normalizeDateForSort } from '@/lib/format'
import { toast } from '@/lib/toast'
import { fmtISO, fmtMD, parseDate } from '@/lib/dates'
import type { WeekCell } from '@/lib/gantt'
import type { StatusBadge } from '@/lib/status'
import type { CellNote, CellValue, Column, Member, Row } from '@/types/api'

const ROW_H = 38
const FOOT_H = 34 // sticky 週計 (per-week totals) footer
const ADD_H = 34 // 一覧の末尾に常にある「＋ 新規行」の行
const YEAR_H = 18 // year band above the month numbers
const MONTH_H = 28 // month-number band
const HEAD_H = YEAR_H + MONTH_H
// Default width of the ID column (key_value + ◇ milestone + tree toggle + dep /
// add / delete buttons). Now only a DEFAULT — the header has a drag handle and
// the override lives in the shared width map under ID_COL_KEY.
const ID_W_DEFAULT = 176
const TOTAL_W = 60 // 予定計 column
const ACTUAL_W = 60 // 実績計 column
const DIFF_W = 60 // 差（予定−実績）column
const PROG_W = 66 // 進捗 column (手入力%、ビハインド色)
const PACE_W = 70 // 予実差 column (進捗 − 予定上の想定%、前倒し/遅延)

// The trailing summary columns. They follow the attribute columns and can be
// frozen too: the freeze count covers [attribute cols…, summary cols…], so the
// freeze can extend up to 進捗.
const SUMMARY_COLS = [
  { key: 'plan', w: TOTAL_W, label: '予定計' },
  { key: 'actual', w: ACTUAL_W, label: '実績計' },
  { key: 'diff', w: DIFF_W, label: '差' },
  { key: 'prog', w: PROG_W, label: '進捗' },
  { key: 'pace', w: PACE_W, label: '予実差' },
] as const
type SummaryDescriptor = (typeof SUMMARY_COLS)[number]

/** Round to 1 decimal for compact hour totals. */
const round1 = (x: number) => Math.round(x * 10) / 10
const round2 = (x: number) => Math.round(x * 100) / 100

/** Human delay text from an actual−planned day count (+ = late). */
function delayText(delay: number | null): string {
  if (delay == null) return ''
  if (delay > 0) return `${delay}日 遅れ`
  if (delay < 0) return `${-delay}日 前倒し`
  return '予定通り'
}

/** Escape user-entered text before it goes into the tooltip's innerHTML.
 *  Task IDs / phase names are free text, so an unescaped 「<img onerror=…>」 would
 *  otherwise run on hover. */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Milestone tooltip: planned vs actual date + delay (plain text). */
function milestoneTip(cell: WeekCell): string {
  if (!cell.milestoneMarker && !cell.milestoneActual) return ''
  const p = cell.msPlannedDate ? fmtMD(parseDate(cell.msPlannedDate)) : '—'
  const label = cell.phaseLabel ? `${cell.phaseLabel}：` : ''
  if (cell.msActualDate) {
    const a = fmtMD(parseDate(cell.msActualDate))
    return `${label}予定 ${p} ／ 実績 ${a}（${delayText(cell.msDelayDays)}）`
  }
  return `${label}予定 ${p}（${cell.milestoneDone ? '達成' : '未達成'}）`
}

// ---- Client-side sorting (Feature 1) ----------------------------------------
type SortDir = 'asc' | 'desc'
// A column key is the column id, or the synthetic ID (key_value) key.
type SortKey = string
const SORT_ID: SortKey = '__id__'

export interface SortState {
  key: SortKey
  dir: SortDir
}

/** Resolve the comparable value for a row under a given sort key. */
function sortValueFor(
  model: ScheduleRowModel,
  key: SortKey,
  column: Column | undefined,
  members: Member[],
  computedValue: (column: Column, row: Row) => string | null,
): string | number {
  if (key === SORT_ID) return model.keyValue ?? ''
  // Summary columns (予定計/実績計/差/進捗/予実差) are computed, not real columns —
  // sort by their derived numbers. '' sorts empty rows last.
  switch (key) {
    case 'plan':
      return model.gantt.plannedSum
    case 'actual':
      return model.gantt.actualSum
    case 'diff':
      return model.gantt.plannedSum - model.gantt.actualSum
    case 'prog':
      return model.progress ?? ''
    case 'pace': {
      const hasPlan = model.gantt.plannedSum > 0
      return model.progress != null && hasPlan
        ? model.progress - model.expectedPct * 100
        : ''
    }
  }
  if (!column) return ''
  if (column.type === 'status') {
    // Sort by the resolved/display badge label.
    return model.status?.label ?? ''
  }
  if (column.type === 'member') {
    const id = model.row.data[column.id]
    const m = members.find((x) => String(x.id) === String(id ?? ''))
    return m?.name ?? ''
  }
  if (isComputed(column)) {
    return computedValue(column, model.row) ?? ''
  }
  const v = model.row.data[column.id]
  if (v == null || v === '') return ''
  if (column.type === 'number') {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
  }
  // Date columns: treat a literal placeholder dash as empty so 「-」 sorts last.
  if (column.type === 'date') return normalizeDateForSort(v)
  return String(v)
}

function compareValues(a: string | number, b: string | number): number {
  // Empty values sort last regardless of direction handling at the call site.
  const aEmpty = a === '' || a == null
  const bEmpty = b === '' || b == null
  if (aEmpty && bEmpty) return 0
  if (aEmpty) return 1
  if (bEmpty) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a).localeCompare(String(b), 'ja')
}

function SortArrow({ dir }: { dir: SortDir | null }) {
  if (!dir) return null
  return <span className="ml-0.5 text-[9px] leading-none">{dir === 'asc' ? '▲' : '▼'}</span>
}

/** Display string for a cell, used only to measure content width. */
function measureValue(
  c: Column,
  r: ScheduleRowModel,
  members: Member[],
  computedValue: (column: Column, row: Row) => string | null,
): string {
  if (c.type === 'member') {
    const id = r.row.data[c.id]
    return members.find((m) => String(m.id) === String(id ?? ''))?.name ?? ''
  }
  if (c.type === 'status') return r.status?.label ?? ''
  if (isComputed(c)) return computedValue(c, r.row) ?? ''
  const v = r.row.data[c.id]
  return v == null ? '' : String(v)
}

export interface WeekEdit {
  rowId: string
  weekStart: string
  /** estimate_hours = 子を持つ親の見積（月表示で親に入れた数字）。 */
  field: 'planned_hours' | 'actual_hours' | 'estimate_hours'
  value: number | null
  /** The value before this edit — lets the page offer 元に戻す (Ctrl+Z). */
  prev: number | null
}

/** A cell address in the week area (row id + week index). */
interface CellRef {
  rowId: string
  wi: number
}

/** The selected rectangle, as display-row and week index bounds (inclusive). */
interface SelRect {
  r0: number
  r1: number
  w0: number
  w1: number
}

/** How many week columns to render beyond the viewport on each side. */
const WEEK_OVERSCAN = 6

interface Props {
  /** 見出しの ⋮ →「この列の設定…」が、この行データを読み直すのに使う。 */
  sheetId: string
  rows: ScheduleRowModel[]
  columns: Column[]
  members: Member[]
  weeks: Date[]
  monthStart: boolean[]
  lineIndex: number
  live: boolean
  weekColWidth: number
  /** 過去の週（基準の週より前）を折りたたむ。見ている週が今日のときだけ効く。 */
  hidePast?: boolean
  /** 'month' aggregates columns into calendar months (cosmetic labels here). */
  viewMode?: 'week' | 'month'
  editable: boolean
  /** How many leading attribute columns stay frozen next to the ID. */
  pinnedCount: number
  /** Draw predecessor→successor dependency lines over the gantt (toggle). */
  showDepLines: boolean
  /** Week being viewed (live or as-of) — for weekly-reset column display. */
  viewedWeekIso?: string
  /** localStorage key to persist/restore the horizontal scroll position. When set
   *  (live view), reopening the sheet resumes the last scroll instead of today. */
  scrollStorageKey?: string
  /** Notification deep-link: scroll to + briefly highlight this task (row id). */
  focusRowId?: string | null
  /** Changes on each notification click so re-clicking the same task re-flashes. */
  focusNonce?: number
  /** 新規行の追加直後など、「この行までスクロールして」の1回きりの指示。
   *  focusRowId と違い、色は付けず、同じ nonce では二度動かない（その後の再描画で
   *  編集中の画面を引き戻さない）。 */
  reveal?: { id: string; nonce: number } | null
  /** Excel-style header filters: current per-column selections + option metadata
   *  (built from the UNFILTERED rows) + a change handler. Keyed by column id. */
  colFilters: Record<string, ColFilter>
  filterOptions: Map<string, ColFilterOptions>
  onColFilterChange: (colId: string, next: ColFilter | undefined) => void
  /** Sort lives on the page (persisted per sheet) so filtering — which can briefly
   *  unmount this grid when nothing matches — never silently drops it
   *  (要望: 昇順のあとに絞り込むと並びが戻る). */
  sort: SortState | null
  onSortChange: (next: SortState | null) => void
  onSaveWeek: (edit: WeekEdit) => void
  /** Range paste / range clear — written in one request instead of per cell. */
  onBulkSaveWeeks: (edits: WeekEdit[]) => void
  onEditRowCell: (row: Row, colId: string, value: CellValue) => void
  onEditRowKey: (row: Row, key: string) => void
  onEditMilestones: (row: Row) => void
  /** Open the full-record view (全項目の編集＋そのタスクの変更履歴). */
  onOpenRecord: (row: Row) => void
  /** Add a subtask (子タスク) under this top-level task. */
  onAddChild: (parentRow: Row) => void
  /** Save the manual progress % for a leaf task (null clears). */
  onEditProgress: (row: Row, value: number | null) => void
  /** Open the dependency (先行タスク) editor for a row. */
  onEditDeps: (row: Row) => void
  onDeleteRow: (row: Row) => void
  /** セルのメモ（「行ID|セル」→ メモ）。 */
  notes?: Map<string, CellNote>
  /** 月表示のみ: 月の列の日付 → その月に入る週の開始日。週のメモを月のセルに
   *  まとめて出すのに使う。 */
  monthWeeks?: Map<string, string[]>
  /** メモを書く／直す（セル: 列ID・'__id__'・'w:YYYY-MM-DD'・'m:YYYY-MM'）。 */
  onEditNote?: (row: Row, cellKey: string) => void
  onDeleteNote?: (row: Row, cellKey: string) => void
  /** 行の上／下に挿入（要望: Excel の「行の挿入」）。 */
  onInsertRow?: (row: Row, where: 'above' | 'below') => void
  /** ドラッグで行を並べ替える（基準の行の前／後ろへ）。親は子ごと動く。 */
  onMoveRow?: (row: Row, targetRowId: string, pos: 'before' | 'after') => void
  /** 属性セルの範囲の書き込み（貼り付け・消去・フィル）。 */
  onAttrEdits?: (edits: CellEdit[], label: string) => void
  /** 末尾の「＋ 新規行」。押すと空の行を末尾に足す。 */
  onAddRow?: () => void
  /** 親タスクの「◯月まで内訳確定」（until = 期間の月の1日、null で取り消し）。 */
  onSetBreakdown?: (row: Row, until: string | null) => void
  /** 右クリックに出す確定の候補（今月・来月）。 */
  breakdownChoices?: Array<{ label: string; until: string }>
  /** 列（週／月）ごとの稼働上限 h（人数×稼働日×1日の時間）。未設定なら出さない。
   *  週計がこれを超えたら、フッターに「+◯h」を赤で出す。 */
  capacity?: number[]
  /** たたんでいる親の行ID。「全部たたむ／開く」が画面側にあるので、状態も画面が持つ。 */
  collapsed: Set<string>
  onCollapsedChange: Dispatch<SetStateAction<Set<string>>>
}

interface EditingCell {
  rowId: string
  wi: number
  /** Typed character that opened the editor (Excel-style type-to-replace). */
  seed?: string
}

export function GanttGrid({
  sheetId,
  rows,
  columns,
  members,
  weeks,
  monthStart,
  lineIndex,
  live,
  weekColWidth,
  hidePast = false,
  viewMode = 'week',
  editable,
  pinnedCount,
  showDepLines,
  viewedWeekIso,
  scrollStorageKey,
  focusRowId,
  focusNonce,
  reveal,
  colFilters,
  filterOptions,
  onColFilterChange,
  sort,
  onSortChange,
  onSaveWeek,
  onBulkSaveWeeks,
  onEditRowCell,
  onEditRowKey,
  onEditMilestones,
  onOpenRecord,
  onAddChild,
  onEditProgress,
  onEditDeps,
  onDeleteRow,
  notes,
  onEditNote,
  monthWeeks,
  onDeleteNote,
  onInsertRow,
  onMoveRow,
  onAttrEdits,
  onAddRow,
  onSetBreakdown,
  breakdownChoices,
  capacity,
  collapsed,
  onCollapsedChange: setCollapsed,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const didScrollRef = useRef(false)
  // The hover tooltip is driven through a ref, NOT state: it used to be a
  // useState set from every week cell's onMouseMove, which re-rendered the whole
  // grid (all virtual rows × all visible week columns) on every pointer move —
  // the main reason the board felt heavy once the sheet grew.
  const tipRef = useRef<HTMLDivElement>(null)
  const showTip = useCallback((x: number, y: number, html: string) => {
    const el = tipRef.current
    if (!el) return
    el.innerHTML = html
    el.style.transform = `translate(${x}px, ${y}px)`
    el.style.visibility = 'visible'
  }, [])
  const hideTip = useCallback(() => {
    const el = tipRef.current
    if (el) el.style.visibility = 'hidden'
  }, [])
  const [editing, setEditing] = useState<EditingCell | null>(null)
  // Excel-style range selection over the week cells: an anchor plus a moving
  // focus corner. Drag with the mouse, extend with Shift+arrows.
  const [sel, setSel] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  // Set while the mouse is down inside the week area. `moved` (set once the
  // pointer reaches a DIFFERENT cell) distinguishes a plain click — which opens
  // the editor, the long-standing behaviour — from a drag, which selects a range.
  const dragRef = useRef<{ start: CellRef; moved: boolean } | null>(null)
  // Transient highlight for a notification-focused task (cleared after a few s).
  const [highlightId, setHighlightId] = useState<string | null>(null)
  // Which column header menu is open (column id, or SORT_ID for the ID column).
  const [openMenu, setOpenMenu] = useState<SortKey | null>(null)
  // 行の右クリックメニュー（要望: 行削除が右クリックでできない）。テーブル画面と同じ
  // 操作にしてある。
  const [rowMenu, setRowMenu] = useState<{
    at: MenuAnchor
    rowId: string
    /** 右クリックしたセル（メモ用）。列ID・'__id__'・'w:YYYY-MM-DD'・'m:YYYY-MM'。 */
    cellKey: string | null
  } | null>(null)
  // 見出しの ⋮ →「この列の設定…」（要望: 設定と一覧を往復したくない）。
  const [settingsColId, setSettingsColId] = useState<string | null>(null)
  const toggleCollapse = (rowId: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(rowId)) next.delete(rowId)
      else next.add(rowId)
      return next
    })

  const ordered = useMemo(
    () => [...columns].sort((a, b) => a.order - b.order),
    [columns],
  )
  const { computedValue } = useComputedValues(columns, members)

  // Content-fit column widths: size each attribute column to its longest value
  // (header included), clamped per type so nothing gets too wide or too narrow.
  const colWidths = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of ordered)
      m.set(
        c.id,
        fitWidth(
          c,
          rows.map((r) => measureValue(c, r, members, computedValue)),
        ),
      )
    return m
  }, [ordered, rows, members, computedValue])

  // Manual width overrides (drag the column edge, double-click to reset).
  // Persisted per column id; a column without an override falls back to its
  // content-fit width above.
  const { colW, startResize, resetWidth } = useColumnWidths()
  const cw = (c: Column) => colW[c.id] ?? colWidths.get(c.id) ?? defaultColWidth(c)

  // 子タスクを持つ行が1つも無いシートでは、折りたたみ矢印の分の余白を取らない。
  const anyTree = useMemo(() => rows.some((r) => r.parentRowId != null), [rows])

  // Tree display order: top-level tasks (client-sortable) each followed by their
  // subtasks (子タスク, key_value asc) when expanded. Subtasks always stay grouped
  // under their parent; sorting only reorders the top level.
  const displayRows = useMemo(() => {
    const childrenOf = new Map<string, ScheduleRowModel[]>()
    const top: ScheduleRowModel[] = []
    for (const r of rows) {
      if (r.parentRowId) {
        const arr = childrenOf.get(r.parentRowId) ?? []
        arr.push(r)
        childrenOf.set(r.parentRowId, arr)
      } else {
        top.push(r)
      }
    }
    // 子タスクはサーバの並び順（行の並び順＝挿入した位置）のまま。以前は ID 順に
    // 並べ替えていたが、それだと「上に挿入」した子が ID の位置へ動いてしまう。

    let sortedTop = top
    if (sort) {
      const column = columns.find((c) => c.id === sort.key)
      const dir = sort.dir === 'asc' ? 1 : -1
      sortedTop = [...top].sort((a, b) => {
        const av = sortValueFor(a, sort.key, column, members, computedValue)
        const bv = sortValueFor(b, sort.key, column, members, computedValue)
        const cmp = compareValues(av, bv)
        if (cmp === 0) return 0
        const aEmpty = av === '' || av == null
        const bEmpty = bv === '' || bv == null
        if (aEmpty || bEmpty) return cmp
        return cmp * dir
      })
    }

    const out: ScheduleRowModel[] = []
    const emitted = new Set<string>()
    for (const p of sortedTop) {
      out.push(p)
      emitted.add(String(p.row.id))
      if (p.hasChildren && !collapsed.has(String(p.row.id))) {
        out.push(...(childrenOf.get(String(p.row.id)) ?? []))
      }
    }
    // Safety: children whose parent isn't in this list (e.g. filtered out) are
    // shown standalone so they're never lost.
    for (const [pid, kids] of childrenOf)
      if (!emitted.has(pid)) out.push(...kids)
    return out
  }, [rows, sort, columns, members, computedValue, collapsed])

  // Explicit sort from a header menu (昇順/降順/解除). null clears.
  function setSortDir(key: SortKey, dir: SortDir | null) {
    onSortChange(dir ? { key, dir } : null)
  }
  const dirFor = (key: SortKey): SortDir | null =>
    sort?.key === key ? sort.dir : null
  const toggleMenu = (key: SortKey) =>
    setOpenMenu((cur) => (cur === key ? null : key))

  // Plain rows (for status option lists) + lookup resolver for lookup columns.
  const plainRows = useMemo(() => displayRows.map((r) => r.row), [displayRows])
  // Freezable sequence = [attribute columns…, summary columns…]. The first
  // `pinnedCount` of them stay frozen next to the ID; the rest scroll. So the
  // freeze can reach the summary columns (予定計…進捗) once all attrs are frozen.
  const N = ordered.length
  const pinCount = Math.max(0, Math.min(pinnedCount, N + SUMMARY_COLS.length))
  const pinAttrCount = Math.min(pinCount, N)
  const pinSummaryCount = Math.max(0, pinCount - N)
  const pinnedCols = useMemo(() => ordered.slice(0, pinAttrCount), [ordered, pinAttrCount])
  const scrollCols = useMemo(() => ordered.slice(pinAttrCount), [ordered, pinAttrCount])
  const pinnedSummary = SUMMARY_COLS.slice(0, pinSummaryCount)
  const scrollSummary = SUMMARY_COLS.slice(pinSummaryCount)
  // The status column auto-derives its badge from milestones (Feature 6) when
  // its config opts in; then the gantt shows the computed badge read-only.
  const autoStatusColId = useMemo(
    () =>
      ordered.find((c) => c.type === 'status' && c.config?.auto_from_milestones)
        ?.id ?? null,
    [ordered],
  )

  const idW = colW[ID_COL_KEY] ?? ID_W_DEFAULT
  const pinnedW =
    idW +
    pinnedCols.reduce((s, c) => s + cw(c), 0) +
    pinnedSummary.reduce((s, c) => s + c.w, 0)
  const attrW =
    scrollCols.reduce((s, c) => s + cw(c), 0) +
    scrollSummary.reduce((s, c) => s + c.w, 0)

  const rowVirt = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 10,
  })

  // ---- Week-column virtualization -------------------------------------------
  // Rows were already virtualized, but every visible row still painted ~3 years
  // of week cells, so the DOM grew with (visible rows × weeks). We now render
  // only the weeks inside the viewport. The week area starts at pinnedW + attrW
  // in scroll-content coordinates, and the frozen columns cover the leftmost
  // `pinnedW` pixels of the viewport, so both offsets enter the calculation.
  // 折りたたんだ過去の列数。この数より前の列は描かず、x座標も詰める（x = (列 - hidden) × 幅）。
  // 過去の週に別の基準で見ている（live でない）ときは折りたたまない。
  const hidden = hidePast && live && lineIndex > 0 ? Math.min(lineIndex, weeks.length) : 0
  const [weekRange, setWeekRange] = useState<[number, number]>([0, 0])
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    const recompute = () => {
      raf = 0
      const gridLeft = pinnedW + attrW
      const viewLeft = el.scrollLeft + pinnedW
      const viewRight = el.scrollLeft + el.clientWidth
      const start = Math.max(
        hidden,
        Math.floor((viewLeft - gridLeft) / weekColWidth) + hidden - WEEK_OVERSCAN,
      )
      const end = Math.min(
        weeks.length,
        Math.ceil((viewRight - gridLeft) / weekColWidth) + hidden + WEEK_OVERSCAN,
      )
      setWeekRange((prev) =>
        prev[0] === start && prev[1] === end ? prev : [start, Math.max(start, end)],
      )
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(recompute)
    }
    recompute()
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(onScroll)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [pinnedW, attrW, weekColWidth, weeks.length, hidden])

  /** Week indices currently worth rendering (viewport + overscan). 列数で頭打ちに
   *  する — 週→月に切り替えた直後の1回は、週表示の範囲のまま描こうとして
   *  存在しない列を読み、画面全体が落ちていた。 */
  const visibleWeeks = useMemo(() => {
    const out: number[] = []
    const end = Math.min(weekRange[1], weeks.length)
    for (let i = weekRange[0]; i < end; i++) out.push(i)
    return out
  }, [weekRange, weeks.length])

  /** Scroll horizontally so a week column is not hidden behind the frozen area. */
  const ensureWeekVisible = useCallback(
    (wi: number) => {
      const el = scrollRef.current
      if (!el) return
      if (wi < hidden) return
      const cellLeft = pinnedW + attrW + (wi - hidden) * weekColWidth
      const cellRight = cellLeft + weekColWidth
      const viewLeft = el.scrollLeft + pinnedW
      const viewRight = el.scrollLeft + el.clientWidth
      if (cellLeft < viewLeft) el.scrollLeft = cellLeft - pinnedW - 8
      else if (cellRight > viewRight) el.scrollLeft = cellRight - el.clientWidth + 8
    },
    [pinnedW, attrW, weekColWidth, hidden],
  )

  const gridW = (weeks.length - hidden) * weekColWidth
  const totalW = pinnedW + attrW + gridW
  const totalH = displayRows.length * ROW_H

  // ---- Cell selection, keyboard navigation and clipboard ---------------------
  const rowIndexById = useMemo(() => {
    const m = new Map<string, number>()
    displayRows.forEach((r, i) => m.set(String(r.row.id), i))
    return m
  }, [displayRows])

  /** Can this cell take a typed value? Past weeks hold 実績 (entered on 日報).
   *  子を持つ親は月表示だけ（入れた数字は親の「見積」になる）。週表示の親は
   *  子の合計＋未割当を見せるだけ。 */
  const isCellEditable = useCallback(
    (m: ScheduleRowModel, wi: number) =>
      editable && wi >= lineIndex && (viewMode === 'month' || !m.hasChildren),
    [editable, lineIndex, viewMode],
  )

  // ---- 属性セルの範囲選択（要望: Excel のようにコピペ・Delete・フィル） -------
  // 週セルの範囲選択（sel）とは別物で、どちらか一方だけが選ばれている状態にする。
  const attrColKeys = useMemo(() => [ID_CELL, ...ordered.map((c) => String(c.id))], [ordered])
  const attrRowIds = useMemo(() => displayRows.map((m) => String(m.row.id)), [displayRows])
  const modelById = useMemo(
    () => new Map(displayRows.map((m) => [String(m.row.id), m])),
    [displayRows],
  )
  const colByKey = useMemo(() => new Map(ordered.map((c) => [String(c.id), c])), [ordered])
  /** 週次リセットの列は、その週の値でなければ空として扱う（画面の見え方と揃える）。 */
  const attrValue = (m: ScheduleRowModel, c: Column): CellValue => {
    if (c.config?.weekly_reset && viewedWeekIso && m.row.data[`__wk_${c.id}`] !== viewedWeekIso)
      return null
    return m.row.data[c.id] ?? null
  }
  const range = useCellRange({
    rowIds: attrRowIds,
    colKeys: attrColKeys,
    containerRef: scrollRef,
    enabled: true,
    getText: (rowId, colKey) => {
      const m = modelById.get(rowId)
      if (!m) return ''
      if (colKey === ID_CELL) return m.keyValue ?? ''
      const c = colByKey.get(colKey)
      if (!c) return ''
      if (c.id === autoStatusColId) return m.status?.label ?? ''
      if (c.type === 'status') {
        const v = attrValue(m, c)
        return v != null && v !== '' ? String(v) : (m.status?.label ?? '')
      }
      if (c.type === 'member') {
        const id = attrValue(m, c)
        return members.find((x) => String(x.id) === String(id ?? ''))?.name ?? ''
      }
      if (isComputed(c)) return computedValue(c, m.row) ?? ''
      const v = attrValue(m, c)
      return v == null ? '' : String(v)
    },
    getValue: (rowId, colKey) => {
      const m = modelById.get(rowId)
      if (!m) return null
      if (colKey === ID_CELL) return m.row.key_value ?? null
      const c = colByKey.get(colKey)
      return c ? attrValue(m, c) : null
    },
    readonlyReason: (colKey) => {
      if (!editable) return '基準週（過去の計画）の表示中'
      if (colKey === ID_CELL) return null
      const c = colByKey.get(colKey)
      if (!c) return '列が見つからない'
      if (isComputed(c)) return `「${c.name}」は計算列`
      if (c.id === autoStatusColId) return `「${c.name}」は自動判定`
      return null
    },
    parse: (colKey, text) => {
      if (colKey === ID_CELL) {
        const t = text.trim()
        return t ? { ok: true, value: t } : { ok: false, reason: 'IDは空にできない' }
      }
      const c = colByKey.get(colKey)
      return c ? parseCellText(c, text, members) : { ok: false, reason: '列が見つからない' }
    },
    fillMode: (colKey) => {
      if (colKey === ID_CELL) return 'series'
      const t = colByKey.get(colKey)?.type
      return t === 'number' || t === 'date' || t === 'text' ? 'series' : 'copy'
    },
    isDateCol: (colKey) => colByKey.get(colKey)?.type === 'date',
    seedable: (colKey) => {
      const c = colByKey.get(colKey)
      return !!c && (c.type === 'number' || (c.type === 'text' && !c.config?.multiline))
    },
    apply: (edits, label) => onAttrEdits?.(edits, label),
    scrollToRow: (i) => rowVirt.scrollToIndex(i),
    onActivate: () => {
      setSel(null)
      setEditing(null)
    },
    // 固定列（ID〜）は横スクロールしても左に張り付いている。スクロールする側のセルを
    // 画面に入れるときは、その裏に隠れない位置まで動かす（以前は scrollIntoView が
    // 「見えている」と判断して、開始日・完了日が固定列の裏のまま選択だけ進んでいた）。
    revealCell: (cell) => {
      const sc = scrollRef.current
      if (!sc) return
      cell.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      if (cell.closest('[data-pinned-attrs]')) return // 固定側は常に見えている
      const box = sc.getBoundingClientRect()
      const r = cell.getBoundingClientRect()
      const left = box.left + pinnedW
      if (r.left < left) sc.scrollLeft -= left - r.left + 8
      else if (r.right > box.right) sc.scrollLeft += r.right - box.right + 8
    },
    // 属性列の右端でさらに →: 週セルへ（予定計・実績計などの集計列は飛ばす）。
    onEdge: (dir, from, extend) => {
      if (dir !== 'right' || extend) return false
      const wi = Math.max(0, Math.min(weeks.length - 1, lineIndex >= 0 ? lineIndex : 0))
      const ref: CellRef = { rowId: from.rowId, wi }
      setSel({ anchor: ref, focus: ref })
      ensureWeekVisible(wi)
      return true
    },
  })

  const selRect: SelRect | null = useMemo(() => {
    if (!sel) return null
    const a = rowIndexById.get(String(sel.anchor.rowId))
    const b = rowIndexById.get(String(sel.focus.rowId))
    if (a == null || b == null) return null
    return {
      r0: Math.min(a, b),
      r1: Math.max(a, b),
      w0: Math.min(sel.anchor.wi, sel.focus.wi),
      w1: Math.max(sel.anchor.wi, sel.focus.wi),
    }
  }, [sel, rowIndexById])

  const selCount = selRect
    ? (selRect.r1 - selRect.r0 + 1) * (selRect.w1 - selRect.w0 + 1)
    : 0

  /** The number a cell currently shows: 実績 for past weeks, 予定 from now on. */
  const shownValue = useCallback(
    (m: ScheduleRowModel, wi: number): number | null => {
      const cell = m.gantt.cells[wi]
      if (!cell) return null
      const past = wi < lineIndex && live
      const v = past ? cell.actual : cell.planned
      return v ? round2(v) : null
    },
    [lineIndex, live],
  )

  /** Build the write for one cell, including the value it had before (for undo).
   *
   *  子を持つ親（月表示でだけ編集できる）は、入れた数字をその月の「見積」として
   *  保存する。親の予定（未割当）はサーバが見積と子の合計から計算し直す
   *  （backend/app/effort_rollup.py）ので、ここで引き算はしない。 */
  const buildEdit = useCallback(
    (m: ScheduleRowModel, wi: number, value: number | null): WeekEdit => {
      const past = wi < lineIndex && live
      if (m.hasChildren && !past) {
        const est = m.rollup?.estimate[wi] ?? 0
        return {
          rowId: m.row.id,
          weekStart: fmtISO(weeks[wi]),
          field: 'estimate_hours',
          value,
          prev: est ? round2(est) : null,
        }
      }
      const field = past ? 'actual_hours' : 'planned_hours'
      const cell = m.gantt.cells[wi]
      const shown = past ? cell?.actual : cell?.planned
      return {
        rowId: m.row.id,
        weekStart: fmtISO(weeks[wi]),
        field,
        value,
        prev: shown ? round2(shown) : null,
      }
    },
    [weeks, lineIndex, live],
  )

  /** Build the writes for a whole operation (range paste / range clear). */
  const buildEdits = useCallback(
    (cells: Array<{ m: ScheduleRowModel; wi: number; value: number | null }>): WeekEdit[] =>
      cells.map(({ m, wi, value }) => buildEdit(m, wi, value)),
    [buildEdit],
  )

  /** Move (or, with `extend`, grow) the selection by one cell. */
  const moveSelection = useCallback(
    (dir: 'up' | 'down' | 'left' | 'right', extend: boolean) => {
      if (!sel) return
      const idx = rowIndexById.get(String(sel.focus.rowId))
      if (idx == null) return
      const dr = dir === 'down' ? 1 : dir === 'up' ? -1 : 0
      const dw = dir === 'right' ? 1 : dir === 'left' ? -1 : 0
      // 週の左端でさらに ←: 属性列（開始日・完了日…）の右端のセルへ戻る。
      if (dir === 'left' && !extend && sel.focus.wi === 0) {
        const lastKey = attrColKeys[attrColKeys.length - 1]
        const addr = { rowId: String(sel.focus.rowId), colKey: lastKey }
        setSel(null)
        range.setSel({ anchor: addr, focus: addr })
        range.scrollCellIntoView(addr)
        return
      }
      const r = Math.max(0, Math.min(displayRows.length - 1, idx + dr))
      const w = Math.max(0, Math.min(weeks.length - 1, sel.focus.wi + dw))
      const focus: CellRef = { rowId: String(displayRows[r].row.id), wi: w }
      setSel(extend ? { anchor: sel.anchor, focus } : { anchor: focus, focus })
      ensureWeekVisible(w)
      rowVirt.scrollToIndex(r)
    },
    [sel, rowIndexById, displayRows, weeks.length, ensureWeekVisible, rowVirt, attrColKeys, range],
  )

  // Spreadsheet-style cell navigation: from the currently-edited week cell, move
  // to the next editable cell in `dir` (Tab/Shift+Tab/arrows/Enter). Skips
  // non-editable cells (past weeks, parent rows in week view); stops at the grid
  // edge by closing the editor.
  const moveEditing = useCallback(
    (from: EditingCell, dir: 'up' | 'down' | 'left' | 'right') => {
      const curIdx = rowIndexById.get(String(from.rowId))
      if (curIdx == null) {
        setEditing(null)
        return
      }
      // Excel と同じ: 入力を確定したら、隣のセルを「選択」するだけ（編集モードには
      // 入らない）。続けて数字を打てば編集、矢印ならそのまま移動。端では動かない。
      const r = Math.max(0, Math.min(displayRows.length - 1, curIdx + (dir === 'down' ? 1 : dir === 'up' ? -1 : 0)))
      const w = Math.max(0, Math.min(weeks.length - 1, from.wi + (dir === 'right' ? 1 : dir === 'left' ? -1 : 0)))
      const ref: CellRef = { rowId: String(displayRows[r].row.id), wi: w }
      setEditing(null)
      setSel({ anchor: ref, focus: ref })
      ensureWeekVisible(w)
      rowVirt.scrollToIndex(r)
    },
    [rowIndexById, displayRows, weeks.length, ensureWeekVisible, rowVirt],
  )

  // ---- 行のドラッグ並べ替え -------------------------------------------------
  // 行の「⠿」をつかんで、行の上半分／下半分へ落とす。親は子ごと動き、子は同じ親の子の
  // 間でだけ動ける（別の親へ付け替えると親子の工数集計が変わるので、並べ替えとは別）。
  // 画面の並べ替え（列の昇順・降順）が効いているときは、並びが保存順と違うので使えない。
  const [dragId, setDragId] = useState<string | null>(null)
  const [drop, setDrop] = useState<{
    rowId: string
    side: 'top' | 'bottom'
    targetId: string
    pos: 'before' | 'after'
  } | null>(null)
  const canReorder = !!onMoveRow && editable && !sort

  const dropFor = useCallback(
    (target: ScheduleRowModel, clientY: number, rowEl: HTMLElement) => {
      if (!dragId) return null
      const di = rowIndexById.get(dragId)
      const ti = rowIndexById.get(String(target.row.id))
      if (di == null || ti == null) return null
      const D = displayRows[di]
      const rect = rowEl.getBoundingClientRect()
      const pos: 'before' | 'after' = clientY < rect.top + rect.height / 2 ? 'before' : 'after'
      const tid = String(target.row.id)
      if (tid === dragId) return null
      if (D.depth === 0) {
        if (target.parentRowId === dragId) return null // 自分の子の上には落とせない
        if (target.depth === 1) {
          // 別の親の子: そのかたまりの末尾（最後の子の下半分）だけ「かたまりの後ろ」になる。
          const next = displayRows[ti + 1]
          const isLast = !next || next.parentRowId !== target.parentRowId
          return pos === 'after' && isLast
            ? { rowId: tid, side: 'bottom' as const, targetId: tid, pos }
            : null
        }
        if (pos === 'before') return { rowId: tid, side: 'top' as const, targetId: tid, pos }
        let last = ti
        while (displayRows[last + 1]?.parentRowId === tid) last++
        return {
          rowId: String(displayRows[last].row.id),
          side: 'bottom' as const,
          targetId: tid,
          pos,
        }
      }
      if (target.parentRowId !== D.parentRowId) return null
      return {
        rowId: tid,
        side: pos === 'before' ? ('top' as const) : ('bottom' as const),
        targetId: tid,
        pos,
      }
    },
    [dragId, displayRows, rowIndexById],
  )

  /** Ctrl+↑／↓: 選んでいる行を1つ上／下へ（親は子ごと、子は同じ親の中だけ）。
   *  動かしたら true（キーは処理済み）。 */
  const moveByKey = (e: React.KeyboardEvent): boolean => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false
    const t = e.target as HTMLElement
    if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return false
    const s = range.sel
    if (!s || !onMoveRow) return false
    e.preventDefault()
    if (!editable) {
      toast.show('基準週（過去の計画）の表示中は並べ替えられません', 'warn', 4000)
      return true
    }
    if (sort) {
      toast.show('列で並べ替え中は、行を動かせません（並べ替えを解除してください）', 'warn', 4000)
      return true
    }
    if (s.anchor.rowId !== s.focus.rowId) {
      toast.show('行を動かすときは、1行だけ選んでください', 'warn', 4000)
      return true
    }
    const di = rowIndexById.get(s.focus.rowId)
    if (di == null) return true
    const D = displayRows[di]
    const up = e.key === 'ArrowUp'
    let target: ScheduleRowModel | undefined
    if (D.depth === 0) {
      // 隣の最上位の行（子は飛ばす。親は子ごと動くので、相手のかたまりをまたぐ）。
      for (let i = di + (up ? -1 : 1); i >= 0 && i < displayRows.length; i += up ? -1 : 1) {
        if (displayRows[i].depth === 0) {
          target = displayRows[i]
          break
        }
      }
    } else {
      const n = displayRows[di + (up ? -1 : 1)]
      if (n && n.depth === 1 && n.parentRowId === D.parentRowId) target = n
    }
    if (target) onMoveRow(D.row, String(target.row.id), up ? 'before' : 'after')
    else toast.show(up ? 'これより上へは動かせません' : 'これより下へは動かせません', 'info', 2000)
    return true
  }

  /** Clear every editable cell in the selection (Delete/Backspace). */
  const clearSelection = useCallback(() => {
    if (!selRect || !editable) return
    const cells: Array<{ m: ScheduleRowModel; wi: number; value: number | null }> = []
    // 値はあるのに消せなかったセルの数（理由別）。何も起きないのが一番わかりにくいので、
    // 消せなかった理由は必ず画面に出す。
    let pastSkipped = 0
    let parentSkipped = 0
    for (let r = selRect.r0; r <= selRect.r1; r++) {
      const m = displayRows[r]
      for (let w = selRect.w0; w <= selRect.w1; w++) {
        if (shownValue(m, w) == null) continue
        if (!isCellEditable(m, w)) {
          if (w < lineIndex) pastSkipped++
          else parentSkipped++
          continue
        }
        cells.push({ m, wi: w, value: null })
      }
    }
    const why: string[] = []
    if (pastSkipped > 0) why.push(`過去の週の実績${pastSkipped}セルは日報の値なので消せません（日報で直します）`)
    if (parentSkipped > 0)
      why.push(`子を持つ親の${pastSkipped > 0 ? '' : '週'}${parentSkipped}セルは子の合計なので消せません（月表示で見積を入れ直します）`)
    if (!editable) why.push('このシートは編集できません')
    if (cells.length === 0) {
      toast.show(
        why.length > 0 ? `消せるセルがありません：${why.join('／')}` : '選んだセルに消す値がありません',
        'info',
        4500,
      )
      return
    }
    const edits = buildEdits(cells)
    onBulkSaveWeeks(edits)
    toast.show(
      `${edits.length}セルを空にしました（Ctrl+Z で元に戻せます）${why.length > 0 ? `。${why.join('／')}` : ''}`,
      'info',
      why.length > 0 ? 5000 : 3000,
    )
  }, [
    lineIndex,
    selRect,
    editable,
    displayRows,
    isCellEditable,
    shownValue,
    buildEdits,
    onBulkSaveWeeks,
  ])

  /** Copy the selection as TSV so it pastes straight into Excel. */
  const handleCopy = useCallback(
    (e: React.ClipboardEvent) => {
      if (!selRect || editing) return
      const lines: string[] = []
      for (let r = selRect.r0; r <= selRect.r1; r++) {
        const m = displayRows[r]
        const cells: string[] = []
        for (let w = selRect.w0; w <= selRect.w1; w++) {
          const v = shownValue(m, w)
          cells.push(v == null ? '' : String(v))
        }
        lines.push(cells.join('\t'))
      }
      e.clipboardData.setData('text/plain', lines.join('\n'))
      e.preventDefault()
      toast.show(`${selCount}セルをコピーしました`, 'info', 2000)
    },
    [selRect, editing, displayRows, shownValue, selCount],
  )

  /** Paste TSV (from this grid or from Excel) starting at the selection's
   *  top-left. Cells that can't take a value — past weeks, parent roll-ups (week view) in
   *  month view — are skipped rather than silently dropping the whole paste. */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      if (!selRect || editing || !editable) return
      const text = e.clipboardData.getData('text/plain')
      if (!text) return
      e.preventDefault()
      // Excel の TSV（"…" で囲まれたセルを含む）として読む。
      const matrix = parseTsv(text)

      // 1つの値を、選んだ範囲の全部に貼る（Excel と同じ。以前は左上の1セルだけだった）。
      const single = matrix.length === 1 && matrix[0].length === 1
      const spanRows = single ? selRect.r1 - selRect.r0 + 1 : matrix.length
      const spanCols = single
        ? selRect.w1 - selRect.w0 + 1
        : Math.max(...matrix.map((row) => row.length))

      const cells: Array<{ m: ScheduleRowModel; wi: number; value: number | null }> = []
      let skipped = 0
      for (let dr = 0; dr < spanRows; dr++) {
        const r = selRect.r0 + dr
        if (r >= displayRows.length) break
        const m = displayRows[r]
        for (let dc = 0; dc < (single ? spanCols : matrix[dr].length); dc++) {
          const w = selRect.w0 + dc
          if (w >= weeks.length) break
          if (!isCellEditable(m, w)) {
            skipped++
            continue
          }
          const raw = (single ? matrix[0][0] : matrix[dr][dc]).trim()
          if (raw === '') {
            cells.push({ m, wi: w, value: null })
            continue
          }
          const n = Number(raw)
          if (!Number.isFinite(n)) {
            skipped++
            continue
          }
          cells.push({ m, wi: w, value: n })
        }
      }
      const edits = buildEdits(cells)
      if (edits.length === 0) {
        toast.show('貼り付けできるセルがありませんでした（過去週は日報から入力します）', 'warn')
        return
      }
      onBulkSaveWeeks(edits)
      // Grow the selection to cover what was actually pasted.
      const lastRow = Math.min(displayRows.length - 1, selRect.r0 + spanRows - 1)
      const lastWeek = Math.min(weeks.length - 1, selRect.w0 + spanCols - 1)
      setSel({
        anchor: { rowId: String(displayRows[selRect.r0].row.id), wi: selRect.w0 },
        focus: { rowId: String(displayRows[lastRow].row.id), wi: lastWeek },
      })
      toast.show(
        skipped > 0
          ? `${edits.length}セルに貼り付けました（${skipped}セルは入力できないためスキップ）`
          : `${edits.length}セルに貼り付けました（Ctrl+Z で元に戻せます）`,
        skipped > 0 ? 'warn' : 'info',
        3500,
      )
    },
    [
      selRect,
      editing,
      editable,
      displayRows,
      weeks.length,
      isCellEditable,
      buildEdits,
      onBulkSaveWeeks,
    ],
  )

  /** Keyboard handling for the grid when no cell editor is open. */
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (editing) return
      // Let the page-level Ctrl+Z / Ctrl+Y and the browser's own copy/paste
      // shortcuts through — those arrive as copy/paste events instead.
      if ((e.ctrlKey || e.metaKey) && selRect && editable) {
        // Ctrl+D = 範囲の先頭行を下へ、Ctrl+R = 範囲の左端の週を右へコピー（Excel と同じ）。
        const k = e.key.toLowerCase()
        if (k === 'd' || k === 'r') {
          e.preventDefault()
          const down = k === 'd'
          const cells: Array<{ m: ScheduleRowModel; wi: number; value: number | null }> = []
          for (let r = selRect.r0; r <= selRect.r1; r++) {
            for (let w = selRect.w0; w <= selRect.w1; w++) {
              if (down ? r === selRect.r0 : w === selRect.w0) continue
              const m = displayRows[r]
              if (!isCellEditable(m, w)) continue
              const src = down
                ? shownValue(displayRows[selRect.r0], w)
                : shownValue(m, selRect.w0)
              cells.push({ m, wi: w, value: src })
            }
          }
          const edits = buildEdits(cells)
          if (edits.length === 0) {
            toast.show(
              down ? '2行以上を選ぶと、先頭の行を下へコピーできます' : '2週以上を選ぶと、左端の週を右へコピーできます',
              'info',
              2500,
            )
            return
          }
          onBulkSaveWeeks(edits)
          toast.show(`${edits.length}セルにコピーしました（Ctrl+Z で元に戻せます）`, 'info', 3000)
          return
        }
      }
      if (e.ctrlKey || e.metaKey) return
      if (!sel) return
      switch (e.key) {
        case 'ArrowUp':
        case 'ArrowDown':
        case 'ArrowLeft':
        case 'ArrowRight': {
          e.preventDefault()
          const dir =
            e.key === 'ArrowUp'
              ? 'up'
              : e.key === 'ArrowDown'
                ? 'down'
                : e.key === 'ArrowLeft'
                  ? 'left'
                  : 'right'
          moveSelection(dir, e.shiftKey)
          return
        }
        case 'Enter':
        case 'F2': {
          const idx = rowIndexById.get(String(sel.focus.rowId))
          if (idx == null) return
          const m = displayRows[idx]
          if (!isCellEditable(m, sel.focus.wi)) return
          e.preventDefault()
          setEditing({ rowId: m.row.id, wi: sel.focus.wi })
          return
        }
        case 'Delete':
        case 'Backspace':
          e.preventDefault()
          clearSelection()
          return
        case 'Escape':
          e.preventDefault()
          setSel(null)
          return
      }
      // Typing a number opens the editor seeded with that character, like Excel.
      if (e.key.length === 1 && /[0-9.]/.test(e.key)) {
        const idx = rowIndexById.get(String(sel.focus.rowId))
        if (idx == null) return
        const m = displayRows[idx]
        if (!isCellEditable(m, sel.focus.wi)) return
        e.preventDefault()
        setEditing({ rowId: m.row.id, wi: sel.focus.wi, seed: e.key })
      }
    },
    [
      editing,
      sel,
      moveSelection,
      rowIndexById,
      displayRows,
      isCellEditable,
      clearSelection,
      selRect,
      editable,
      shownValue,
      buildEdits,
      onBulkSaveWeeks,
    ],
  )

  // 編集欄を閉じると（確定・Esc）フォーカスが失われ、続けて矢印キーを押しても
  // グリッドに届かない。何も掴んでいなければグリッドへ戻す。
  useEffect(() => {
    if (editing) return
    const el = scrollRef.current
    if (!el) return
    const a = document.activeElement
    if (!a || a === document.body) el.focus({ preventScroll: true })
  }, [editing])

  // 選んだ範囲の合計（Excel のステータスバーと同じ。画面に出ている数字の合計）。
  const selSum = useMemo(() => {
    if (!selRect || selCount < 2) return null
    let sum = 0
    let n = 0
    for (let r = selRect.r0; r <= selRect.r1; r++) {
      const m = displayRows[r]
      if (!m) continue
      for (let w = selRect.w0; w <= selRect.w1; w++) {
        const v = shownValue(m, w)
        if (v == null) continue
        sum += v
        n++
      }
    }
    return { sum: round2(sum), n }
  }, [selRect, selCount, displayRows, shownValue])

  const rangeClearRef = useRef(range.clear)
  rangeClearRef.current = range.clear

  // Mouse-down inside the week area starts either a click (open the editor on
  // mouse-up) or a drag-select. The window listener also catches a mouse-up
  // outside the grid so a drag can never get stuck on.
  const beginCellDrag = useCallback(
    (m: ScheduleRowModel, wi: number, shiftKey: boolean) => {
      const ref: CellRef = { rowId: String(m.row.id), wi }
      rangeClearRef.current()
      setSel((prev) =>
        shiftKey && prev ? { anchor: prev.anchor, focus: ref } : { anchor: ref, focus: ref },
      )
      dragRef.current = { start: ref, moved: false }
    },
    [],
  )

  useEffect(() => {
    const onUp = () => {
      dragRef.current = null
    }
    window.addEventListener('mouseup', onUp)
    return () => window.removeEventListener('mouseup', onUp)
  }, [])

  // 週計 (Feature 2): per-week column totals + grand totals, over the rows
  // currently shown (= filter-aware, since `rows` is the filtered set). Parents
  // now carry a 合算 roll-up (own + children), so we count each parent's roll-up
  // and SKIP its shown subtasks (already inside that roll-up) to avoid double-
  // counting. Childless tasks and orphan subtasks (parent filtered out) are
  // counted directly. Uses `rows` (not the collapse-filtered display list) so
  // collapsed parents still contribute their subtasks via the roll-up.
  const footTotals = useMemo(() => {
    const planned = new Array(weeks.length).fill(0)
    const actual = new Array(weeks.length).fill(0)
    let plannedSum = 0
    let actualSum = 0
    const presentParentIds = new Set(
      rows.filter((m) => m.hasChildren).map((m) => String(m.row.id)),
    )
    for (const m of rows) {
      if (m.parentRowId && presentParentIds.has(m.parentRowId)) continue
      m.gantt.cells.forEach((c, wi) => {
        if (!c) return
        planned[wi] += c.planned
        actual[wi] += c.actual
      })
      plannedSum += m.gantt.plannedSum
      actualSum += m.gantt.actualSum
    }
    return { planned, actual, plannedSum, actualSum }
  }, [rows, weeks.length])

  // Dependency connector lines (predecessor finish → successor start). Y is
  // deterministic from the display index (fixed row height), so lines draw even
  // for virtualized rows. Red + backward = 逆ザヤ (its length shows the overlap).
  const depLines = useMemo(() => {
    if (!showDepLines) return []
    const idxById = new Map(displayRows.map((m, i) => [String(m.row.id), i]))
    const out: Array<{ x1: number; y1: number; x2: number; y2: number; violation: boolean }> = []
    for (const m of displayRows) {
      const sIdx = m.startIdx
      const succIndex = idxById.get(String(m.row.id))
      if (sIdx == null || succIndex == null) continue
      for (const pid of (m.row.depends_on ?? []) as Array<string | number>) {
        const pIndex = idxById.get(String(pid))
        if (pIndex == null) continue
        const pm = displayRows[pIndex]
        if (pm.finishIdx == null) continue
        out.push({
          x1: (pm.finishIdx + 1 - hidden) * weekColWidth,
          y1: pIndex * ROW_H + ROW_H / 2,
          x2: (sIdx - hidden) * weekColWidth,
          y2: succIndex * ROW_H + ROW_H / 2,
          violation: sIdx < pm.finishIdx,
        })
      }
    }
    return out
  }, [showDepLines, displayRows, weekColWidth, hidden])

  const monthSpans = useMemo(() => {
    const spans: Array<{ startIdx: number; span: number; month: number }> = []
    let i = hidden
    while (i < weeks.length) {
      let j = i + 1
      while (j < weeks.length && !monthStart[j]) j++
      spans.push({ startIdx: i, span: j - i, month: weeks[i].getMonth() + 1 })
      i = j
    }
    return spans
  }, [weeks, monthStart, hidden])

  // Year band (Feature 3): contiguous spans of weeks sharing a calendar year.
  const yearSpans = useMemo(() => {
    const spans: Array<{ startIdx: number; span: number; year: number }> = []
    let i = hidden
    while (i < weeks.length) {
      const year = weeks[i].getFullYear()
      let j = i + 1
      while (j < weeks.length && weeks[j].getFullYear() === year) j++
      spans.push({ startIdx: i, span: j - i, year })
      i = j
    }
    return spans
  }, [weeks, hidden])

  const lineXInGrid = (lineIndex - hidden) * weekColWidth

  // On first load, restore the last horizontal scroll position (要望: 前回の表示位置
  // から開始) when one is saved; otherwise scroll so "today" is visible.
  //
  // Assigning scrollLeft only sticks once the scroll content is actually wide
  // enough; on a fresh mount the week area is still being laid out, so an early
  // assignment gets CLAMPED (often to 0). We therefore retry over a few frames
  // until the value takes, and — critically — refuse to persist anything until
  // the restore has finished, otherwise the clamped 0 overwrites the saved
  // position and the view is back at the far left on every return to the sheet.
  useLayoutEffect(() => {
    if (didScrollRef.current) return
    const el = scrollRef.current
    if (!el || displayRows.length === 0 || lineIndex < 0) return

    // A saved position of exactly 0 (scrolled all the way left) is a real,
    // valid position — `> 0` treated it as "nothing saved" and fell back to the
    // "today" default, which is exactly the revert the report described.
    const rawSaved = scrollStorageKey ? localStorage.getItem(scrollStorageKey) : null
    const saved = rawSaved == null ? NaN : Number(rawSaved)
    const target = Number.isFinite(saved) && saved >= 0 ? saved : Math.max(0, attrW + lineXInGrid - 200)

    let frames = 0
    let raf = 0
    const apply = () => {
      raf = 0
      // NOTE: checking "did scrollLeft land where I just set it" is a trap —
      // the browser ALWAYS clamps the assignment to the CURRENT [0, max], so a
      // too-early frame (layout not settled: column widths still mid-measurement,
      // 担当 members not loaded yet, etc.) reads back as a perfect match against
      // its own (too-small) max and looks "done" on the very first frame. The
      // only real signal that layout has caught up is the container actually
      // being WIDE ENOUGH to hold the target without clamping.
      const max = Math.max(0, el.scrollWidth - el.clientWidth)
      el.scrollLeft = target
      if (max >= target || frames > 20) {
        didScrollRef.current = true
        return
      }
      frames += 1
      raf = requestAnimationFrame(apply)
    }
    apply()
    return () => {
      if (raf) cancelAnimationFrame(raf)
    }
  }, [displayRows.length, attrW, lineIndex, lineXInGrid, scrollStorageKey])

  // 基準週を過去に切り替える（live ↔ 過去）と、折りたたむ列数 `hidden` が変わり、
  // 週の x 座標 = (列 - hidden) × 幅 が丸ごとずれる。scrollLeft をそのままにすると
  // 見ていた週が画面から消えて「軸が変わった」ように見えるので、同じ週が同じ位置に
  // 残るよう scrollLeft を `hidden` の差分だけ動かす。
  // 初回の位置復元が終わる前は、復元側が位置を決めるので触らない。
  const prevLayoutRef = useRef({ hidden, width: weekColWidth })
  useLayoutEffect(() => {
    const prev = prevLayoutRef.current
    prevLayoutRef.current = { hidden, width: weekColWidth }
    if (!didScrollRef.current) return
    // 週表示↔月表示で列幅も変わるときは対象外（別の切替なので）。
    if (prev.hidden === hidden || prev.width !== weekColWidth) return
    const el = scrollRef.current
    if (!el) return
    el.scrollLeft = Math.max(0, el.scrollLeft + (prev.hidden - hidden) * weekColWidth)
  }, [hidden, weekColWidth])

  // Persist the horizontal scroll position (debounced) so it can be restored.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !scrollStorageKey) return
    let t: number | undefined
    const onScroll = () => {
      // Ignore the scroll events the restore itself produces.
      if (!didScrollRef.current) return
      window.clearTimeout(t)
      t = window.setTimeout(() => {
        try {
          localStorage.setItem(scrollStorageKey, String(el.scrollLeft))
        } catch {
          /* storage unavailable — ignore */
        }
      }, 200)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      window.clearTimeout(t)
    }
  }, [scrollStorageKey])

  // Notification deep-link: scroll the focused task into view and flash it.
  const handledFocus = useRef<string | null>(null)
  useEffect(() => {
    if (!focusRowId) return
    // 1回の通知クリックにつき1回だけ。そうしないと、あとで親をたたんでも開き直される。
    const focusKey = `${focusRowId}:${focusNonce ?? 0}`
    if (handledFocus.current === focusKey) return
    // If the target is a subtask hidden under a collapsed parent, expand it first
    // (this effect re-runs once displayRows includes the child).
    const target = rows.find((r) => String(r.row.id) === String(focusRowId))
    if (target?.parentRowId && collapsed.has(target.parentRowId)) {
      setCollapsed((prev) => {
        const next = new Set(prev)
        next.delete(target.parentRowId!)
        return next
      })
      return
    }
    const idx = displayRows.findIndex((m) => String(m.row.id) === String(focusRowId))
    if (idx < 0) return
    rowVirt.scrollToIndex(idx, { align: 'center' })
    // Bring the task's bars into view horizontally too (its first planned week).
    const m = displayRows[idx]
    if (m.startIdx != null && scrollRef.current) {
      scrollRef.current.scrollLeft = Math.max(0, attrW + Math.max(0, m.startIdx - hidden) * weekColWidth - 200)
    }
    handledFocus.current = focusKey
    setHighlightId(String(focusRowId))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRowId, focusNonce, displayRows, collapsed, rows])

  // 通知で光らせた行は数秒で戻す。
  useEffect(() => {
    if (!highlightId) return
    const t = window.setTimeout(() => setHighlightId(null), 3500)
    return () => window.clearTimeout(t)
  }, [highlightId, focusNonce])

  // 新規行の追加直後: その行までスクロールする（行は末尾に入るので、画面の外に
  // なりがち）。displayRows に現れるまで待ち、nonce ごとに1回だけ動く。
  const revealedNonce = useRef<number | null>(null)
  useEffect(() => {
    if (!reveal || revealedNonce.current === reveal.nonce) return
    const idx = displayRows.findIndex((m) => String(m.row.id) === String(reveal.id))
    if (idx < 0) return
    revealedNonce.current = reveal.nonce
    rowVirt.scrollToIndex(idx, { align: 'center' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal, displayRows])

  const lineColor = live ? 'var(--today)' : 'var(--asof)'
  // Caption shares the line's color so the marker and label read as one unit.
  const capColor = lineColor
  const capLabel = live
    ? `今日 ${fmtMD(weeks[lineIndex] ?? new Date())}`
    : `基準 ${fmtMD(weeks[lineIndex] ?? new Date())}`

  const isMonth = viewMode === 'month'
  /** 親の列に添える小さな印: 未割当（未）・見積超過（超）。過去の基準週の表示では出さない。 */
  function parentMark(m: ScheduleRowModel, wi: number): CellMark | undefined {
    const r = m.rollup
    if (!r || !live) return undefined
    const un = r.unalloc[wi] ?? 0
    const est = r.estimate[wi] ?? 0
    const ch = r.child[wi] ?? 0
    if (isMonth && !r.confirmed[wi] && est > 0 && ch > est + 0.005)
      return { text: `超${fmtHours(ch - est)}`, tone: 'over' }
    if (un > 0.005)
      return { text: `未${fmtHours(un)}`, tone: isMonth && wi <= lineIndex ? 'warn' : 'info' }
    return undefined
  }

  /** 親の列の内訳（ツールチップ用）。 */
  function parentTip(m: ScheduleRowModel, wi: number): string {
    const r = m.rollup
    if (!r) return ''
    const un = round1(r.unalloc[wi] ?? 0)
    const est = round1(r.estimate[wi] ?? 0)
    const ch = round1(r.child[wi] ?? 0)
    const lines = [`子の合計 ${ch}h ＋ 未割当 ${un}h`]
    if (est > 0) {
      if (r.confirmed[wi]) lines.push(`内訳確定済み（当初見積 ${est}h）`)
      else if (isMonth && ch > est) lines.push(`見積 ${est}h を ${round1(ch - est)}h 超過`)
      else lines.push(`見積 ${est}h`)
    } else if (r.confirmed[wi]) {
      lines.push('内訳確定済み')
    }
    if (isMonth && un > 0 && wi <= lineIndex)
      lines.push('<span style="color:#F2D49B">未割当が残っています — 右クリック →「内訳を確定」</span>')
    if (!isMonth) lines.push('<span style="color:#CFCBB8">親の見積は月表示で入れます</span>')
    return `<br>${lines.join('<br>')}`
  }

  function tooltipFor(
    model: ScheduleRowModel,
    cell: WeekCell | null | undefined,
    wi: number,
    note?: CellNote,
    weekNotes: { weekIso: string; note: CellNote }[] = [],
  ): string {
    const box = (n: CellNote, head: string, text: string) =>
      `<div style="margin-top:4px;padding:4px 6px;border-radius:5px;background:#FFF9E0;color:#3a382f;white-space:pre-wrap;max-width:260px">${head ? `<div style="font-size:10px;font-weight:600;color:#8a8466">${head}</div>` : ''}${esc(text)}<div style="font-size:10px;color:#8a8466">${esc(n.updated_by_name)}</div></div>`
    // 月のセルは週のメモも並べる。吹き出しはスクロールできないので長いものは切り、
    // 切ったことと全文の場所を書く。
    const clip = (s: string) => (s.length > 120 ? `${s.slice(0, 120)}…（全文は週表示で）` : s)
    const memo =
      (note ? box(note, isMonth ? '月のメモ' : '', note.text) : '') +
      weekNotes
        .map((w) => box(w.note, `週 ${fmtMD(new Date(`${w.weekIso}T00:00:00`))} のメモ`, clip(w.note.text)))
        .join('')
    if (!cell) {
      const head = isMonth
        ? `${weeks[wi].getFullYear()}/${weeks[wi].getMonth() + 1}月`
        : `週 ${fmtMD(weeks[wi])}`
      return `<b style="font-weight:600">${esc(model.keyValue)}</b><br>${head}${memo}`
    }
    const planned = cell.planned ?? 0
    const actual = cell.actual ?? 0
    const diff = round1(planned - actual)
    const chg =
      cell.changed && live
        ? `<br><span style="color:#F2B8A0">● ${isMonth ? '前月' : '前週'}から変更</span>`
        : ''
    // Milestone segment label (no marker detail here — that goes on its own line).
    const phase = cell.phaseLabel ? ` ・ ${esc(cell.phaseLabel)}` : ''
    const when = isMonth
      ? `${weeks[wi].getFullYear()}/${weeks[wi].getMonth() + 1}月`
      : `週 ${fmtMD(weeks[wi])}`
    // Milestone planned-vs-actual line when this cell carries a diamond.
    const tip = milestoneTip(cell)
    const ms = tip
      ? `<br><span style="color:${cell.msDelayDays && cell.msDelayDays > 0 ? '#F2B8A0' : '#CFE0D7'}">◇ ${esc(tip)}</span>`
      : ''
    return `<b style="font-weight:600">${esc(model.keyValue)}</b>${phase}<br>${when}<br>予定 ${round1(planned)}h ／ 実績 ${round1(actual)}h ／ 差 ${diff > 0 ? '+' : ''}${diff}h${parentTip(model, wi)}${chg}${ms}${memo}`
  }

  return (
    <div className="relative flex-1 overflow-hidden rounded-[14px] border border-[var(--line)] bg-[var(--surface)]">
      <div
        ref={scrollRef}
        // tabIndex makes the grid focusable so arrow keys, Delete and the
        // native copy/paste events reach it. outline-none because the selection
        // rectangle already shows where the keyboard is.
        tabIndex={0}
        role="grid"
        aria-label="週次工数グリッド"
        onKeyDown={(e) => {
          if (moveByKey(e)) return
          if (range.sel && range.onKeyDown(e)) return
          handleKeyDown(e)
        }}
        onCopy={(e) => {
          if (range.sel && range.onCopy(e)) return
          handleCopy(e)
        }}
        onPaste={(e) => {
          if (range.sel && range.onPaste(e)) return
          handlePaste(e)
        }}
        className="h-full overflow-auto outline-none"
      >
        <div className="relative" style={{ width: totalW, height: HEAD_H + totalH + (onAddRow && editable ? ADD_H : 0) + FOOT_H }}>
          {/* ---- Header (sticky top) ---- */}
          <div
            className="sticky top-0 z-30 flex bg-[#F4F1E8]"
            style={{ height: HEAD_H, width: totalW }}
          >
            {/* pinned header (menu: ID sort-only + frozen attribute columns) */}
            <div
              className="sticky left-0 z-40 flex flex-shrink-0 items-center border-r border-[var(--line)] bg-[#F4F1E8]"
              style={{ width: pinnedW, height: HEAD_H }}
            >
              <IdHead
                width={idW}
                sortDir={dirFor(SORT_ID)}
                onSort={(dir) => setSortDir(SORT_ID, dir)}
                onResizeStart={(e) => startResize(e, ID_COL_KEY, idW)}
                onResizeReset={() => resetWidth(ID_COL_KEY)}
              />
              {pinnedCols.map((c) => (
                <AttrHead
                  key={c.id}
                  col={c}
                  width={cw(c)}
                  sortDir={dirFor(c.id)}
                  filter={colFilters[String(c.id)]}
                  options={filterOptions.get(String(c.id))}
                  open={openMenu === c.id}
                  onToggleMenu={() => toggleMenu(c.id)}
                  onSort={(dir) => setSortDir(c.id, dir)}
                  onFilter={(next) => onColFilterChange(String(c.id), next)}
                  onOpenSettings={() => setSettingsColId(c.id)}
                  onResizeStart={(e) => startResize(e, c.id, cw(c))}
                  onResizeReset={() => resetWidth(c.id)}
                />
              ))}
              <SummaryHeads cols={pinnedSummary} dirFor={dirFor} onSort={setSortDir} />
            </div>
            {/* attr headers (scroll; menu = sort + filter) */}
            <div className="flex flex-shrink-0" style={{ width: attrW, height: HEAD_H }}>
              {scrollCols.map((c) => (
                <AttrHead
                  key={c.id}
                  col={c}
                  width={cw(c)}
                  sortDir={dirFor(c.id)}
                  filter={colFilters[String(c.id)]}
                  options={filterOptions.get(String(c.id))}
                  open={openMenu === c.id}
                  onToggleMenu={() => toggleMenu(c.id)}
                  onSort={(dir) => setSortDir(c.id, dir)}
                  onFilter={(next) => onColFilterChange(String(c.id), next)}
                  onOpenSettings={() => setSettingsColId(c.id)}
                  onResizeStart={(e) => startResize(e, c.id, cw(c))}
                  onResizeReset={() => resetWidth(c.id)}
                />
              ))}
              <SummaryHeads cols={scrollSummary} dirFor={dirFor} onSort={setSortDir} />
            </div>
            {/* year band (top) + month spans (below) + today caption */}
            <div className="relative" style={{ width: gridW, height: HEAD_H }}>
              {/* year band */}
              <div className="flex" style={{ height: YEAR_H }}>
                {yearSpans.map((s) => (
                  <div
                    key={s.startIdx}
                    className={cn(
                      'flex h-full flex-shrink-0 items-center justify-center border-b border-[var(--line2)] text-[10.5px] font-semibold text-[var(--ink2)]',
                      s.startIdx > hidden && 'border-l border-[var(--line)]',
                    )}
                    style={{ width: s.span * weekColWidth }}
                  >
                    {s.year}
                  </div>
                ))}
              </div>
              {/* month band */}
              <div className="flex" style={{ height: MONTH_H }}>
                {monthSpans.map((s) => (
                  <div
                    key={s.startIdx}
                    className={cn(
                      'flex h-full flex-shrink-0 items-center justify-center text-[11px] text-[var(--ink3)]',
                      s.startIdx > hidden && 'border-l border-[var(--line)]',
                    )}
                    style={{ width: s.span * weekColWidth }}
                  >
                    {s.month}
                  </div>
                ))}
              </div>
              {lineIndex >= 0 && (
                // Pinned to the TOP of the header (year band) so it never spills
                // into the first data row. z-20 keeps it BELOW the frozen
                // header (z-40) so it can't overlap the pinned columns when the
                // today column scrolls near the freeze boundary.
                <div
                  className={cn(
                    'pointer-events-none absolute top-0 z-20 whitespace-nowrap rounded-[5px] border border-[var(--line)] bg-[var(--surface)] px-1 text-[10px] font-medium leading-[15px]',
                    // 過去を折りたたんだときは今日が左端なので、左へはみ出させない。
                    lineXInGrid > 0 && '-translate-x-1/2',
                  )}
                  style={{ left: lineXInGrid, color: capColor }}
                >
                  {capLabel}
                </div>
              )}
            </div>
            <div className="absolute inset-x-0 bottom-0 border-b border-[var(--line)]" />
          </div>

          {/* ---- Body rows ---- */}
          {rowVirt.getVirtualItems().map((vRow) => {
            const model = displayRows[vRow.index]
            const odd = vRow.index % 2 === 1
            // Notification-focused task: tint the whole row + a green left accent.
            const isFocus = highlightId != null && String(model.row.id) === highlightId
            const isChild = model.depth === 1
            // 親タスク（子を持つ行）は地色を少し濃く、子タスクは通常の色のまま
            // 字下げ＋「└」で見分ける。
            // 子を持たない単独タスクも同じ（週セルの見た目と合わせる）。
            const isParent = !isChild
            // 先行タスクの件数・逆ザヤ（⚠）。無いときは出さない。行にマウスを載せると
            // 操作ボタンの重ねが出るので、そのときは重ねの中（先頭）に同じものを出す
            // （重ねの下に隠れて警告が読めなくなるため）。
            const depBadge = (extra: string) => {
              const depCount = model.row.depends_on?.length ?? 0
              const viol = model.depViolations.length > 0
              if (depCount === 0 && !viol) return null
              return (
                <button
                  type="button"
                  onClick={() => onEditDeps(model.row)}
                  title={
                    viol
                      ? `逆ザヤ: ${model.depViolations
                          .map((v) => `${v.predKey} の完了前に開始（${v.weeks}週）`)
                          .join(' / ')}`
                      : `先行タスク ${depCount}件（クリックで編集）`
                  }
                  className={cn(
                    'flex h-5 flex-shrink-0 items-center gap-0.5 rounded px-1 text-[10px]',
                    viol
                      ? 'bg-[#FAE6E0] font-semibold text-[#A8442B]'
                      : 'text-[var(--ink3)] hover:bg-[var(--line2)]',
                    extra,
                  )}
                >
                  {viol ? (
                    <span className="leading-none">⚠{model.depViolations.length}</span>
                  ) : (
                    <>
                      <LinkGlyph />
                      <span className="font-medium">{depCount}</span>
                    </>
                  )}
                </button>
              )
            }
            const rowBg = isFocus
              ? 'bg-[#FCEFD0]'
              : isParent
                ? 'bg-[#F1EEE2]'
                : odd
                  ? 'bg-[#FCFBF7]'
                  : 'bg-[var(--surface)]'
            return (
              <div
                key={model.row.id}
                className={cn(
                  'group/row absolute left-0 flex border-b border-[var(--line2)] transition-colors duration-300',
                  isFocus ? 'bg-[#FCEFD0]' : isParent ? 'bg-[#F1EEE2]' : odd && 'bg-[#FCFBF7]',
                  dragId === String(model.row.id) && 'opacity-40',
                )}
                style={{ top: HEAD_H + vRow.start, height: ROW_H, width: totalW }}
                onDragOver={(e) => {
                  if (!dragId) return
                  const d = dropFor(model, e.clientY, e.currentTarget)
                  if (d) {
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                  }
                  setDrop((prev) =>
                    prev?.rowId === d?.rowId && prev?.side === d?.side && prev?.pos === d?.pos
                      ? prev
                      : d,
                  )
                }}
                onDrop={(e) => {
                  const d = dropFor(model, e.clientY, e.currentTarget)
                  const moving = dragId ? displayRows[rowIndexById.get(dragId) ?? -1] : undefined
                  setDragId(null)
                  setDrop(null)
                  if (!d || !moving || !onMoveRow) return
                  e.preventDefault()
                  onMoveRow(moving.row, d.targetId, d.pos)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  hideTip()
                  noteTip.hide()
                  // どのセルの上か（メモ用）: 属性セル / ID は data-cell、週・月セルは data-week。
                  const t = e.target as HTMLElement
                  const attr = t.closest('[data-cell]')?.getAttribute('data-cell')?.split('|')[1]
                  const wk = t.closest('[data-week]')?.getAttribute('data-week')
                  const cellKey = attr ?? (wk ? (isMonth ? monthCellKey(wk) : weekCellKey(wk)) : null)
                  setRowMenu({
                    at: { x: e.clientX, y: e.clientY },
                    rowId: String(model.row.id),
                    cellKey,
                  })
                }}
              >
                {/* ドラッグ中の挿入位置の線 */}
                {drop?.rowId === String(model.row.id) && (
                  <div
                    className="pointer-events-none absolute left-0 right-0 z-30 h-[3px] rounded bg-[var(--green)]"
                    style={drop.side === 'top' ? { top: -2 } : { bottom: -2 }}
                  />
                )}
                {/* pinned: ID + title */}
                <div
                  data-pinned-attrs
                  className={cn(
                    'sticky left-0 z-20 flex flex-shrink-0 items-center border-r border-[var(--line)] transition-colors duration-300',
                    rowBg,
                  )}
                  style={{
                    width: pinnedW,
                    height: ROW_H,
                    boxShadow: isFocus ? 'inset 3px 0 0 var(--green)' : undefined,
                  }}
                >
                  {/* 並べ替えのつまみは、ID 列が狭くても隠れないよう、ID の枠（overflow-hidden）の外の左端に置く。 */}
                  {canReorder && (
                  <span
                    draggable
                    role="button"
                    aria-label="ドラッグして行を並べ替え"
                    title="ドラッグして並べ替え（親は子ごと動きます）"
                    onDragStart={(e) => {
                      setDragId(String(model.row.id))
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', String(model.row.id))
                      const cell = e.currentTarget.closest('[data-pinned-attrs]')
                      if (cell) e.dataTransfer.setDragImage(cell, 12, 12)
                    }}
                    onDragEnd={() => {
                      setDragId(null)
                      setDrop(null)
                    }}
                    className="absolute left-0 top-1/2 z-10 hidden h-5 w-3.5 -translate-y-1/2 cursor-grab items-center justify-center rounded-r border border-l-0 border-[var(--line2)] bg-[var(--surface)] text-[12px] leading-none text-[var(--ink3)] shadow-sm hover:bg-[var(--line2)] hover:text-[var(--ink)] active:cursor-grabbing group-focus-within/row:flex group-hover/row:flex"
                  >
                    ⠿
                  </span>
                  )}
                  <div
                    {...range.cellProps(String(model.row.id), ID_CELL)}
                    {...noteHoverProps(notes?.get(noteKey(model.row.id, ID_CELL)))}
                    className={cn(
                      'relative flex h-full items-center gap-0.5 overflow-hidden px-2 text-[12.5px]',
                      isChild ? 'font-normal text-[var(--ink2)]' : 'font-semibold',
                    )}
                    style={{
                      width: idW,
                      paddingLeft: isChild ? 14 : undefined,
                      ...selectionStyle(range.cellState(vRow.index, 0)),
                    }}
                  >
                    {/* 子タスク: 親の下にぶら下がる印（└）と、左端の細い縦線 */}
                    {isChild && (
                      <>
                        <span
                          aria-hidden
                          className="absolute bottom-0 left-[9px] top-0 w-px bg-[var(--line)]"
                        />
                        <span
                          aria-hidden
                          className="flex-shrink-0 pl-2 text-[11px] leading-none text-[var(--ink3)]"
                        >
                          └
                        </span>
                      </>
                    )}
                    {notes?.get(noteKey(model.row.id, ID_CELL)) && <NoteMark />}
                    {range.cellState(vRow.index, 0)?.handle && (
                      <FillHandle props={range.fillHandleProps} />
                    )}
                    {/* tree toggle (parent) / indent (child / leaf top-level) */}
                    {!isChild && model.hasChildren ? (
                      <button
                        type="button"
                        title={
                          collapsed.has(String(model.row.id))
                            ? 'サブタスクを展開'
                            : 'サブタスクを折りたたむ'
                        }
                        onClick={() => toggleCollapse(String(model.row.id))}
                        className="flex h-5 w-4 flex-shrink-0 items-center justify-center rounded text-[9px] text-[var(--ink3)] hover:bg-[var(--line2)] hover:text-[var(--ink)]"
                      >
                        {collapsed.has(String(model.row.id)) ? '▶' : '▼'}
                      </button>
                    ) : anyTree && !isChild ? (
                      <span className="w-4 flex-shrink-0" />
                    ) : null}
                    <EditableKey
                      value={model.keyValue}
                      editable={editable}
                      onSave={(k) => onEditRowKey(model.row, k)}
                    />
                    {model.hasChildren && (
                      <span
                        className="flex-shrink-0 rounded bg-[var(--line2)] px-1 text-[9.5px] font-medium text-[var(--ink3)]"
                        title={`サブタスク ${model.childCount}件`}
                      >
                        {model.childCount}
                      </span>
                    )}
                    {depBadge('')}
                  </div>
                  {/* 行の操作は「⋯」1つにまとめ、中身は右クリックと同じメニュー。
                      ID 列と次の列の境目（両側の余白）に収める。ボタンを横に並べると
                      隣の件名に被さり、クリックも入力もできなくなる。 */}
                  <button
                    type="button"
                    title="行の操作（右クリックでも開けます）"
                    aria-label="行の操作"
                    aria-haspopup="menu"
                    onClick={(e) => {
                      hideTip()
                      noteTip.hide()
                      const r = e.currentTarget.getBoundingClientRect()
                      setRowMenu({
                        at: { x: r.left, y: r.bottom + 2 },
                        rowId: String(model.row.id),
                        cellKey: null,
                      })
                    }}
                    style={{ left: idW - 8 }}
                    className="absolute top-1/2 z-20 flex h-5 w-4 -translate-y-1/2 items-center justify-center rounded border border-[var(--line2)] bg-[var(--surface)] text-[13px] leading-none text-[var(--ink3)] opacity-0 shadow-sm hover:bg-[var(--line2)] hover:text-[var(--ink)] focus-visible:opacity-100 group-hover/row:opacity-100"
                  >
                    ⋮
                  </button>
                  {pinnedCols.map((c, i) => {
                    const ci = i + 1
                    const st = range.cellState(vRow.index, ci)
                    const note = notes?.get(noteKey(model.row.id, String(c.id)))
                    return (
                    <div
                      key={c.id}
                      {...range.cellProps(String(model.row.id), String(c.id))}
                      {...noteHoverProps(note)}
                      className="relative h-full overflow-hidden"
                      style={{ width: cw(c), ...selectionStyle(st) }}
                    >
                      {note && <NoteMark />}
                      {st?.handle && <FillHandle props={range.fillHandleProps} />}
                      <AttrCell
                        onEnterNext={() =>
                          range.enterNext({ rowId: String(model.row.id), colKey: String(c.id) })
                        }
                        row={model.row}
                        column={c}
                        members={members}
                        rows={plainRows}
                        computedValue={computedValue}
                        editable={editable}
                        autoStatusBadge={
                          c.id === autoStatusColId ? model.status : undefined
                        }
                        autoStatusDelayWeeks={
                          c.id === autoStatusColId ? model.statusDelayWeeks : undefined
                        }
                        viewedWeekIso={viewedWeekIso}
                        onSave={(v) => onEditRowCell(model.row, c.id, v)}
                      />
                    </div>
                    )
                  })}
                  <RowSummaryCells
                    cols={pinnedSummary}
                    model={model}
                    editable={editable}
                    onEditProgress={onEditProgress}
                  />
                </div>

                {/* attr block (scrolls) */}
                <div
                  className={cn('flex flex-shrink-0 items-center border-r border-[var(--line2)]', rowBg)}
                  style={{ width: attrW, height: ROW_H }}
                >
                  {scrollCols.map((c, i) => {
                    const ci = pinAttrCount + i + 1
                    const st = range.cellState(vRow.index, ci)
                    const note = notes?.get(noteKey(model.row.id, String(c.id)))
                    return (
                    <div
                      key={c.id}
                      {...range.cellProps(String(model.row.id), String(c.id))}
                      {...noteHoverProps(note)}
                      className="relative h-full overflow-hidden"
                      style={{ width: cw(c), ...selectionStyle(st) }}
                    >
                      {note && <NoteMark />}
                      {st?.handle && <FillHandle props={range.fillHandleProps} />}
                      <AttrCell
                        onEnterNext={() =>
                          range.enterNext({ rowId: String(model.row.id), colKey: String(c.id) })
                        }
                        row={model.row}
                        column={c}
                        members={members}
                        rows={plainRows}
                        computedValue={computedValue}
                        editable={editable}
                        autoStatusBadge={
                          c.id === autoStatusColId ? model.status : undefined
                        }
                        autoStatusDelayWeeks={
                          c.id === autoStatusColId ? model.statusDelayWeeks : undefined
                        }
                        viewedWeekIso={viewedWeekIso}
                        onSave={(v) => onEditRowCell(model.row, c.id, v)}
                      />
                    </div>
                    )
                  })}
                  <RowSummaryCells
                    cols={scrollSummary}
                    model={model}
                    editable={editable}
                    onEditProgress={onEditProgress}
                  />
                </div>

                {/* week cells (virtualized) */}
                <div
                  className={cn(
                    'relative flex-shrink-0 transition-colors duration-300',
                    isFocus && 'bg-[#FCEFD0]',
                  )}
                  style={{ width: gridW, height: ROW_H }}
                >
                  {visibleWeeks.map((wi) => {
                    const cell = model.gantt.cells[wi]
                    // Past weeks show ACTUAL, which is now derived from 日報
                    // (work logs) — so only planned (current/future) cells are
                    // hand-editable. Actuals are entered on the 日報 page. 子を持つ
                    // 親は月表示でだけ入力でき、入れた数字はその月の見積になる
                    // （表示は子の合計＋未割当。isCellEditable / buildEdit）。
                    const cellEditable = isCellEditable(model, wi)
                    const isEditing =
                      editing?.rowId === model.row.id && editing.wi === wi
                    if (isEditing) {
                      const past = wi < lineIndex && live
                      // 週を足し合わせた月の値は 74.99999999 のような浮動小数の誤差を持つ
                      // ので、編集欄には 0.01 単位に丸めて出す（75 が 74.9999 に見える）。
                      const current = round2(past ? cell?.actual ?? 0 : cell?.planned ?? 0)
                      return (
                        <WeekCellInput
                          key={wi}
                          left={(wi - hidden) * weekColWidth}
                          width={weekColWidth}
                          initial={current}
                          seed={editing.seed}
                          onCommitMove={(value, dir) => {
                            onSaveWeek(buildEdit(model, wi, value))
                            // Tab/arrow/Enter move to the next cell; blur closes.
                            if (dir) moveEditing({ rowId: model.row.id, wi }, dir)
                            else setEditing(null)
                          }}
                          onCancel={() => setEditing(null)}
                        />
                      )
                    }
                    const selected =
                      selRect != null &&
                      vRow.index >= selRect.r0 &&
                      vRow.index <= selRect.r1 &&
                      wi >= selRect.w0 &&
                      wi <= selRect.w1
                    const colIso = fmtISO(weeks[wi])
                    const weekNote = notes?.get(
                      noteKey(model.row.id, isMonth ? monthCellKey(colIso) : weekCellKey(colIso)),
                    )
                    const weekNotes = isMonth
                      ? (monthWeeks?.get(colIso) ?? []).flatMap((weekIso) => {
                          const note = notes?.get(noteKey(model.row.id, weekCellKey(weekIso)))
                          return note ? [{ weekIso, note }] : []
                        })
                      : []
                    return (
                      <WeekCellView
                        key={wi}
                        weekIso={fmtISO(weeks[wi])}
                        note={weekNote ?? weekNotes[0]?.note}
                        cell={cell}
                        monthStart={monthStart[wi]}
                        left={(wi - hidden) * weekColWidth}
                        width={weekColWidth}
                        live={live}
                        editable={cellEditable}
                        selected={selected}
                        mark={parentMark(model, wi)}
                        // 子でない行はすべて「親」の見た目（子を持たない単独タスクも含む）。
                        isParent={!isChild}
                        onMouseDown={(e) => {
                          // Left button only; Shift extends the existing range.
                          if (e.button !== 0) return
                          beginCellDrag(model, wi, e.shiftKey)
                        }}
                        // クリックは「選択」だけ（Excel と同じ）。編集に入るのは
                        // ダブルクリック・Enter・F2・数字キー。矢印キーはセル移動。
                        onDoubleClick={() => {
                          if (cellEditable) setEditing({ rowId: model.row.id, wi })
                        }}
                        onHover={(e) => {
                          const drag = dragRef.current
                          // Only a move that REACHES ANOTHER CELL counts as a
                          // drag; jitter inside the pressed cell stays a click.
                          if (
                            drag &&
                            (drag.start.wi !== wi ||
                              drag.start.rowId !== String(model.row.id))
                          ) {
                            drag.moved = true
                            setSel((prev) =>
                              prev
                                ? {
                                    anchor: prev.anchor,
                                    focus: { rowId: String(model.row.id), wi },
                                  }
                                : prev,
                            )
                          }
                          if (
                            !weekNote &&
                            weekNotes.length === 0 &&
                            !model.rollup?.estimate[wi] &&
                            (!cell || ((cell.planned ?? 0) <= 0 && (cell.actual ?? 0) <= 0))
                          ) {
                            hideTip()
                            return
                          }
                          showTip(
                            e.clientX + 14,
                            e.clientY + 14,
                            tooltipFor(model, cell, wi, weekNote, weekNotes),
                          )
                        }}
                        onLeave={hideTip}
                      />
                    )
                  })}
                  {/* progress / delay bar: thin line under the task span. green =
                      progress, red = behind (expected − progress). Shows 遅れ量. */}
                  {(() => {
                    const s = model.startIdx
                    const f = model.finishIdx
                    if (s == null || f == null || model.progress == null) return null
                    if (model.gantt.plannedSum <= 0) return null
                    if (f < hidden) return null
                    const s0 = Math.max(s, hidden)
                    const x0 = (s0 - hidden) * weekColWidth
                    const spanW = (f - s0 + 1) * weekColWidth
                    const pf = Math.max(0, Math.min(1, model.progress / 100))
                    const ef = Math.max(0, Math.min(1, model.expectedPct))
                    return (
                      <div
                        className="pointer-events-none absolute z-[2]"
                        style={{ left: x0, bottom: 2, width: spanW, height: 3 }}
                        title={`進捗 ${model.progress}%${
                          model.behind ? `／予定比 遅れ ${Math.round((ef - pf) * 100)}pt` : '（オントラック）'
                        }`}
                      >
                        <div
                          className="absolute inset-0 rounded-full"
                          style={{ background: 'rgba(51,50,44,.10)' }}
                        />
                        <div
                          className="absolute top-0 h-full rounded-full"
                          style={{
                            left: 0,
                            width: `${pf * 100}%`,
                            background: model.behind ? '#6FA98F' : '#266B53',
                          }}
                        />
                        {model.behind && ef > pf && (
                          <div
                            className="absolute top-0 h-full rounded-full"
                            style={{
                              left: `${pf * 100}%`,
                              width: `${(ef - pf) * 100}%`,
                              background: '#A8442B',
                            }}
                          />
                        )}
                      </div>
                    )
                  })()}
                </div>
              </div>
            )
          })}

          {/* ---- Dependency lines (toggle) — SVG overlay in the week area.
              Positioned after pinned+attr so it can't paint over the frozen
              columns (which are sticky z-20 and cover it on horizontal scroll). */}
          {showDepLines && depLines.length > 0 && (
            <svg
              className="pointer-events-none absolute z-[12]"
              style={{ left: pinnedW + attrW, top: HEAD_H, width: gridW, height: totalH }}
              width={gridW}
              height={totalH}
            >
              <defs>
                <marker id="dep-a" markerWidth="7" markerHeight="7" refX="5.5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6 Z" fill="var(--ink3)" />
                </marker>
                <marker id="dep-av" markerWidth="7" markerHeight="7" refX="5.5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6 Z" fill="#A8442B" />
                </marker>
              </defs>
              {depLines.map((l, i) => (
                <path
                  key={i}
                  d={`M ${l.x1} ${l.y1} L ${l.x2} ${l.y2}`}
                  fill="none"
                  stroke={l.violation ? '#A8442B' : 'var(--ink3)'}
                  strokeWidth={l.violation ? 1.8 : 1.3}
                  strokeDasharray={l.violation ? undefined : '3 2'}
                  markerEnd={`url(#${l.violation ? 'dep-av' : 'dep-a'})`}
                  opacity={0.85}
                />
              ))}
            </svg>
          )}

          {/* ---- Selection outline (Excel-style range) ----
              One rectangle over the whole selection rather than a border per
              cell, so the range reads as a single block. z-[13] keeps it above
              the coloured cells but below the frozen columns (z-20), which is
              what makes it disappear behind them on horizontal scroll. */}
          {selRect && (
            <div
              className="pointer-events-none absolute z-[13] rounded-[2px]"
              style={{
                left: pinnedW + attrW + (Math.max(selRect.w0, hidden) - hidden) * weekColWidth,
                top: HEAD_H + selRect.r0 * ROW_H,
                width: Math.max(0, selRect.w1 - Math.max(selRect.w0, hidden) + 1) * weekColWidth,
                height: (selRect.r1 - selRect.r0 + 1) * ROW_H,
                border: '2px solid var(--green)',
                boxShadow: '0 0 0 1px rgba(255,255,255,.5) inset',
              }}
            />
          )}

          {/* ---- Vertical today / as-of line (in the week area) ----
              z-10: above the colored week cells but BELOW the frozen columns
              (z-20) so it never paints over the pinned region when the today
              column scrolls behind it. 2px wide, full body height. */}
          {lineIndex >= 0 && (
            <div
              className="pointer-events-none absolute z-10"
              style={{
                left: pinnedW + attrW + lineXInGrid - 1,
                top: HEAD_H,
                width: 2,
                height: totalH,
                background: lineColor,
              }}
            />
          )}

          {/* in-flow spacer so the sticky footer's natural position is the
              bottom (the body rows above are absolutely positioned). */}
          <div aria-hidden style={{ height: totalH + (onAddRow && editable ? ADD_H : 0) }} />

          {/* ---- 末尾の「＋ 新規行」: 行の一番下に常にある。押しても位置が動かない
              よう、ボタンは左に固定（横スクロールしても見える）。 ---- */}
          {onAddRow && editable && (
            <div
              className="absolute left-0 border-b border-[var(--line2)]"
              style={{ top: HEAD_H + totalH, height: ADD_H, width: totalW }}
            >
              <button
                type="button"
                onClick={onAddRow}
                title="行を末尾に追加（続けて何行でも追加できます）"
                className="sticky left-0 z-20 flex h-full items-center gap-1.5 border-r border-[var(--line)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink3)] hover:bg-[var(--line2)] hover:text-[var(--green-d)]"
                style={{ width: pinnedW }}
              >
                <PlusIcon className="h-[13px] w-[13px]" />
                新規行を追加
              </button>
            </div>
          )}

          {/* ---- 週計 footer (sticky bottom): per-week + grand totals over the
              rows currently shown (filter-aware) ---- */}
          <div
            className="sticky bottom-0 z-[35] flex border-t border-[var(--line)] bg-[#F4F1E8]"
            style={{ width: totalW, height: FOOT_H }}
          >
            <div
              className="sticky left-0 z-[36] flex flex-shrink-0 items-center border-r border-[var(--line)] bg-[#F4F1E8]"
              style={{ width: pinnedW, height: FOOT_H }}
            >
              <div
                className="px-2 text-[11px] font-semibold text-[var(--ink2)]"
                style={{ width: idW }}
                title="表示中の行の週ごとの合計（絞り込み連動／子タスクは合算、親の二重計上なし）。今日より前=実績、今週以降=予定。"
              >
                週計
              </div>
              {pinnedCols.map((c) => (
                <div key={c.id} style={{ width: cw(c) }} />
              ))}
              <FooterSummaryCells cols={pinnedSummary} footTotals={footTotals} />
            </div>
            <div
              className="flex flex-shrink-0 items-center border-r border-[var(--line2)] bg-[#F4F1E8]"
              style={{ width: attrW, height: FOOT_H }}
            >
              {scrollCols.map((c) => (
                <div key={c.id} style={{ width: cw(c) }} />
              ))}
              <FooterSummaryCells cols={scrollSummary} footTotals={footTotals} />
            </div>
            <div className="relative flex-shrink-0" style={{ width: gridW, height: FOOT_H }}>
              {visibleWeeks.map((wi) => {
                // Single line: past weeks (今日より前) show 実績, this week onward
                // (今週以降) shows 予定. Rounded to a whole number.
                const past = wi < lineIndex
                const exact = past ? footTotals.actual[wi] : footTotals.planned[wi]
                const val = Math.round(exact)
                if (val <= 0) return null
                // 稼働上限（人数×稼働日×1日の時間）を超えた分。0.5h 未満は出さない。
                const cap = capacity?.[wi]
                const over = cap != null ? Math.round(exact - cap) : 0
                return (
                  <div
                    key={wi}
                    className={cn(
                      'absolute top-0 flex h-full items-center justify-center leading-none',
                      monthStart[wi] && 'shadow-[inset_1px_0_0_var(--line2)]',
                    )}
                    style={{ left: (wi - hidden) * weekColWidth, width: weekColWidth }}
                    title={
                      cap != null
                        ? `${round1(exact)}h ／ 稼働上限 ${round1(cap)}h` +
                          (over > 0 ? `（${over}h 超過）` : `（残り ${Math.round(cap - exact)}h）`)
                        : undefined
                    }
                  >
                    <div className="flex flex-col items-center gap-[2px]">
                      <span
                        className="text-[9.5px] font-semibold"
                        style={{ color: over > 0 ? '#A8442B' : past ? '#33322c' : '#8a8778' }}
                      >
                        {val}
                      </span>
                      {over > 0 && (
                        <span className="text-[8.5px] font-bold text-[#A8442B]">+{over}</span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {selSum && (
        <div
          className="pointer-events-none absolute bottom-[40px] right-4 z-[45] rounded-lg bg-[var(--ink)] px-3 py-1.5 text-[12px] font-medium text-white shadow-lg"
          title="選んだセルに出ている数字の合計（過去週=実績、今週以降=予定）。親の行は子の合算なので、親と子を一緒に選ぶと二重に入ります。"
        >
          合計 {selSum.sum}h
          <span className="ml-2 text-[11px] font-normal opacity-75">
            {selCount}セル（入力あり {selSum.n}）
          </span>
        </div>
      )}

      {settingsColId && (
        <ColumnSettingsModal
          column={ordered.find((c) => c.id === settingsColId)!}
          columns={ordered}
          sheetId={sheetId}
          onClose={() => setSettingsColId(null)}
        />
      )}

      {rowMenu &&
        (() => {
          const model = displayRows.find((r) => String(r.row.id) === rowMenu.rowId)
          if (!model) return null
          const ck = rowMenu.cellKey
          const note = ck ? notes?.get(noteKey(model.row.id, ck)) : undefined
          const insertHint = sort ? '並べ替え中は使えません' : undefined
          return (
            <ContextMenu
              at={rowMenu.at}
              items={[
                {
                  key: 'open',
                  label: '開く（全項目・変更履歴）',
                  onClick: () => onOpenRecord(model.row),
                },
                ...(ck && onEditNote && editable
                  ? [
                      {
                        key: 'note',
                        // 月のセルで書くのは月のメモ。週のメモは週表示で直す。
                        label: `${ck.startsWith('m:') ? '月の' : ''}${note ? 'メモを編集…' : 'メモを追加…'}`,
                        onClick: () => onEditNote(model.row, ck),
                      },
                      ...(note && onDeleteNote
                        ? [
                            {
                              key: 'note-del',
                              label: ck.startsWith('m:') ? '月のメモを削除' : 'メモを削除',
                              onClick: () => onDeleteNote(model.row, ck),
                            },
                          ]
                        : []),
                    ]
                  : []),
                {
                  key: 'milestones',
                  label: 'フェーズ（◇）を編集',
                  onClick: () => onEditMilestones(model.row),
                },
                {
                  key: 'deps',
                  label: '先行タスク（依存）を設定',
                  onClick: () => onEditDeps(model.row),
                },
                ...(onInsertRow && editable
                  ? [
                      {
                        key: 'above',
                        label: '上に行を挿入',
                        separatorBefore: true,
                        disabled: !!sort,
                        hint: insertHint,
                        onClick: () => onInsertRow(model.row, 'above'),
                      },
                      {
                        key: 'below',
                        label: '下に行を挿入',
                        disabled: !!sort,
                        hint: insertHint,
                        onClick: () => onInsertRow(model.row, 'below'),
                      },
                    ]
                  : []),
                ...(editable ? [{
                  key: 'child',
                  label: '子タスクを追加',
                  separatorBefore: !(onInsertRow && editable),
                  // サブタスクの下にさらに子は作れない（サーバ側の決まり）。
                  disabled: model.depth === 1,
                  onClick: () => onAddChild(model.row),
                }] : []),
                // 親タスク: 「◯月まで内訳確定」— その月までは未割当を捨て、子の合計だけにする。
                ...(model.hasChildren && editable && onSetBreakdown && breakdownChoices
                  ? [
                      ...breakdownChoices.map((c, i) => ({
                        key: `bd-${c.until}`,
                        label: `${c.label}まで内訳を確定`,
                        separatorBefore: i === 0,
                        disabled: (model.row.breakdown_until ?? null) === c.until,
                        hint: (model.row.breakdown_until ?? null) === c.until ? '確定済み' : undefined,
                        onClick: () => onSetBreakdown(model.row, c.until),
                      })),
                      ...(model.row.breakdown_until
                        ? [
                            {
                              key: 'bd-clear',
                              label: `内訳確定を取り消す（${Number(model.row.breakdown_until.slice(5, 7))}月まで確定中）`,
                              onClick: () => onSetBreakdown(model.row, null),
                            },
                          ]
                        : []),
                    ]
                  : []),
                ...(editable
                  ? [
                      {
                        key: 'delete',
                        label: '行を削除',
                        danger: true,
                        separatorBefore: true,
                        onClick: () => onDeleteRow(model.row),
                      },
                    ]
                  : []),
              ]}
              onClose={() => setRowMenu(null)}
            />
          )
        })()}

      {/* Always mounted, moved/filled imperatively by showTip/hideTip. */}
      <div
        ref={tipRef}
        className="pointer-events-none fixed left-0 top-0 z-50 whitespace-nowrap rounded-lg bg-[var(--ink)] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-white"
        style={{ visibility: 'hidden' }}
      />
    </div>
  )
}

/** Next sort direction for a header title click: none → 昇順 → 降順 → none. */
function cycleDir(dir: SortDir | null): SortDir | null {
  if (dir === 'asc') return 'desc'
  if (dir === 'desc') return null
  return 'asc'
}

function HeadCell({
  children,
  className,
  style,
  sortDir,
  onClick,
  filterActive,
  titleText,
  wrap,
}: {
  children: React.ReactNode
  className?: string
  style?: React.CSSProperties
  /** Current sort direction for this column, or null when inactive. */
  sortDir?: SortDir | null
  /** When provided, the header becomes a clickable trigger (menu or sort). */
  onClick?: () => void
  /** Show a filled funnel when this column has an active filter. */
  filterActive?: boolean
  /** Full column name, put FIRST in the tooltip so a title too long for the
   *  column can still be read on hover (要望: 並べ替えの説明しか出なくて見えない). */
  titleText?: string
  /** Let the title wrap to two lines instead of being cut on one. Only the
   *  attribute columns turn this on — the 予定計/実績計 heads are short fixed
   *  labels that read better on a single line. */
  wrap?: boolean
}) {
  const base = cn(
    'flex h-full flex-shrink-0 items-center px-2.5 text-[11px] font-medium text-[var(--ink3)]',
    !wrap && 'overflow-hidden text-ellipsis whitespace-nowrap',
  )
  const sortHint = 'クリックで並べ替え（昇順→降順→解除）'
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={titleText ? `${titleText}\n${sortHint}` : sortHint}
        className={cn(
          base,
          'cursor-pointer select-none text-left hover:text-[var(--ink2)]',
          (sortDir || filterActive) && 'text-[var(--ink)]',
          className,
        )}
        style={style}
      >
        <span
          className={
            wrap
              ? 'line-clamp-2 min-w-0 break-words leading-[1.25]'
              : 'overflow-hidden text-ellipsis whitespace-nowrap'
          }
        >
          {children}
        </span>
        <SortArrow dir={sortDir ?? null} />
        {filterActive && (
          <span className="ml-0.5 text-[9px] leading-none text-[var(--green-d)]" title="絞り込み中">
            ⏷
          </span>
        )}
      </button>
    )
  }
  return (
    <div className={cn(base, className)} style={style} title={titleText}>
      {children}
    </div>
  )
}

/** ID column header — sort-only menu (no filter; key_value is the row key), plus
 *  the same drag handle every other column has. */
function IdHead({
  width,
  sortDir,
  onSort,
  onResizeStart,
  onResizeReset,
}: {
  width: number
  sortDir: SortDir | null
  onSort: (dir: SortDir | null) => void
  onResizeStart: (e: React.MouseEvent) => void
  onResizeReset: () => void
}) {
  return (
    <div className="relative flex-shrink-0" style={{ width }}>
      <HeadCell style={{ width }} sortDir={sortDir} onClick={() => onSort(cycleDir(sortDir))}>
        ID
      </HeadCell>
      <div
        onMouseDown={onResizeStart}
        onDoubleClick={onResizeReset}
        title="ドラッグで列幅を変更（ダブルクリックで自動幅に戻す）"
        className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-[var(--green-l)]/40"
      />
    </div>
  )
}

/** Attribute-column header: the TITLE cycles the sort, the ⋮ opens the filter
 *  menu, and a drag handle on the right edge resizes (double-click restores the
 *  auto/content width). */
function AttrHead({
  col,
  width,
  sortDir,
  filter,
  options,
  open,
  onToggleMenu,
  onSort,
  onFilter,
  onOpenSettings,
  onResizeStart,
  onResizeReset,
}: {
  col: Column
  width: number
  sortDir: SortDir | null
  filter: ColFilter | undefined
  options: ColFilterOptions | undefined
  open: boolean
  onToggleMenu: () => void
  onSort: (dir: SortDir | null) => void
  onFilter: (next: ColFilter | undefined) => void
  onOpenSettings: () => void
  onResizeStart: (e: React.MouseEvent) => void
  onResizeReset: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const opts: ColFilterOptions = options ?? {
    kind: filterKindOf(col),
    values: [],
    hasBlank: false,
    numMin: null,
    numMax: null,
  }
  return (
    <div ref={ref} className="relative flex flex-shrink-0 items-center" style={{ width }}>
      {/* Title sorts, ⋮ filters — the same split as the table view so the two
          grids behave identically (要望: スケジュールもテーブルと同じ仕様に). */}
      <HeadCell
        className="min-w-0 flex-1"
        sortDir={sortDir}
        filterActive={!!filter}
        titleText={col.name}
        wrap
        onClick={() => onSort(cycleDir(sortDir))}
      >
        {col.name}
      </HeadCell>
      <button
        type="button"
        onClick={onToggleMenu}
        title={filter ? '絞り込み中（クリックで変更・解除）' : 'この列で絞り込む（フィルタ）'}
        className={cn(
          'mr-1.5 flex h-[20px] w-[20px] flex-shrink-0 items-center justify-center rounded-full',
          filter
            ? 'bg-[var(--green)] text-white'
            : 'text-[var(--ink3)] hover:bg-[var(--line2)] hover:text-[var(--ink)]',
        )}
        aria-label={filter ? '絞り込み中（変更・解除）' : 'この列で絞り込む'}
      >
        <FilterIcon className="h-[12px] w-[12px]" />
      </button>
      <div
        onMouseDown={onResizeStart}
        onDoubleClick={onResizeReset}
        title="ドラッグで列幅を変更（ダブルクリックで自動幅に戻す）"
        className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-[var(--green-l)]/40"
      />
      {open && (
        <ColumnHeaderMenu
          colName={col.name}
          kind={filterKindOf(col)}
          options={opts}
          filter={filter}
          // Sorting lives on the title now, so this menu is filter-only.
          sortDir={null}
          filterable
          sortable={false}
          anchorRef={ref}
          onSort={() => {}}
          onFilter={onFilter}
          onOpenSettings={onOpenSettings}
          onClose={onToggleMenu}
        />
      )}
    </div>
  )
}

/** Inline-editable row ID (key_value). Click to edit; Enter/blur saves, Esc
 *  cancels. Read-only when the grid is in as-of mode. Duplicate IDs are allowed,
 *  so this is a free rename. */
function EditableKey({
  value,
  editable,
  onSave,
}: {
  value: string
  editable: boolean
  onSave: (v: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [val, setVal] = useState(value)
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)

  useEffect(() => {
    if (editing) {
      ref.current?.focus()
      ref.current?.select()
      done.current = false
    }
  }, [editing])
  useEffect(() => {
    if (!editing) setVal(value)
  }, [value, editing])

  function commit() {
    if (done.current) return
    done.current = true
    const next = val.trim()
    setEditing(false)
    if (next && next !== value) onSave(next)
  }

  if (!editable) {
    return (
      <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap" title={value}>
        {value}
      </span>
    )
  }
  if (editing) {
    return (
      <input
        ref={ref}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          }
          if (e.key === 'Escape') {
            e.preventDefault()
            done.current = true
            setEditing(false)
          }
        }}
        className="w-full min-w-0 flex-1 rounded border-[1.5px] border-[var(--green-l)] bg-[var(--surface)] px-1 text-[12.5px] font-semibold outline-none"
      />
    )
  }
  return (
    <button
      type="button"
      title={value ? `${value} — ダブルクリックでID編集` : 'IDを編集（ダブルクリック）'}
      data-cell-editor
      onClick={() => setEditing(true)}
      className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-left hover:text-[var(--green-d)] hover:underline"
    >
      {value}
    </button>
  )
}

/** One attribute cell. Lookup columns resolve read-only; status is editable
 *  (badge when idle, dropdown when clicked); others inline-edit when `editable`,
 *  else read-only. When `autoStatusBadge` is provided the status column is
 *  read-only and shows the computed badge (Feature 6). */
function AttrCell({
  row,
  column,
  members,
  rows,
  computedValue,
  editable,
  autoStatusBadge,
  autoStatusDelayWeeks,
  viewedWeekIso,
  onSave,
  onEnterNext,
}: {
  row: Row
  column: Column
  members: Member[]
  rows: Row[]
  computedValue: (column: Column, row: Row) => string | null
  editable: boolean
  /** Enter で確定したら1つ下のセルへ（範囲選択と同じ動き）。 */
  onEnterNext?: () => void
  autoStatusBadge?: StatusBadge | null
  /** Weeks behind (何週遅延) for the auto-status column; shown next to the badge. */
  autoStatusDelayWeeks?: number | null
  /** Viewed week — weekly-reset columns blank their value outside this week. */
  viewedWeekIso?: string
  onSave: (v: CellValue) => void
}) {
  // Weekly-reset: outside the value's own week, show empty (still editable to set
  // this week's value). onSave still writes to the real row (via the parent).
  const stale =
    !!column.config?.weekly_reset &&
    !!viewedWeekIso &&
    row.data[`__wk_${column.id}`] !== viewedWeekIso
  const effRow = stale ? { ...row, data: { ...row.data, [column.id]: null } } : row
  // Auto-derived status (read-only computed badge).
  if (column.type === 'status' && autoStatusBadge !== undefined) {
    const delay = autoStatusDelayWeeks ?? null
    return (
      <div
        className="flex h-full items-center gap-1 px-2.5"
        title={
          delay
            ? `現在フェーズ：${autoStatusBadge?.label ?? '—'}（実績が予定に対して約${delay}週遅延）`
            : '現在フェーズから自動判定（読み取り専用）'
        }
      >
        {autoStatusBadge ? (
          <Badge color={autoStatusBadge.color} bg={autoStatusBadge.bg}>
            {autoStatusBadge.label}
          </Badge>
        ) : (
          <span className="text-[12px] text-[var(--ink3)]">—</span>
        )}
        {delay ? (
          <span
            className="flex-shrink-0 whitespace-nowrap rounded bg-[#FAE6E0] px-1 text-[10px] font-semibold leading-[16px] text-[#A8442B]"
          >
            {delay}週遅延
          </span>
        ) : null}
      </div>
    )
  }
  // Lookup is always read-only resolved; status is editable only in live mode
  // (as-of view shows the computed badge). Everything else edits when editable.
  if (isComputed(column)) {
    return (
      <InlineCell
        row={row}
        column={column}
        members={members}
        computedValue={computedValue}
        compact
        onSave={onSave}
      />
    )
  }
  if (editable || column.type === 'status') {
    return (
      <InlineCell
        row={effRow}
        column={column}
        members={members}
        rows={rows}
        computedValue={computedValue}
        compact
        editable={editable}
        onSave={onSave}
        onEnterCommit={onEnterNext}
      />
    )
  }
  return <ReadonlyCell row={effRow} column={column} members={members} computedValue={computedValue} />
}

function ReadonlyCell({
  row,
  column,
  members,
  computedValue,
}: {
  row: Row
  column: Column
  members: Member[]
  computedValue: (column: Column, row: Row) => string | null
}) {
  // Read-only mode (as-of snapshot) must match the editable InlineCell's vertical
  // centering — otherwise text/avatars stick to the cell top ("上寄せ").
  if (column.type === 'member') {
    const id = row.data[column.id]
    const m = members.find((x) => String(x.id) === String(id ?? ''))
    return (
      <div
        className="flex h-full items-center gap-1.5 overflow-hidden px-2.5 text-[12px]"
        title={m?.name}
      >
        {m ? (
          <>
            <Avatar name={m.name} seed={String(m.id)} />
            <span className="overflow-hidden text-ellipsis whitespace-nowrap">{m.name}</span>
          </>
        ) : (
          <span className="text-[var(--ink3)]">—</span>
        )}
      </div>
    )
  }
  if (isComputed(column)) {
    const lv = computedValue(column, row) ?? ''
    return (
      <div
        className="flex h-full items-center overflow-hidden text-ellipsis whitespace-nowrap px-2.5 text-[12.5px] text-[var(--ink3)]"
        title={lv || undefined}
      >
        {lv}
      </div>
    )
  }
  // Dropdown: keep the colored badge (read-only), matching the editable view.
  if (column.type === 'dropdown') {
    const dv = row.data[column.id]
    const opt = (column.config?.options ?? []).find((o) => o.value === String(dv ?? ''))
    return (
      <div className="flex h-full items-center px-2.5">
        {dv == null || dv === '' ? null : (
          <Badge bg={opt?.color ?? '#EFEDE4'} color="#3a382f">
            {String(dv)}
          </Badge>
        )}
      </div>
    )
  }
  const v = row.data[column.id]
  const vs = v == null || v === '' ? '' : String(v)
  return (
    <div
      className="flex h-full items-center overflow-hidden text-ellipsis whitespace-nowrap px-2.5 text-[12.5px]"
      title={vs || undefined}
    >
      {vs}
    </div>
  )
}

/** 親の列に添える印。info=未割当、warn=締めた月（今月以前）に未割当が残る、over=見積超過。 */
interface CellMark {
  text: string
  tone: 'info' | 'warn' | 'over'
}

const MARK_COLOR: Record<CellMark['tone'], string> = {
  info: '#5B7FA6',
  warn: '#B7791F',
  over: '#B4533A',
}

/** 月表示（幅がある）は小さな文字で併記、週表示（22px）は右下の三角だけ
 *  （右上の三角はセルのメモが使っている）。
 *  詳しい内訳はツールチップ。 */
function CellMarkView({ mark, wide }: { mark: CellMark; wide: boolean }) {
  const color = MARK_COLOR[mark.tone]
  if (wide)
    return (
      <span
        className="pointer-events-none absolute bottom-[1px] right-[2px] z-[2] text-[8px] font-semibold leading-none"
        style={{ color }}
      >
        {mark.text}
      </span>
    )
  return (
    <span
      className="pointer-events-none absolute bottom-0 right-0 z-[2] h-0 w-0"
      style={{
        borderBottom: `6px solid ${color}`,
        borderLeft: '6px solid transparent',
      }}
    />
  )
}

interface WeekCellViewProps {
  /** この列の週（YYYY-MM-DD）。右クリックでメモを付けるときの目印。 */
  weekIso: string
  note?: CellNote
  cell: WeekCell | null
  monthStart: boolean
  left: number
  width: number
  live: boolean
  editable: boolean
  /** Inside the current range selection — tinted so partial ranges stay legible. */
  selected: boolean
  /** 親の列の印（未割当・見積超過）。 */
  mark?: CellMark
  /** 子を持つ親タスクの行。色を濃く・数字を太く大きくして子と見分ける。 */
  isParent?: boolean
  onMouseDown: (e: React.MouseEvent) => void
  onDoubleClick: () => void
  onHover: (e: React.MouseEvent) => void
  onLeave: () => void
}

function WeekCellView({
  weekIso,
  note,
  cell,
  monthStart,
  left,
  width,
  live,
  editable,
  selected,
  mark,
  isParent,
  onMouseDown,
  onDoubleClick,
  onHover,
  onLeave,
}: WeekCellViewProps) {
  const planned = cell?.planned ?? 0
  const actual = cell?.actual ?? 0
  // Show the cell (phase fill + numbers) whenever it has any plan or actual.
  const colored = !!(cell && (planned > 0 || actual > 0) && cell.color)
  const plannedColor = cell?.changed && live ? 'var(--accent)' : isParent ? '#5c5a4c' : '#8a8778'
  // 親は工程色を黒寄りに濃くして、子の薄い色と並べても見分けがつくようにする。
  const fill = colored ? (isParent ? `color-mix(in srgb, ${cell!.color} 78%, #2a2a22)` : cell!.color) : undefined
  // Whole hours in the cell; the hover tooltip still shows the exact value.
  const fmt = fmtHours

  return (
    <div
      className={cn(
        // select-none: マウスで範囲選択したとき、数字が青く反転（文字選択）しないように。
        'group/cell absolute top-0 flex h-full select-none flex-col items-center justify-center leading-none',
        editable && 'cursor-pointer hover:shadow-[inset_0_0_0_1.5px_var(--green-l)]',
        monthStart && 'shadow-[inset_1px_0_0_var(--line2)]',
        editable && !colored && 'hover:bg-[var(--line2)]',
      )}
      style={{ left, width, background: fill }}
      data-week={weekIso}
      onMouseDown={onMouseDown}
      onDoubleClick={onDoubleClick}
      onMouseMove={onHover}
      onMouseLeave={onLeave}
    >
      {selected && (
        <span
          className="pointer-events-none absolute inset-0 z-[1]"
          style={{ background: 'rgba(38,107,83,.14)' }}
        />
      )}
      {note && <NoteMark />}
      {mark && <CellMarkView mark={mark} wide={width >= 40} />}
      {(cell?.milestoneActual || cell?.milestoneMarker) && (
        <span
          title={cell ? milestoneTip(cell) : undefined}
          className="absolute left-0 top-1/2 z-[3] h-[5px] w-[5px] border-[1px] border-[var(--ink)]"
          style={{
            transform: 'translate(-50%,-50%) rotate(45deg)',
            background: cell?.milestoneActual ? 'var(--ink)' : 'white',
          }}
        />
      )}
      {colored && (
        <>
          {/* top = 予定 (planned) */}
          {planned > 0 && (
            <span
              className={isParent ? 'text-[10.5px]' : 'text-[9px]'}
              style={{
                color: plannedColor,
                fontWeight: isParent || (cell?.changed && live) ? 700 : 500,
              }}
            >
              {fmt(planned)}
            </span>
          )}
          {/* divider: only when both rows show, to make the 上=予定 / 下=実績 split explicit */}
          {planned > 0 && actual > 0 && (
            <span className="my-[1px] h-px w-[62%]" style={{ background: 'rgba(51,50,44,.14)' }} />
          )}
          {/* bottom = 実績 (actual) */}
          {actual > 0 && (
            <span
              className={isParent ? 'text-[11px] font-bold' : 'text-[9.5px] font-semibold'}
              style={{ color: '#33322c' }}
            >
              {fmt(actual)}
            </span>
          )}
        </>
      )}
    </div>
  )
}

/** In-place numeric editor for a single week cell. Commits the value and, when a
 *  direction is given (Tab/Shift+Tab/arrows/Enter), asks the grid to move to the
 *  next cell so values can be entered without reaching for the mouse (Feature 1).
 *  Blur commits without moving; Esc cancels. */
function WeekCellInput({
  left,
  width,
  initial,
  seed,
  onCommitMove,
  onCancel,
}: {
  left: number
  width: number
  initial: number
  /** Character typed to open the editor — replaces the value, as in Excel. */
  seed?: string
  onCommitMove: (value: number | null, dir: 'up' | 'down' | 'left' | 'right' | null) => void
  onCancel: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const [val, setVal] = useState(seed ?? (initial ? String(initial) : ''))
  const done = useRef(false)

  useEffect(() => {
    ref.current?.focus()
    // Opened by a click or Enter: select all, so typing replaces the value.
    // Opened by typing: the seed is already the whole value, caret at the end.
    // (setSelectionRange is not allowed on type=number, hence the plain focus.)
    if (!seed) ref.current?.select()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function commit(dir: 'up' | 'down' | 'left' | 'right' | null) {
    if (done.current) return
    done.current = true
    const trimmed = val.trim()
    if (trimmed === '') {
      onCommitMove(null, dir)
      return
    }
    const n = Number(trimmed)
    onCommitMove(Number.isFinite(n) ? n : null, dir)
  }

  // Caret-aware so ←/→ only jump cells at the value's edges (else move the caret).
  const atStart = () => {
    const el = ref.current
    return !!el && el.selectionStart === 0 && el.selectionEnd === 0
  }
  const atEnd = () => {
    const el = ref.current
    return !!el && el.selectionStart === val.length && el.selectionEnd === val.length
  }

  return (
    <input
      ref={ref}
      type="number"
      inputMode="decimal"
      min={0}
      step="0.5"
      value={val}
      onChange={(e) => setVal(e.target.value)}
      onBlur={() => commit(null)}
      onKeyDown={(e) => {
        switch (e.key) {
          case 'Enter':
            e.preventDefault()
            commit('down')
            break
          case 'Tab':
            e.preventDefault()
            commit(e.shiftKey ? 'left' : 'right')
            break
          case 'ArrowDown':
            e.preventDefault()
            commit('down')
            break
          case 'ArrowUp':
            e.preventDefault()
            commit('up')
            break
          case 'ArrowRight':
            if (atEnd()) {
              e.preventDefault()
              commit('right')
            }
            break
          case 'ArrowLeft':
            if (atStart()) {
              e.preventDefault()
              commit('left')
            }
            break
          case 'Escape':
            e.preventDefault()
            done.current = true
            onCancel()
            break
        }
      }}
      // 数値入力の上下の三角ボタン（スピナー）は使わないので消す（矢印キーはセル移動に使う）。
      className="absolute top-0 z-[5] h-full rounded-[3px] border-[1.5px] border-[var(--green-l)] bg-[var(--surface)] text-center text-[11px] outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:m-0 [&::-webkit-outer-spin-button]:appearance-none"
      style={{ left, width: Math.max(width, 44) }}
    />
  )
}

/** Small chain/link glyph for the dependency (先行タスク) button. */
function LinkGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-[11px] w-[11px]"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9 12h6" />
      <path d="M10 8H8a4 4 0 1 0 0 8h2" />
      <path d="M14 8h2a4 4 0 1 1 0 8h-2" />
    </svg>
  )
}

/** 進捗 cell: manual % for leaf tasks (click to edit), read-only effort-weighted
 *  roll-up for parents. Colored red when behind the plan, green when on track. */
function ProgressCell({
  model,
  editable,
  onEdit,
}: {
  model: ScheduleRowModel
  editable: boolean
  onEdit: (value: number | null) => void
}) {
  const [editing, setEditing] = useState(false)
  const [val, setVal] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)

  const p = model.progress
  const hasPlan = model.gantt.plannedSum > 0
  const expected = Math.round(model.expectedPct * 100)
  const neutral = p == null || !hasPlan
  const color = neutral ? 'var(--ink3)' : model.behind ? '#A8442B' : '#266B53'
  const bg = neutral ? undefined : model.behind ? '#FAE6E0' : '#E6F0DB'
  const canEdit = editable && !model.progressRollup
  // Week-over-week change (前週からの差). Shown as a small delta next to the %.
  const prev = model.progressPrev
  const delta = p != null && prev != null ? p - prev : null

  useEffect(() => {
    if (editing) {
      setVal(p == null ? '' : String(p))
      ref.current?.focus()
      ref.current?.select()
      done.current = false
    }
  }, [editing, p])

  function commit() {
    if (done.current) return
    done.current = true
    setEditing(false)
    const t = val.trim()
    if (t === '') return onEdit(null)
    const n = Math.round(Number(t))
    if (!Number.isFinite(n)) return
    onEdit(Math.max(0, Math.min(100, n)))
  }

  if (editing) {
    return (
      <div className="flex items-center justify-end px-1.5" style={{ width: PROG_W }}>
        <input
          ref={ref}
          type="number"
          min={0}
          max={100}
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
            }
            if (e.key === 'Escape') {
              e.preventDefault()
              done.current = true
              setEditing(false)
            }
          }}
          className="w-[46px] rounded border-[1.5px] border-[var(--green-l)] bg-[var(--surface)] px-1 text-right text-[12px] outline-none"
        />
      </div>
    )
  }

  const title = hasPlan
    ? `進捗 ${p ?? '—'}% ／ 予定上は今日 ${expected}% 想定${model.behind ? '（ビハインド）' : ''}${
        model.progressRollup ? '（子タスクの集計）' : ''
      }${prev != null ? ` ／ 前週 ${prev}%` : ''}`
    : '進捗（予定がないため基準なし）'

  return (
    <button
      type="button"
      title={title}
      onClick={() => {
        if (canEdit) setEditing(true)
      }}
      className={cn(
        'flex h-full items-center justify-end px-2 text-[12px] font-semibold',
        canEdit ? 'cursor-pointer' : 'cursor-default',
      )}
      style={{ width: PROG_W, color }}
    >
      <span
        className="rounded px-1 py-0.5"
        style={{ background: bg }}
      >
        {p == null ? '—' : `${p}%`}
      </span>
      {delta != null && delta !== 0 && (
        <span
          className="ml-0.5 text-[9px] font-semibold leading-none"
          style={{ color: delta > 0 ? '#266B53' : '#A8442B' }}
        >
          {delta > 0 ? '+' : ''}
          {delta}
        </span>
      )}
    </button>
  )
}

/** Header cells for a subset of the summary columns (予定計/実績計/差/進捗/予実差).
 *  Each is sortable via a sort-only menu (要望: 設定外の集計列も並べ替え可能に). */
function SummaryHeads({
  cols,
  dirFor,
  onSort,
}: {
  cols: ReadonlyArray<SummaryDescriptor>
  dirFor: (key: SortKey) => SortDir | null
  onSort: (key: SortKey, dir: SortDir | null) => void
}) {
  return (
    <>
      {cols.map((col) => (
        <SummaryHead
          key={col.key}
          col={col}
          sortDir={dirFor(col.key)}
          onSort={(dir) => onSort(col.key, dir)}
        />
      ))}
    </>
  )
}

/** One summary-column header — sort-only menu (no filter; the values are derived). */
function SummaryHead({
  col,
  sortDir,
  onSort,
}: {
  col: SummaryDescriptor
  sortDir: SortDir | null
  onSort: (dir: SortDir | null) => void
}) {
  return (
    <div className="relative flex-shrink-0" style={{ width: col.w }}>
      <HeadCell
        style={{ width: col.w }}
        className="justify-end text-right"
        sortDir={sortDir}
        onClick={() => onSort(cycleDir(sortDir))}
      >
        {col.label}
      </HeadCell>
    </div>
  )
}

/** Small week-over-week delta chip (前週差分) for the 予定計/実績計 totals.
 *  Hidden when the delta is zero or unknown. */
function SummaryDelta({ delta }: { delta: number | null }) {
  if (delta == null || delta === 0) return null
  return (
    <span
      className="text-[9px] font-semibold leading-none"
      style={{ color: delta > 0 ? '#266B53' : '#A8442B' }}
    >
      {delta > 0 ? '+' : ''}
      {delta}
    </span>
  )
}

/** Per-row summary cells for a subset of the summary columns. */
function RowSummaryCells({
  cols,
  model,
  editable,
  onEditProgress,
}: {
  cols: ReadonlyArray<SummaryDescriptor>
  model: ScheduleRowModel
  editable: boolean
  onEditProgress: (row: Row, value: number | null) => void
}) {
  return (
    <>
      {cols.map((col) => {
        if (col.key === 'plan') {
          const delta =
            model.plannedPrev != null
              ? Math.round(model.gantt.plannedSum - model.plannedPrev)
              : null
          return (
            <div
              key="plan"
              className="flex items-center justify-end gap-0.5 px-2.5 text-right text-[12.5px] font-medium text-[var(--ink2)]"
              style={{ width: col.w }}
              title={
                `予定計 ${round1(model.gantt.plannedSum)}h` +
                (model.plannedPrev != null ? `（前週 ${round1(model.plannedPrev)}h）` : '')
              }
            >
              {fmtHours(model.gantt.plannedSum)}h
              <SummaryDelta delta={delta} />
            </div>
          )
        }
        if (col.key === 'actual') {
          const delta =
            model.actualPrev != null
              ? Math.round(model.gantt.actualSum - model.actualPrev)
              : null
          return (
            <div
              key="actual"
              className="flex items-center justify-end gap-0.5 px-2.5 text-right text-[12.5px] font-medium text-[var(--ink2)]"
              style={{ width: col.w }}
              title={
                `実績計 ${round1(model.gantt.actualSum)}h` +
                (model.actualPrev != null ? `（前週 ${round1(model.actualPrev)}h）` : '')
              }
            >
              {fmtHours(model.gantt.actualSum)}h
              <SummaryDelta delta={delta} />
            </div>
          )
        }
        if (col.key === 'diff') {
          const exact = round1(model.gantt.plannedSum - model.gantt.actualSum)
          const diff = Math.round(model.gantt.plannedSum - model.gantt.actualSum)
          return (
            <div
              key="diff"
              className="px-2.5 text-right text-[12.5px] font-medium"
              style={{ width: col.w, color: diff < 0 ? '#A8442B' : 'var(--ink3)' }}
              title={`予定計 − 実績計 ＝ ${exact}h（マイナス＝予定超過）`}
            >
              {diff > 0 ? '+' : ''}
              {diff}h
            </div>
          )
        }
        if (col.key === 'prog')
          return (
            <ProgressCell
              key="prog"
              model={model}
              editable={editable}
              onEdit={(v) => onEditProgress(model.row, v)}
            />
          )
        // 予実差: 進捗 − 予定上の想定（pt）。プラス=前倒し / マイナス=遅延。
        const hasPlan = model.gantt.plannedSum > 0
        const pace =
          model.progress != null && hasPlan
            ? Math.round(model.progress - model.expectedPct * 100)
            : null
        return (
          <div
            key="pace"
            className="px-2.5 text-right text-[12px] font-semibold"
            style={{
              width: col.w,
              color: pace == null ? 'var(--ink3)' : pace < 0 ? '#A8442B' : '#266B53',
            }}
            title={
              pace == null
                ? '進捗 − 予定上の想定（進捗・予定がないため算出不可）'
                : `進捗 ${model.progress}% − 予定上の想定 ${Math.round(
                    model.expectedPct * 100,
                  )}% ＝ ${pace > 0 ? `${pace}pt 前倒し` : pace < 0 ? `${-pace}pt 遅延` : '予定どおり'}`
            }
          >
            {pace == null ? '—' : `${pace > 0 ? '+' : ''}${pace}%`}
          </div>
        )
      })}
    </>
  )
}

/** Footer cells for a subset of the summary columns (進捗 left blank). */
function FooterSummaryCells({
  cols,
  footTotals,
}: {
  cols: ReadonlyArray<SummaryDescriptor>
  footTotals: { plannedSum: number; actualSum: number }
}) {
  return (
    <>
      {cols.map((col) => {
        if (col.key === 'plan')
          return (
            <div
              key="plan"
              className="px-2.5 text-right text-[12px] font-semibold text-[var(--ink)]"
              style={{ width: col.w }}
            >
              {Math.round(footTotals.plannedSum)}h
            </div>
          )
        if (col.key === 'actual')
          return (
            <div
              key="actual"
              className="px-2.5 text-right text-[12px] font-semibold text-[var(--ink)]"
              style={{ width: col.w }}
            >
              {Math.round(footTotals.actualSum)}h
            </div>
          )
        if (col.key === 'diff') {
          const diff = Math.round(footTotals.plannedSum - footTotals.actualSum)
          return (
            <div
              key="diff"
              className="px-2.5 text-right text-[12px] font-semibold"
              style={{ width: col.w, color: diff < 0 ? '#A8442B' : 'var(--ink3)' }}
            >
              {diff > 0 ? '+' : ''}
              {diff}h
            </div>
          )
        }
        // 進捗 / 予実差 have no meaningful column total.
        return <div key={col.key} style={{ width: col.w }} />
      })}
    </>
  )
}
