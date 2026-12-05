// Editable table for non-grid sheets: attribute columns × rows, no weekly grid.
// Each cell is editable per column type via InlineCell (text/number/date inputs,
// dropdown/member selects, lookup read-only, status badge computed). Add row.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import * as api from '@/api/client'
import { useMembers } from '@/hooks/useSheets'
import { useComputedValues } from '@/hooks/useComputedValues'
import { PageHeader } from '@/components/PageHeader'
import { Card } from '@/components/ui/Card'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { TableSkeleton } from '@/components/ui/Skeleton'
import { InlineCell } from '@/components/schedule/InlineCell'
import { AutoStatusCell, IdCell, RecordModal } from '@/components/RecordModal'
import { DefaultViewButton, SearchBox } from '@/components/ViewControls'
import { statusFromPhases } from '@/lib/status'
import { ColumnHeaderMenu } from '@/components/schedule/ColumnHeaderMenu'
import { buildColFilterOptions, filterKindOf, matchColFilter } from '@/lib/colFilter'
import type { ColFilter, ColFilterOptions } from '@/lib/colFilter'
import { isComputed } from '@/lib/computed'
import { cn, normalizeDateForSort } from '@/lib/format'
import { ID_COL_KEY, OPEN_COL_KEY, defaultColWidth, fitWidth, useColumnWidths } from '@/lib/colWidth'
import { usePersistentState } from '@/hooks/usePersistentState'
import { toast } from '@/lib/toast'
import { ExpandIcon, FilterIcon, PlusIcon, TrashIcon } from '@/components/ui/icons'
import { ContextMenu } from '@/components/ui/ContextMenu'
import { ColumnSettingsModal } from '@/components/settings/ColumnSettingsModal'
import type { MenuAnchor, MenuItem } from '@/components/ui/ContextMenu'
import { NoteEditor, NoteMark, noteHoverProps, noteTip, useSheetNotes } from '@/components/CellNotes'
import { TrashDialog, restoreTrashEntry } from '@/components/TrashDialog'
import { TrashButton, UndoRedoButtons } from '@/components/UndoRedoButtons'
import { useCellRange, selectionStyle } from '@/hooks/useCellRange'
import { FillHandle } from '@/components/FillHandle'
import type { CellEdit } from '@/hooks/useCellRange'
import { useApplyCellEdits } from '@/hooks/useCellEdits'
import { useUndo, useUndoHotkeys } from '@/hooks/useUndo'
import type { UndoDirection } from '@/hooks/useUndo'
import { ID_CELL, parseCellText } from '@/lib/cellRange'
import type { CellNote, CellValue, Column, Member, Milestone, Row } from '@/types/api'

/** 取り消しの1件（テーブル）。行オブジェクトではなくデータだけを持つ。 */
type TableUndoEntry =
  | { label: string; kind: 'cells'; edits: CellEdit[] }
  | { label: string; kind: 'delete'; trashId: number; rowIds: string[] }

interface Props {
  sheetId: string
  sheetName: string
}

// Frozen (sticky) cells. Rules are inset shadows, not borders: with
// border-collapse a border on a stuck cell is painted by the table grid and
// scrolls away with it.
const SH_BOTTOM = 'shadow-[inset_0_-1px_0_var(--line)]'
const SH_RIGHT = 'shadow-[inset_-1px_0_0_var(--line)]'
const SH_BOTH = 'shadow-[inset_0_-1px_0_var(--line),inset_-1px_0_0_var(--line)]'
/** Width of the fixed leading columns (選択 + 開く / ID), matching <colgroup>. */
const OPEN_W = 78
/** この列は、チェックと「開く」ボタンの片方が入る幅より狭くしない／広げすぎない。 */
const OPEN_W_MIN = 40
const OPEN_W_MAX = 160
// Default only — the ID header has a drag handle like every other column, with
// the override kept in the shared width map under ID_COL_KEY.
const ID_W_DEFAULT = 120
/** Row height, fixed so the virtualizer's arithmetic is exact (no measuring pass
 *  and no jitter). Every cell is single-line (whitespace-nowrap + overflow-hidden),
 *  so rows are uniform anyway. */
const ROW_H = 35

/** Header cell: pinned to the top of the scrolling card so 見出し stays visible
 *  while scrolling down (要望: スケジュールのように見出しは常に表示). Needs its own
 *  opaque background — rows scroll underneath it. */
const TH = `sticky top-0 z-20 bg-[var(--surface)] py-2.5 ${SH_BOTTOM}`
/** Header cell that is ALSO frozen to the left (行の識別＋固定列). */
const TH_PIN = 'sticky top-0 z-30 bg-[var(--surface)] py-2.5'
/** Body cell frozen to the left; keeps the row-hover tint. */
const TD_PIN = 'sticky z-10 bg-[var(--surface)] group-hover/row:bg-[#FCFBF7]'

// ---- Client-side sorting (Feature 1) ----------------------------------------
type SortDir = 'asc' | 'desc'
const SORT_ID = '__id__'
interface SortState {
  key: string
  dir: SortDir
}

/** What 既定の表示 remembers for a table sheet. */
interface TableView {
  search: string
  colFilters: Record<string, ColFilter>
  sort: SortState | null
}
const EMPTY_TABLE_VIEW: TableView = { search: '', colFilters: {}, sort: null }

function cycleSort(prev: SortState | null, key: string): SortState | null {
  if (!prev || prev.key !== key) return { key, dir: 'asc' }
  if (prev.dir === 'asc') return { key, dir: 'desc' }
  return null
}

function SortArrow({ dir }: { dir: SortDir | null }) {
  if (!dir) return null
  return <span className="ml-0.5 text-[9px]">{dir === 'asc' ? '▲' : '▼'}</span>
}

/** Display string for a cell — only used to measure the content-fit width. */
function measureValue(
  c: Column,
  row: Row,
  members: Member[],
  computedValue: (column: Column, row: Row) => string | null,
): string {
  if (c.type === 'member') {
    const id = row.data[c.id]
    return members.find((m) => String(m.id) === String(id ?? ''))?.name ?? ''
  }
  if (isComputed(c)) return computedValue(c, row) ?? ''
  const v = row.data[c.id]
  // Multi-line text only ever shows its first line in the table.
  return v == null ? '' : String(v).split('\n')[0]
}

/** コピーするときの文字（画面に見えているとおり。複数行の文字は全文）。 */
function copyText(
  c: Column,
  row: Row,
  members: Member[],
  computedValue: (column: Column, row: Row) => string | null,
): string {
  if (c.type === 'member') {
    const id = row.data[c.id]
    return members.find((m) => String(m.id) === String(id ?? ''))?.name ?? ''
  }
  if (isComputed(c)) return computedValue(c, row) ?? ''
  const v = row.data[c.id]
  return v == null ? '' : String(v)
}

export function TableSheetView({ sheetId, sheetName }: Props) {
  const qc = useQueryClient()
  const membersQ = useMembers()
  const members = useMemo(() => membersQ.data ?? [], [membersQ.data])

  const detailQ = useQuery({
    queryKey: ['sheet', sheetId],
    queryFn: () => api.getSheet(sheetId),
  })

  const columns: Column[] = useMemo(
    () => [...(detailQ.data?.columns ?? [])].sort((a, b) => a.order - b.order),
    [detailQ.data],
  )
  const rows: Row[] = useMemo(() => detailQ.data?.rows ?? [], [detailQ.data])
  const { computedValue } = useComputedValues(columns, members)

  // Feature 6: when a status column auto-derives from milestones, fetch each
  // row's milestones (batched) and compute a read-only badge per row.
  const autoStatusColId = useMemo(
    () =>
      columns.find((c) => c.type === 'status' && c.config?.auto_from_milestones)
        ?.id ?? null,
    [columns],
  )
  const milestonesQ = useQuery({
    queryKey: ['sheet-milestones', sheetId],
    queryFn: () => api.getSheetMilestones(sheetId),
    enabled: !!autoStatusColId,
  })
  const autoStatusByRow = useMemo(() => {
    const map = new Map<string, ReturnType<typeof statusFromPhases>>()
    if (!autoStatusColId) return map
    const byRow = new Map<string, Milestone[]>()
    for (const ms of milestonesQ.data ?? []) {
      const arr = byRow.get(String(ms.row_id))
      if (arr) arr.push(ms)
      else byRow.set(String(ms.row_id), [ms])
    }
    rows.forEach((r) => {
      // No effort data in the table view → don't force 未着手 by effort; show the
      // current phase (or 完了 when the final milestone is achieved).
      map.set(
        r.id,
        statusFromPhases(byRow.get(String(r.id)) ?? [], {
          actualSum: Number.POSITIVE_INFINITY,
        }),
      )
    })
    return map
  }, [rows, autoStatusColId, milestonesQ.data])

  // Per-record modal (詳細・編集): track the open row by id so it stays fresh
  // across refetches.
  const [modalRowId, setModalRowId] = useState<string | null>(null)
  const modalRow = rows.find((r) => r.id === modalRowId) ?? null

  // Client-side sort on the displayed rows (Feature 1). Persisted per sheet so the
  // last sort resumes on reload (要望: 前回の表示から開始).
  const [sort, setSort] = usePersistentState<SortState | null>(
    `view:table:${sheetId}:sort`,
    null,
  )
  function sortValueFor(row: Row, key: string): string | number {
    if (key === SORT_ID) return row.key_value ?? ''
    const c = columns.find((x) => x.id === key)
    if (!c) return ''
    if (c.type === 'status' && c.id === autoStatusColId) {
      return autoStatusByRow.get(row.id)?.label ?? ''
    }
    if (c.type === 'member') {
      const id = row.data[c.id]
      const m = members.find((x) => String(x.id) === String(id ?? ''))
      return m?.name ?? ''
    }
    if (isComputed(c)) return computedValue(c, row) ?? ''
    const v = row.data[c.id]
    if (v == null || v === '') return ''
    if (c.type === 'number') {
      const n = Number(v)
      return Number.isFinite(n) ? n : 0
    }
    // Date columns: literal placeholder dash 「-」 sorts as empty (always last).
    if (c.type === 'date') return normalizeDateForSort(v)
    return String(v)
  }
  // ---- Per-column filters (要望: テーブルもスケジュールと同じように絞り込み) ------
  // Same model as the schedule: options are built from the UNFILTERED rows so a
  // menu always lists every choice, and a surviving key means real narrowing.
  const [colFilters, setColFilters] = usePersistentState<Record<string, ColFilter>>(
    `view:table:${sheetId}:colFilters`,
    {},
  )
  const resolveColValue = useCallback(
    (r: Row, col: Column): string =>
      // An auto status shows a computed badge, not row.data — filter on what the
      // user actually sees.
      col.id === autoStatusColId
        ? (autoStatusByRow.get(r.id)?.label ?? '')
        : measureValue(col, r, members, computedValue),
    [members, computedValue, autoStatusColId, autoStatusByRow],
  )
  const filterOptions = useMemo(
    () => buildColFilterOptions(columns, rows, resolveColValue),
    [columns, rows, resolveColValue],
  )
  const [search, setSearch] = usePersistentState(`view:table:${sheetId}:search`, '')

  // 既定の表示: the saved 検索/絞り込み/並べ替え for this sheet, same model as the
  // schedule so both screens behave identically.
  const [defaultView, setDefaultView] = usePersistentState<TableView | null>(
    `view:table:${sheetId}:defaultView`,
    null,
  )
  function applyView(v: TableView) {
    setSearch(v.search ?? '')
    setColFilters(v.colFilters ?? {})
    setSort(v.sort ?? null)
  }
  function resetView() {
    applyView(defaultView ?? EMPTY_TABLE_VIEW)
    toast.show(
      defaultView ? '既定の表示に戻しました' : '検索・絞り込み・並べ替えを解除しました',
      'success',
      2000,
    )
  }

  const anyColFilter = Object.keys(colFilters).length > 0
  const q = search.trim().toLowerCase()
  // 追加・挿入したばかりの行は空なので、絞り込み中だと作った瞬間に消えてしまう。
  // このセッションで作った行だけは絞り込みに関係なく出す（スケジュールと同じ）。
  const [newRowIds, setNewRowIds] = useState<string[]>([])
  const keptNew = useMemo(() => new Set(newRowIds), [newRowIds])
  const filteredRows = useMemo(() => {
    if (!anyColFilter && !q) return rows
    const colById = new Map(columns.map((c) => [String(c.id), c]))
    const entries = Object.entries(colFilters)
    return rows.filter((r) => {
      if (keptNew.has(String(r.id))) return true
      for (const [colId, f] of entries) {
        const col = colById.get(String(colId))
        if (col && !matchColFilter(f, resolveColValue(r, col))) return false
      }
      if (q) {
        // ID + every column's DISPLAYED value, so what you search is what you see.
        const parts = [r.key_value ?? '']
        for (const c of columns) parts.push(resolveColValue(r, c))
        if (!parts.join(' ').toLowerCase().includes(q)) return false
      }
      return true
    })
  }, [rows, columns, colFilters, anyColFilter, q, resolveColValue, keptNew])

  const sortedRows = useMemo(() => {
    if (!sort) return filteredRows
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...filteredRows].sort((a, b) => {
      const av = sortValueFor(a, sort.key)
      const bv = sortValueFor(b, sort.key)
      const aEmpty = av === '' || av == null
      const bEmpty = bv === '' || bv == null
      if (aEmpty && bEmpty) return 0
      if (aEmpty) return 1
      if (bEmpty) return -1
      const cmp =
        typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : String(av).localeCompare(String(bv), 'ja')
      return cmp * dir
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredRows, sort, columns, members, autoStatusByRow])
  // 範囲選択は「いま画面に並んでいる順」で解釈する。並べ替え・絞り込みが変わっても
  // 選択のロジックを作り直さずに済むよう、コールバックからは ref 経由で読む。
  const sortedRowsRef = useRef(sortedRows)
  sortedRowsRef.current = sortedRows

  const dirFor = (key: string): SortDir | null =>
    sort?.key === key ? sort.dir : null

  // Column widths: fit each column to its widest value instead of a flat 200px
  // (要望: リスト作成時 幅広すぎ)、and let the header edge be dragged to a fixed
  // width that sticks (shared with the schedule grid, keyed by column id).
  const fitWidths = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of columns)
      m.set(
        c.id,
        fitWidth(
          c,
          rows.map((r) => measureValue(c, r, members, computedValue)),
        ),
      )
    return m
  }, [columns, rows, members, computedValue])
  const { colW, startResize, resetWidth } = useColumnWidths()
  const cw = (c: Column) => colW[c.id] ?? fitWidths.get(c.id) ?? defaultColWidth(c)
  const idW = colW[ID_COL_KEY] ?? ID_W_DEFAULT
  const openW = Math.max(OPEN_W_MIN, Math.min(OPEN_W_MAX, colW[OPEN_COL_KEY] ?? OPEN_W))
  /** Total table width: 開く + ID + every attribute column + the trailing 削除
   *  column. Handed to the <table> so `table-fixed` treats the <colgroup> as
   *  authoritative (see the note at the table). */
  const tableW = openW + idW + columns.reduce((s, c) => s + cw(c), 0) + 48

  // Frozen columns (表示固定), same model as the schedule: 開く＋ID are always
  // frozen, then the sheet's 「左端に固定する列」 count, with a 通常／最小 toggle.
  const settings = detailQ.data?.sheet.settings
  const [pinsCollapsed, setPinsCollapsed] = usePersistentState(
    `view:table:${sheetId}:pinsCollapsed`,
    false,
  )
  const pinnedFull = Math.min(settings?.pinned_columns ?? 0, columns.length)
  const pinnedMin = Math.min(settings?.pinned_columns_narrow ?? 0, pinnedFull)
  const pinnedCount = Math.max(0, pinsCollapsed ? pinnedMin : pinnedFull)
  /** Left offset (px) of each frozen attribute column. */
  const pinLefts = useMemo(() => {
    const out: number[] = []
    let x = openW + idW
    for (let i = 0; i < pinnedCount; i++) {
      out.push(x)
      x += cw(columns[i])
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns, pinnedCount, colW, fitWidths, idW, openW])
  /** Frozen columns are the ID pair plus `pinnedCount` attributes; the last one
   *  carries the separating edge. */
  const isPinned = (i: number) => i < pinnedCount
  const lastPinnedAttr = pinnedCount - 1

  /** 追加した行までスクロールする指示（sortedRows に現れたら1回だけ動く）。 */
  const [revealId, setRevealId] = useState<string | null>(null)

  /** 行を追加する。anchor を渡すと、その行の上／下に挿入する（要望: 行の挿入）。
   *  末尾への追加（新規行ボタン）では、そこまでスクロールして、レコード詳細を開く
   *  （要望: 新規行のときは詳細画面で、ID・件名などをまとめて入れたい）。 */
  const addRow = useCallback(
    (at?: { rowId: string; where: 'above' | 'below' }, quick = false) => {
      api
        .createRow(sheetId, {
          data: {},
          ...(at?.where === 'above' ? { insert_before_id: at.rowId } : {}),
          ...(at?.where === 'below' ? { insert_after_id: at.rowId } : {}),
        })
        .then(async (r) => {
          setNewRowIds((prev) => [...prev, String(r.id)])
          await qc.invalidateQueries({ queryKey: ['sheet', sheetId] })
          if (!at) {
            setRevealId(String(r.id))
            // 末尾の「新規行を追加」は続けて足す用なので、詳細は開かない。
            if (!quick) setModalRowId(String(r.id))
          }
        })
        .catch((e) =>
          toast.show(`行を追加できませんでした：${e instanceof Error ? e.message : ''}`, 'error'),
        )
    },
    [qc, sheetId],
  )

  // ---- 書き込み（取り消しつき） ------------------------------------------------
  const applyEdits = useApplyCellEdits(sheetId)
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  const deleteRowsNow = useCallback(
    async (ids: string[]): Promise<number | null> => {
      try {
        const res = await api.bulkDeleteRows(ids)
        await qc.invalidateQueries({ queryKey: ['sheet', sheetId] })
        void qc.invalidateQueries({ queryKey: ['trash', sheetId] })
        return res.trash_id
      } catch {
        toast.show('削除できませんでした', 'error')
        return null
      }
    },
    [qc, sheetId],
  )

  const applyUndoEntry = useCallback(
    (entry: TableUndoEntry, dir: UndoDirection) => {
      if (entry.kind === 'cells') {
        void applyEdits(entry.edits, dir === 'undo' ? 'before' : 'after')
        return
      }
      if (dir === 'undo') {
        void restoreTrashEntry(qc, sheetId, entry.trashId)
      } else {
        // やり直し = もう一度消す。新しいゴミ箱の番号を覚え直す（次の取り消し用）。
        void deleteRowsNow(entry.rowIds).then((tid) => {
          if (tid != null) entry.trashId = tid
        })
      }
    },
    [applyEdits, qc, sheetId, deleteRowsNow],
  )
  const undo = useUndo<TableUndoEntry>(applyUndoEntry, sheetId)
  const doUndo = useCallback(() => {
    const e = undo.undo()
    toast.show(e ? `「${e.label}」を元に戻しました` : '元に戻せる操作はありません', e ? 'success' : 'info', 2500)
  }, [undo])
  const doRedo = useCallback(() => {
    const e = undo.redo()
    toast.show(e ? `「${e.label}」をやり直しました` : 'やり直せる操作はありません', e ? 'success' : 'info', 2500)
  }, [undo])
  useUndoHotkeys(doUndo, doRedo)
  const undoRef = useRef(undo)
  undoRef.current = undo

  /** 範囲の書き込み（貼り付け・消去・フィル）と1セルの編集の共通の入口。 */
  const writeEdits = useCallback(
    (edits: CellEdit[], label: string) => {
      if (edits.length === 0) return
      undoRef.current.push({ kind: 'cells', label, edits })
      void applyEdits(edits, 'after')
    },
    [applyEdits],
  )

  const saveCell = useCallback(
    (row: Row, colId: string, value: CellValue) => {
      const before = row.data[colId] ?? null
      if (before === value) return
      const col = columns.find((c) => String(c.id) === String(colId))
      writeEdits([{ rowId: String(row.id), colKey: String(colId), before, after: value }], col?.name ?? '項目の変更')
    },
    [columns, writeEdits],
  )

  const saveKey = useCallback(
    (row: Row, key: string) => {
      if (key === row.key_value) return
      writeEdits([{ rowId: String(row.id), colKey: ID_CELL, before: row.key_value, after: key }], 'IDの変更')
    },
    [writeEdits],
  )

  /** 行を消す。ゴミ箱に入るので、トーストの「元に戻す」か Ctrl+Z で戻せる。 */
  const removeRows = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return
      const keys = ids
        .map((id) => rowsRef.current.find((r) => String(r.id) === id)?.key_value)
        .filter(Boolean)
      // 確認は大量のときだけ（戻せるので、1行ずつ確認させない — Excel も確認しない）。
      if (ids.length >= 10 && !confirm(`選択した ${ids.length} 行を削除しますか？（「削除した行」から元に戻せます）`))
        return
      const tid = await deleteRowsNow(ids)
      if (tid == null) return
      setSelected(new Set())
      const label = ids.length === 1 ? `行「${keys[0] ?? ''}」の削除` : `${ids.length} 行の削除`
      undoRef.current.push({ kind: 'delete', label, trashId: tid, rowIds: ids })
      toast.show(
        ids.length === 1 ? `行「${keys[0] ?? ''}」を削除しました` : `${ids.length} 行を削除しました`,
        'success',
        8000,
        { label: '元に戻す', onClick: () => doUndo() },
      )
    },
    [deleteRowsNow, doUndo],
  )

  const deleteRow = useCallback((row: Row) => void removeRows([String(row.id)]), [removeRows])

  // ---- Selection + right-click (要望: まとめて選択して削除 / 右クリックで行削除) ----
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Shift+クリックで「前に押した行から今の行まで」を選ぶための起点。
  const lastClickedRef = useRef<string | null>(null)
  const [menu, setMenu] = useState<{ at: MenuAnchor; rowId: string; colKey: string | null } | null>(
    null,
  )
  // 見出しの ⋮ から開く「列の設定」（要望: 設定と一覧を往復したくない）。
  const [settingsColId, setSettingsColId] = useState<string | null>(null)

  const clearSelection = useCallback(() => setSelected(new Set()), [])

  const toggleRow = useCallback(
    (rowId: string, opts: { range?: boolean } = {}) => {
      setSelected((prev) => {
        const next = new Set(prev)
        const anchor = lastClickedRef.current
        if (opts.range && anchor && anchor !== rowId) {
          const order = sortedRowsRef.current.map((r) => r.id)
          const a = order.indexOf(anchor)
          const b = order.indexOf(rowId)
          if (a >= 0 && b >= 0) {
            for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(order[i])
            return next
          }
        }
        if (next.has(rowId)) next.delete(rowId)
        else next.add(rowId)
        return next
      })
      lastClickedRef.current = rowId
    },
    [],
  )

  const deleteSelected = useCallback(() => {
    void removeRows([...selected])
  }, [selected, removeRows])

  /** 行を複製する（Excel のコピー→挿入にあたる、一番よく使う「増やし方」）。 */
  const duplicateRow = useCallback(
    (row: Row) => {
      api
        .createRow(sheetId, { data: { ...row.data }, insert_after_id: String(row.id) })
        .then((r) => {
          setNewRowIds((prev) => [...prev, String(r.id)])
          return qc.invalidateQueries({ queryKey: ['sheet', sheetId] })
        })
        .then(() => toast.show('行を複製しました（すぐ下に入れました）', 'success', 2000))
        .catch(() => toast.show('複製できませんでした', 'error'))
    },
    [qc, sheetId],
  )

  // ---- Row virtualization ---------------------------------------------------
  // The card is the scroll container. Without this every row was in the DOM at
  // once — 323 rows × 32 columns ≈ 33k nodes, and ~600ms of layout on EVERY
  // re-render (typing in the search box, sorting, saving a cell). Rendering only
  // the visible window makes those constant-time.
  // The scroll container is held in STATE, not a ref: it mounts on a later render
  // than the virtualizer (the card only exists once the rows have loaded), and a
  // ref assignment does not re-render — so the virtualizer would keep its
  // zero-height first measurement and render a handful of rows into a full-height
  // viewport. A state setter as the ref callback re-runs the measurement.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const rowVirt = useVirtualizer({
    count: sortedRows.length,
    getScrollElement: () => scrollEl,
    estimateSize: () => ROW_H,
    overscan: 8,
  })
  const virtualRows = rowVirt.getVirtualItems()
  // 新規行の追加直後: その行までスクロールする（行は末尾に入るので画面の外になりがち）。
  useEffect(() => {
    if (!revealId) return
    const idx = sortedRows.findIndex((r) => String(r.id) === revealId)
    if (idx < 0) return
    rowVirt.scrollToIndex(idx, { align: 'center' })
    setRevealId(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealId, sortedRows])
  // ヘッダのチェック状態（表示中の行に対して）。
  const someVisibleSelected = sortedRows.some((r) => selected.has(r.id))
  const allVisibleSelected =
    sortedRows.length > 0 && sortedRows.every((r) => selected.has(r.id))
  // Spacer rows above/below keep the scrollbar honest inside a <table>, which
  // cannot host absolutely-positioned children the way a <div> list can.
  const padTop = virtualRows.length > 0 ? virtualRows[0].start : 0
  const padBottom =
    virtualRows.length > 0
      ? rowVirt.getTotalSize() - virtualRows[virtualRows.length - 1].end
      : 0

  // ---- 範囲選択（要望: Excel のようにコピペ・Delete・フィル） ------------------
  const colKeys = useMemo(() => [ID_CELL, ...columns.map((c) => String(c.id))], [columns])
  const rowIds = useMemo(() => sortedRows.map((r) => String(r.id)), [sortedRows])
  const rowById = useMemo(() => new Map(rows.map((r) => [String(r.id), r])), [rows])
  const colByKey = useMemo(() => new Map(columns.map((c) => [String(c.id), c])), [columns])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  scrollRef.current = scrollEl
  const range = useCellRange({
    rowIds,
    colKeys,
    containerRef: scrollRef,
    enabled: true,
    getText: (rowId, colKey) => {
      const row = rowById.get(rowId)
      if (!row) return ''
      if (colKey === ID_CELL) return row.key_value ?? ''
      const c = colByKey.get(colKey)
      if (!c) return ''
      if (c.id === autoStatusColId) return autoStatusByRow.get(row.id)?.label ?? ''
      return copyText(c, row, members, computedValue)
    },
    getValue: (rowId, colKey) => {
      const row = rowById.get(rowId)
      if (!row) return null
      if (colKey === ID_CELL) return row.key_value ?? null
      return row.data[colKey] ?? null
    },
    readonlyReason: (colKey) => {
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
    apply: writeEdits,
    scrollToRow: (i) => rowVirt.scrollToIndex(i),
  })

  // ---- メモ ----
  const notes = useSheetNotes(sheetId)
  /** 行ごとの「列キー → メモ」。行のコンポーネントに同じ参照を渡し続ける（memo のため）。 */
  const notesByRow = useMemo(() => {
    const m = new Map<string, Map<string, CellNote>>()
    for (const n of notes.byCell.values()) {
      const k = String(n.row_id)
      const inner = m.get(k) ?? new Map<string, CellNote>()
      inner.set(n.cell_key, n)
      m.set(k, inner)
    }
    return m
  }, [notes.byCell])
  const [noteCell, setNoteCell] = useState<{ rowId: string; colKey: string } | null>(null)
  const cellLabel = (rowId: string, colKey: string) => {
    const row = rowById.get(rowId)
    const colName = colKey === ID_CELL ? 'ID' : (colByKey.get(colKey)?.name ?? '')
    return `${row?.key_value ?? ''} ・ ${colName}`
  }
  const [trashOpen, setTrashOpen] = useState(false)

  /** 右クリックしたときのメニュー。選択が複数あるときは「選択した N 行」を主役にする。 */
  function rowMenuItems(rowId: string, colKey: string | null): MenuItem[] {
    const row = rows.find((r) => r.id === rowId)
    if (!row) return []
    const inSelection = selected.has(rowId)
    const many = inSelection && selected.size > 1
    const note = colKey ? notes.byCell.get(`${rowId}|${colKey}`) : undefined
    // 並べ替え中は、挿入した行が「上／下」に見えない（並べ替えの位置に出る）。
    const insertHint = sort ? '並べ替え中は使えません' : undefined
    return [
      { key: 'open', label: '開く（詳細・編集）', onClick: () => setModalRowId(rowId) },
      ...(colKey
        ? [
            {
              key: 'note',
              label: note ? 'メモを編集…' : 'メモを追加…',
              onClick: () => setNoteCell({ rowId, colKey }),
            },
            ...(note
              ? [
                  {
                    key: 'note-del',
                    label: 'メモを削除',
                    onClick: () => notes.save.mutate({ rowId, cellKey: colKey, text: '' }),
                  },
                ]
              : []),
          ]
        : []),
      {
        key: 'above',
        label: '上に行を挿入',
        separatorBefore: true,
        disabled: !!sort,
        hint: insertHint,
        onClick: () => addRow({ rowId, where: 'above' }),
      },
      {
        key: 'below',
        label: '下に行を挿入',
        disabled: !!sort,
        hint: insertHint,
        onClick: () => addRow({ rowId, where: 'below' }),
      },
      {
        key: 'select',
        label: inSelection ? 'この行の選択を外す' : 'この行を選択',
        separatorBefore: true,
        onClick: () => toggleRow(rowId, {}),
      },
      {
        key: 'duplicate',
        label: '複製（すぐ下に）',
        onClick: () => duplicateRow(row),
      },
      {
        key: 'delete',
        label: many ? `選択した ${selected.size} 行を削除` : '削除',
        danger: true,
        separatorBefore: true,
        onClick: () => (many ? deleteSelected() : deleteRow(row)),
      },
    ]
  }

  return (
    <>
      <PageHeader
        title={sheetName}
        subtitle="テーブル（集計・参照）"
        actions={
          <div className="flex items-center gap-2">
            <UndoRedoButtons
              canUndo={undo.canUndo}
              canRedo={undo.canRedo}
              onUndo={doUndo}
              onRedo={doRedo}
            />
            <TrashButton onClick={() => setTrashOpen(true)} />
            <SearchBox value={search} onChange={setSearch} />

            {/* Active-filter indicator + clear-all, same as the schedule. */}
            {(anyColFilter || !!q) && (
              <button
                onClick={() => {
                  setColFilters({})
                  setSearch('')
                }}
                title="検索と、すべての列の絞り込みを解除"
                className="rounded-[9px] border border-[var(--green)] bg-[var(--green-l)]/15 px-2.5 py-1.5 text-[12px] text-[var(--green-d)] hover:bg-[var(--green-l)]/30"
              >
                絞り込み {filteredRows.length}/{rows.length} ×
              </button>
            )}
            <DefaultViewButton
              hasDefault={defaultView != null}
              onReset={resetView}
              onSave={() => {
                setDefaultView({ search, colFilters, sort })
                toast.show('今の検索・絞り込み・並べ替えを既定にしました', 'success', 2500)
              }}
              onClear={() => {
                setDefaultView(null)
                toast.show('既定の表示を削除しました', 'info', 2000)
              }}
            />

            {pinnedFull > 0 && (
              /* frozen columns 通常/最小 toggle (列数はシート設定) */
              <button
                onClick={() => setPinsCollapsed((c) => !c)}
                title="固定列を通常／最小に切替（固定する列数はシート設定で指定）"
                className={cn(
                  'rounded-[9px] border px-3 py-1.5 text-[12px]',
                  pinsCollapsed
                    ? 'border-[var(--green)] bg-[var(--green)] text-white'
                    : 'border-[var(--line)] bg-[var(--surface)] text-[var(--ink2)] hover:bg-[var(--line2)]',
                )}
              >
                固定列: {pinsCollapsed ? '最小' : '通常'}
              </button>
            )}
          </div>
        }
      />

      {/* The CARD is the scroller (not this wrapper) so the header row can stay
          pinned while scrolling — same behaviour as the schedule grid. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-[22px] pb-6">
        {detailQ.isLoading ? (
          <Card>
            <TableSkeleton rows={7} cols={5} />
          </Card>
        ) : rows.length === 0 ? (
          <EmptyState
            title="まだレコードがありません"
            body="「新規行」で1件追加すると、列に沿って値を入れられます。列の追加や変更はシート設定から行えます。"
            actions={
              <Button size="sm" onClick={() => addRow()}>
                <PlusIcon className="h-[15px] w-[15px]" />
                最初のレコードを追加
              </Button>
            }
          />
        ) : filteredRows.length === 0 ? (
          <EmptyState
            title={q ? '検索に一致するレコードがありません' : '絞り込みに一致するレコードがありません'}
            body={`${rows.length} 件のうち、条件に合うものがありませんでした。検索語を変えるか、見出しの漏斗マークから条件を緩めてください。`}
            actions={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setColFilters({})
                  setSearch('')
                }}
              >
                検索・絞り込みを解除
              </Button>
            }
          />
        ) : (
          <Card
            ref={setScrollEl}
            // tabIndex: 矢印キー・Delete・コピー／貼り付けを受け取れるように。
            tabIndex={0}
            onKeyDown={(e) => void range.onKeyDown(e)}
            onCopy={(e) => void range.onCopy(e)}
            onPaste={(e) => void range.onPaste(e)}
            className="min-h-0 flex-1 overflow-auto outline-none"
          >
            {/* An EXPLICIT width (the sum of the columns), not `w-max`.
                `table-fixed` only takes the <colgroup> as authoritative when the
                table has a definite width — with an auto/max-content width the
                browser falls back to sizing from content, which is why some
                columns refused to get narrower than their contents
                (要望: 縮められない列がある). A fixed number also stops the table
                stretching across a wide screen (要望: スカスカ). */}
            <table
              className="table-fixed border-collapse text-[12.5px]"
              style={{ width: tableW }}
            >
              <colgroup>
                <col style={{ width: openW }} />
                <col style={{ width: idW }} />
                {columns.map((c) => (
                  <col key={c.id} style={{ width: cw(c) }} />
                ))}
                <col style={{ width: 48 }} />
              </colgroup>
              {/* Sticky header: each cell carries the background + bottom border,
                  because a <tr>'s own border does not paint while stuck. */}
              <thead>
                <tr className="text-left text-[var(--ink3)]">
                  <th className={cn(TH_PIN, SH_BOTTOM, 'relative px-1.5')} style={{ left: 0 }}>
                    {/* いま見えている（＝絞り込み後の）行だけを全選択する。隠れている
                        行まで巻き込むと、絞り込んで削除したつもりが全消しになる。 */}
                    <input
                      type="checkbox"
                      aria-label="表示中の行をすべて選択"
                      title="表示中の行をすべて選択／解除"
                      checked={allVisibleSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = someVisibleSelected && !allVisibleSelected
                      }}
                      onChange={() =>
                        setSelected(
                          allVisibleSelected
                            ? new Set()
                            : new Set(sortedRows.map((r) => r.id)),
                        )
                      }
                      className="h-3.5 w-3.5 accent-[var(--green)]"
                    />
                    <span
                      onMouseDown={(e) => startResize(e, OPEN_COL_KEY, openW)}
                      onDoubleClick={() => resetWidth(OPEN_COL_KEY)}
                      title="ドラッグで列幅を変更（ダブルクリックで既定に戻す）"
                      className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-[var(--green-l)]/40"
                    />
                  </th>
                  <th
                    className={cn(
                      TH_PIN,
                      pinnedCount === 0 ? SH_BOTH : SH_BOTTOM,
                      'relative px-3 font-medium',
                    )}
                    style={{ left: openW }}
                  >
                    <SortHeader
                      label="ID"
                      dir={dirFor(SORT_ID)}
                      onClick={() => setSort((p) => cycleSort(p, SORT_ID))}
                    />
                    {/* The ID column resizes like any other (要望: 縮められない列がある). */}
                    <span
                      onMouseDown={(e) => startResize(e, ID_COL_KEY, idW)}
                      onDoubleClick={() => resetWidth(ID_COL_KEY)}
                      title="ドラッグで列幅を変更（ダブルクリックで既定に戻す）"
                      className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-[var(--green-l)]/40"
                    />
                  </th>
                  {columns.map((c, i) => (
                    <th
                      key={c.id}
                      className={cn(
                        'relative px-3 font-medium',
                        isPinned(i) ? TH_PIN : TH,
                        isPinned(i) && (i === lastPinnedAttr ? SH_BOTH : SH_BOTTOM),
                      )}
                      style={isPinned(i) ? { left: pinLefts[i] } : undefined}
                    >
                      <AttrHeader
                        col={c}
                        dir={dirFor(c.id)}
                        filter={colFilters[String(c.id)]}
                        options={filterOptions.get(String(c.id))}
                        onOpenSettings={() => setSettingsColId(c.id)}
                        onSort={() => setSort((p) => cycleSort(p, c.id))}
                        onFilter={(next) =>
                          setColFilters((prev) => {
                            const out = { ...prev }
                            if (next) out[String(c.id)] = next
                            else delete out[String(c.id)]
                            return out
                          })
                        }
                      />
                      <span
                        onMouseDown={(e) => startResize(e, c.id, cw(c))}
                        onDoubleClick={() => resetWidth(c.id)}
                        title="ドラッグで列幅を変更（ダブルクリックで自動幅に戻す）"
                        className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-[var(--green-l)]/40"
                      />
                    </th>
                  ))}
                  <th className={`${TH} px-3`} />
                </tr>
              </thead>
              <tbody>
                {padTop > 0 && <tr style={{ height: padTop }} aria-hidden />}
                {virtualRows.map((v) => {
                  const row = sortedRows[v.index]
                  const r = range.rect
                  // 選択（とフィルの伸ばし先）にかかる行にだけ cellState を渡す。
                  // それ以外の行は null のままなので、選択を動かしても再描画されない。
                  // フィルハンドルを引いている間は、伸ばし先の行も描き直す。
                  const touched =
                    !!r && (range.filling || (v.index >= r.r0 && v.index <= r.r1))
                  return (
                    <TableRowView
                      key={row.id}
                      rowIndex={v.index}
                      openW={openW}
                      cellState={touched ? range.cellState : null}
                      cellProps={range.cellProps}
                      fillHandleProps={range.fillHandleProps}
                      onEnterNext={range.enterNext}
                      notes={notesByRow.get(String(row.id))}
                      row={row}
                      columns={columns}
                      members={members}
                      rows={rows}
                      computedValue={computedValue}
                      autoStatusColId={autoStatusColId}
                      autoStatusBadge={autoStatusByRow.get(row.id) ?? null}
                      pinnedCount={pinnedCount}
                      pinLefts={pinLefts}
                      lastPinnedAttr={lastPinnedAttr}
                      selected={selected.has(row.id)}
                      onToggleSelect={toggleRow}
                      onContextMenu={(at, rowId, colKey) => setMenu({ at, rowId, colKey })}
                      onOpen={setModalRowId}
                      onSaveCell={saveCell}
                      onSaveKey={saveKey}
                      onDelete={deleteRow}
                    />
                  )
                })}
                {padBottom > 0 && <tr style={{ height: padBottom }} aria-hidden />}
              </tbody>
            </table>
          </Card>
        )}
        {/* 行は末尾に入るので、新規行のボタンを一覧のすぐ下（画面の下端）にも置く。 */}
        {!detailQ.isLoading && rows.length > 0 && (
          <div className="mt-2 flex items-center px-1">
            <Button size="sm" variant="outline" onClick={() => addRow(undefined, true)}>
              <PlusIcon className="h-[15px] w-[15px]" />
              新規行を追加
            </Button>
          </div>
        )}
      </div>

      {/* 選択中に出る操作バー。行の上に居たまま「何件選んだか」と「消す」に手が
          届くように、画面下に浮かせる（設定画面に行かせない）。 */}
      {selected.size > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-4">
          <div className="pointer-events-auto flex items-center gap-3 rounded-[12px] border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2 shadow-[0_8px_24px_rgba(0,0,0,0.16)]">
            <span className="text-[12.5px] text-[var(--ink)]">
              {selected.size} 行を選択中
            </span>
            <button
              onClick={clearSelection}
              className="rounded-[8px] px-2 py-1 text-[12px] text-[var(--ink2)] hover:bg-[var(--line2)]"
            >
              選択解除
            </button>
            <button
              onClick={deleteSelected}
              className="flex items-center gap-1.5 rounded-[8px] border border-[#E1A18C] px-2.5 py-1 text-[12px] text-[#A8442B] hover:bg-[#FAE6E0] disabled:opacity-50"
            >
              <TrashIcon className="h-[14px] w-[14px]" />
              削除
            </button>
          </div>
        </div>
      )}

      {trashOpen && <TrashDialog sheetId={sheetId} onClose={() => setTrashOpen(false)} />}

      {noteCell && (
        <NoteEditor
          title={cellLabel(noteCell.rowId, noteCell.colKey)}
          note={notes.byCell.get(`${noteCell.rowId}|${noteCell.colKey}`)}
          onSave={(text) =>
            notes.save.mutate({ rowId: noteCell.rowId, cellKey: noteCell.colKey, text })
          }
          onClose={() => setNoteCell(null)}
        />
      )}

      {settingsColId && (
        <ColumnSettingsModal
          column={columns.find((c) => c.id === settingsColId)!}
          columns={columns}
          sheetId={sheetId}
          onClose={() => setSettingsColId(null)}
        />
      )}

      {menu && (
        <ContextMenu
          at={menu.at}
          items={rowMenuItems(menu.rowId, menu.colKey)}
          onClose={() => setMenu(null)}
        />
      )}

      {modalRow && (
        <RecordModal
          row={modalRow}
          columns={columns}
          members={members}
          rows={rows}
          computedValue={computedValue}
          autoStatusColId={autoStatusColId}
          autoStatusBadge={autoStatusByRow.get(modalRow.id) ?? null}
          onClose={() => setModalRowId(null)}
          onSaveCell={(colId, v) => saveCell(modalRow, colId, v)}
          onSaveKey={(v) => saveKey(modalRow, v)}
          onDelete={() => {
            deleteRow(modalRow)
            setModalRowId(null)
          }}
        />
      )}
    </>
  )
}




/** One table row. Memoized: with virtualization only ~25 rows are mounted, and
 *  this keeps a single cell edit from re-rendering the other 24. Every callback
 *  it receives is stable (useCallback in the parent), so the memo actually holds. */
const TableRowView = memo(function TableRowView({
  rowIndex,
  openW,
  cellState,
  cellProps,
  fillHandleProps,
  onEnterNext,
  notes,
  row,
  columns,
  members,
  rows,
  computedValue,
  autoStatusColId,
  autoStatusBadge,
  pinnedCount,
  pinLefts,
  lastPinnedAttr,
  selected,
  onToggleSelect,
  onContextMenu,
  onOpen,
  onSaveCell,
  onSaveKey,
  onDelete,
}: {
  rowIndex: number
  /** 左端の（選択＋開く）列の幅。右隣のID列を貼り付ける位置に使う。 */
  openW: number
  /** 選択範囲にかかる行だけ渡ってくる（それ以外は null）。 */
  cellState: ReturnType<typeof useCellRange>['cellState'] | null
  cellProps: ReturnType<typeof useCellRange>['cellProps']
  fillHandleProps: ReturnType<typeof useCellRange>['fillHandleProps']
  onEnterNext: ReturnType<typeof useCellRange>['enterNext']
  notes: Map<string, CellNote> | undefined
  row: Row
  columns: Column[]
  members: Member[]
  rows: Row[]
  computedValue: (column: Column, row: Row) => string | null
  autoStatusColId: string | null
  autoStatusBadge: ReturnType<typeof statusFromPhases> | null
  pinnedCount: number
  pinLefts: number[]
  lastPinnedAttr: number
  selected: boolean
  onToggleSelect: (rowId: string, opts: { range?: boolean }) => void
  onContextMenu: (at: MenuAnchor, rowId: string, colKey: string | null) => void
  onOpen: (rowId: string) => void
  onSaveCell: (row: Row, colId: string, value: CellValue) => void
  onSaveKey: (row: Row, key: string) => void
  onDelete: (row: Row) => void
}) {
  const isPinned = (i: number) => i < pinnedCount
  return (
    <tr
      className={cn(
        'group/row border-b border-[var(--line2)]',
        selected ? 'bg-[var(--green-l)]/12' : 'hover:bg-[#FCFBF7]',
      )}
      style={{ height: ROW_H }}
      onContextMenu={(e) => {
        e.preventDefault()
        // どのセルの上で押したか（メモの追加に使う）。
        const cell = (e.target as HTMLElement).closest('[data-cell]')
        const colKey = cell?.getAttribute('data-cell')?.split('|')[1] ?? null
        noteTip.hide()
        onContextMenu({ x: e.clientX, y: e.clientY }, row.id, colKey)
      }}
    >
      <td className={cn(TD_PIN, selected && 'bg-[#EDF4F0]', 'px-1.5 py-1')} style={{ left: 0 }}>
        <div className="flex items-center gap-0.5">
          {/* チェックは、選択中でなければホバーで浮かび上がる程度に留める — 全行に
              常時出すと左端が checkbox の列になって一覧が読みにくい。 */}
          <input
            type="checkbox"
            aria-label="この行を選択"
            title="クリックで選択（Shift+クリックで範囲選択）"
            checked={selected}
            onChange={() => {}}
            onClick={(e) => onToggleSelect(row.id, { range: e.shiftKey })}
            className={cn(
              'h-3.5 w-3.5 flex-shrink-0 accent-[var(--green)]',
              !selected && 'opacity-0 transition-opacity group-hover/row:opacity-100',
            )}
          />
          {/* Icon-only, and only inked on row hover: one of these sits on every
              row, so a boxed 「開く」 button turned the whole left edge into noise. */}
          <button
            title="このレコードを開く（詳細・編集）"
            aria-label="このレコードを開く"
            onClick={() => onOpen(row.id)}
            className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-[var(--line)] transition-colors hover:bg-[var(--line2)] hover:text-[var(--ink)] group-hover/row:text-[var(--ink3)]"
          >
            <ExpandIcon className="h-[14px] w-[14px]" />
          </button>
        </div>
      </td>
      {(() => {
        const st = cellState?.(rowIndex, 0) ?? null
        const note = notes?.get(ID_CELL)
        return (
          <td
            {...cellProps(String(row.id), ID_CELL)}
            {...noteHoverProps(note)}
            className={cn(
              TD_PIN,
              selected && 'bg-[#EDF4F0]',
              pinnedCount === 0 && SH_RIGHT,
              'px-1 py-1',
            )}
            style={{ left: openW, ...selectionStyle(st) }}
          >
            <div className="relative h-full">
              <IdCell row={row} onSave={(v) => onSaveKey(row, v)} />
              {note && <NoteMark />}
              {st?.handle && <FillHandle props={fillHandleProps} />}
            </div>
          </td>
        )
      })()}
      {columns.map((c, i) => {
        const st = cellState?.(rowIndex, i + 1) ?? null
        const note = notes?.get(String(c.id))
        return (
          <td
            key={c.id}
            {...cellProps(String(row.id), String(c.id))}
            {...noteHoverProps(note)}
            className={cn(
              // overflow-hidden: a cell must never spill into its neighbour when
              // the column is dragged narrow.
              'overflow-hidden px-0 py-1',
              isPinned(i) && TD_PIN,
              isPinned(i) && i === lastPinnedAttr && SH_RIGHT,
            )}
            style={{
              ...(isPinned(i) ? { left: pinLefts[i] } : {}),
              ...selectionStyle(st),
            }}
          >
            <div className="relative h-full">
              {c.id === autoStatusColId ? (
                <AutoStatusCell badge={autoStatusBadge} />
              ) : (
                <InlineCell
                  row={row}
                  column={c}
                  members={members}
                  computedValue={computedValue}
                  rows={rows}
                  compact
                  onSave={(v) => onSaveCell(row, c.id, v)}
                  onEnterCommit={() => onEnterNext({ rowId: String(row.id), colKey: String(c.id) })}
                />
              )}
              {note && <NoteMark />}
              {st?.handle && <FillHandle props={fillHandleProps} />}
            </div>
          </td>
        )
      })}
      <td className="px-2 py-1 text-right">
        <button
          title="行を削除"
          onClick={() => onDelete(row)}
          className="rounded p-1 text-[var(--ink3)] opacity-0 transition-opacity hover:bg-[#FAE6E0] hover:text-[#A8442B] group-hover/row:opacity-100"
        >
          <TrashIcon className="h-4 w-4" />
        </button>
      </td>
    </tr>
  )
})

/** Clickable column header that toggles asc → desc → none.
 *
 *  The title wraps to TWO lines before it is cut, and the tooltip always leads
 *  with the full column name (要望: タイトルが長すぎると文字が見えないのに、マウスを
 *  あてても並べ替えの説明しか出ない). Two lines is the cap on purpose — the header is
 *  sticky, so letting it grow with the longest name would eat the visible rows. */
function SortHeader({
  label,
  dir,
  onClick,
}: {
  label: string
  dir: SortDir | null
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${label}\nクリックで並べ替え（昇順→降順→解除）`}
      className={
        'flex min-w-0 items-start text-left font-medium hover:text-[var(--ink2)]' +
        (dir ? ' text-[var(--ink)]' : '')
      }
    >
      <span className="line-clamp-2 min-w-0 break-words leading-[1.25]">{label}</span>
      <SortArrow dir={dir} />
    </button>
  )
}

/** Attribute column header: the TITLE sorts, the ⋮ on the right opens the
 *  filter menu (要望: タイトルクリックはソート、右の点クリックで絞り込み). Keeping the
 *  two apart means sorting never costs an extra click through a menu. */
function AttrHeader({
  col,
  dir,
  filter,
  options,
  onOpenSettings,
  onSort,
  onFilter,
}: {
  col: Column
  dir: SortDir | null
  filter: ColFilter | undefined
  options: ColFilterOptions | undefined
  onOpenSettings: () => void
  onSort: () => void
  onFilter: (next: ColFilter | undefined) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const opts: ColFilterOptions = options ?? {
    kind: filterKindOf(col),
    values: [],
    hasBlank: false,
    numMin: null,
    numMax: null,
  }
  return (
    <div ref={ref} className="flex min-w-0 items-center gap-1">
      <SortHeader label={col.name} dir={dir} onClick={onSort} />
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={filter ? '絞り込み中（クリックで変更・解除）' : 'この列で絞り込む（フィルタ）'}
        className={cn(
          'ml-auto flex h-[20px] w-[20px] flex-shrink-0 items-center justify-center rounded-full',
          filter
            ? 'bg-[var(--green)] text-white'
            : 'text-[var(--ink3)] hover:bg-[var(--line2)] hover:text-[var(--ink)]',
        )}
        aria-label={filter ? '絞り込み中（変更・解除）' : 'この列で絞り込む'}
      >
        <FilterIcon className="h-[12px] w-[12px]" />
      </button>
      {open && (
        <ColumnHeaderMenu
          colName={col.name}
          kind={filterKindOf(col)}
          options={opts}
          filter={filter}
          // Sorting lives on the title, so the menu is filter-only here.
          sortDir={null}
          filterable
          sortable={false}
          anchorRef={ref}
          onSort={() => {}}
          onFilter={onFilter}
          onOpenSettings={onOpenSettings}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  )
}


