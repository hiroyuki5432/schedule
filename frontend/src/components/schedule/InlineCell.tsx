// Inline editable attribute cell, keyed by column type. Click to enter edit
// mode; commit on Enter/blur/select-change, cancel on Escape. Shared by the
// schedule frozen columns and the TableSheetView.
//
// Runtime note: row.data keys and member/option ids are numbers at runtime but
// typed as string. We stringify for comparison and coerce on save.

import { useEffect, useRef, useState } from 'react'
import { Avatar } from '@/components/ui/Avatar'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Modal } from '@/components/ui/Modal'
import { deriveStatus, literalStatusBadge, statusOptions } from '@/lib/status'
import { isComputed } from '@/lib/computed'
import { dateCellText, fmtISO } from '@/lib/dates'
import { cn } from '@/lib/format'
import type { CellValue, Column, Member, Row } from '@/types/api'

interface Props {
  row: Row
  column: Column
  members: Member[]
  /** Lookup resolver: returns display value for a lookup column, or null. */
  computedValue?: (column: Column, row: Row) => string | null
  /** All rows in the sheet — used to build the status option list. */
  rows?: Row[]
  onSave: (value: CellValue) => void
  className?: string
  /** Visual padding/size context. */
  compact?: boolean
  /** When false, editable types render read-only (e.g. as-of snapshot). Default true. */
  editable?: boolean
  /** 文字・数値・日付の入力を Enter で確定したとき（範囲選択がある画面では、1つ下の
   *  セルへ移って続けて入力する — Excel と同じ）。 */
  onEnterCommit?: () => void
}

function raw(row: Row, column: Column): CellValue {
  return row.data[column.id] ?? null
}

export function InlineCell({
  row,
  column,
  members,
  computedValue,
  rows,
  onSave,
  className,
  compact,
  editable = true,
  onEnterCommit,
}: Props) {
  const [editing, setEditing] = useState(false)
  const value = raw(row, column)
  const pad = compact ? 'px-2.5' : 'px-3'

  // --- Editable status: badge when idle, dropdown of values when editing ---
  if (column.type === 'status') {
    const statusCol = column
    // Stored value wins; else derive from rules.
    const stored = row.data[statusCol.id]
    let badge =
      stored != null && stored !== '' ? literalStatusBadge(String(stored)) : null
    if (!badge) badge = deriveStatus(row, statusCol)
    const badgeNode = badge ? (
      <Badge color={badge.color} bg={badge.bg}>
        {badge.label}
      </Badge>
    ) : null
    if (!editable) {
      return <div className={cn('flex h-full items-center', pad, className)}>{badgeNode}</div>
    }
    const options = statusOptions(statusCol, rows ?? [row])
    return (
      <SelectCell
        className={className}
        pad={pad}
        editing={editing}
        setEditing={setEditing}
        value={stored == null ? '' : String(stored)}
        options={options.map((o) => ({
          value: o.value,
          label: o.value,
          color: o.badge.bg,
          textColor: o.badge.color,
        }))}
        onSave={(v) => onSave(v === '' ? null : v)}
        display={badgeNode}
      />
    )
  }

  if (isComputed(column)) {
    const text = computedValue?.(column, row) ?? ''
    const what = column.type === 'formula' ? '数式列' : '参照列'
    return (
      <div
        className={cn(
          'flex h-full items-center overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] text-[var(--ink3)]',
          pad,
          className,
        )}
        title={text ? `${text}（${what}・読み取り専用）` : `${what}（読み取り専用）`}
      >
        {text}
      </div>
    )
  }

  // --- Editable: member / dropdown ---
  if (column.type === 'member') {
    const cur = value == null ? '' : String(value)
    // Hide frozen (凍結) members from the picker, but keep the current assignee
    // selectable & displayable even if frozen (existing data is preserved).
    const options = members
      .filter((m) => m.is_active !== false || String(m.id) === cur)
      .map((m) => ({ value: String(m.id), label: m.name }))
    return (
      <SelectCell
        className={className}
        pad={pad}
        editing={editing}
        setEditing={setEditing}
        value={cur}
        options={options}
        onSave={(v) => onSave(v === '' ? null : Number(v))}
        display={value == null ? null : <MemberChip members={members} id={String(value)} />}
      />
    )
  }

  if (column.type === 'dropdown') {
    const allOptions = column.config?.options ?? []
    const cur = String(value ?? '')
    // Hide frozen options from the picker, but keep the current value selectable
    // even if it's frozen (so existing data isn't lost on edit).
    const options = allOptions
      .filter((o) => !o.frozen || o.value === cur)
      .map((o) => ({ value: o.value, label: o.value, color: o.color }))
    // Resolve the display badge from ALL options so a frozen current value still
    // renders with its label/color.
    const opt = allOptions.find((o) => o.value === cur)
    // A value that is NOT in the option list must still be shown and must stay
    // selectable. Excel imports write straight into row.data without touching the
    // column's options, so a re-imported sheet is full of values the list has never
    // heard of — and this cell used to render them as 「—」, i.e. the data looked
    // like it had been wiped (要望: シート取込後にプルダウンがおかしい). It is drawn
    // without a colour and marked 未登録 so it reads as "present, but not on the
    // list" rather than as a normal choice.
    if (cur !== '' && !opt) {
      // 色は付けない — 登録済みの選択肢と見分けがつかなくなるので。
      options.unshift({ value: cur, label: `${cur}（選択肢に未登録）`, color: undefined })
    }
    return (
      <SelectCell
        className={className}
        pad={pad}
        editing={editing}
        setEditing={setEditing}
        value={value == null ? '' : String(value)}
        options={options}
        onSave={(v) => onSave(v === '' ? null : v)}
        display={
          opt ? (
            <Badge bg={opt.color ?? '#EFEDE4'} color="#3a382f">
              {opt.value}
            </Badge>
          ) : cur !== '' ? (
            <span
              title={`「${cur}」はこの列の選択肢に登録されていません（シート設定 → 列 → 選択肢 で追加できます）`}
              className="overflow-hidden text-ellipsis whitespace-nowrap border-b border-dashed border-[var(--ink3)] text-[12.5px] text-[var(--ink2)]"
            >
              {cur}
            </span>
          ) : null
        }
      />
    )
  }

  // --- Editable: multi-line free text (large input mode) → modal textarea ---
  //
  // Also taken when the VALUE itself has line breaks, whatever the column is
  // configured as. The plain <input> below cannot hold a newline — the browser
  // strips them — so an Excel cell filled in with Alt+Enter used to be flattened
  // to one line the first time anyone clicked it (要望: セル内の改行が1行に).
  if (
    column.type === 'text' &&
    (column.config?.multiline || String(value ?? '').includes('\n'))
  ) {
    return (
      <MultilineCell
        value={value == null ? '' : String(value)}
        editable={editable}
        pad={pad}
        label={column.name}
        className={className}
        onSave={(v) => onSave(v === '' ? null : v)}
      />
    )
  }

  // --- Editable: text / number / date (text inputs) ---
  const inputType = column.type === 'number' ? 'number' : column.type === 'date' ? 'date' : 'text'
  // 日付列は「日」までを見せる（時刻つきで入ってしまった古い値でも空欄にならない）。
  const shown = column.type === 'date' ? dateCellText(value) : value == null ? '' : String(value)
  const display =
    shown === '' ? <span className="text-[var(--ink3)]">—</span> : shown

  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        // Full value on hover so narrow columns stay readable (truncated text).
        title={shown === '' ? undefined : shown}
        className={cn(
          'box-border flex h-full w-full items-center overflow-hidden text-ellipsis whitespace-nowrap rounded text-left text-[12.5px] hover:bg-[var(--line2)]',
          pad,
          className,
        )}
      >
        {display}
      </button>
    )
  }

  return (
    <TextCellInput
      type={inputType}
      pad={pad}
      className={className}
      initial={shown}
      onCommit={(v) => {
        setEditing(false)
        const next: CellValue =
          v === '' ? null : column.type === 'number' ? Number(v) : v
        onSave(next)
      }}
      onCancel={() => setEditing(false)}
      onEnter={onEnterCommit}
    />
  )
}

/** Free-text cell with the 複数行入力 flag: the cell shows the first line; clicking
 *  opens a roomy textarea modal for multi-line editing (Feature: 大規模入力). */
function MultilineCell({
  value,
  editable,
  pad,
  label,
  className,
  onSave,
}: {
  value: string
  editable: boolean
  pad: string
  label: string
  className?: string
  onSave: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const firstLine = value.split('\n')[0]
  const hasMore = value.includes('\n')
  return (
    <>
      <button
        type="button"
        onClick={() => editable && setOpen(true)}
        title={value || undefined}
        className={cn(
          'box-border flex h-full w-full items-center gap-1 overflow-hidden rounded text-left text-[12.5px] hover:bg-[var(--line2)]',
          pad,
          className,
        )}
      >
        <span className="overflow-hidden text-ellipsis whitespace-nowrap">
          {value === '' ? <span className="text-[var(--ink3)]">—</span> : firstLine}
        </span>
        {hasMore && <span className="flex-shrink-0 text-[10px] text-[var(--ink3)]">⋯</span>}
      </button>
      {open && (
        <MultilineCellEditor
          initial={value}
          label={label}
          onCancel={() => setOpen(false)}
          onSave={(v) => {
            setOpen(false)
            onSave(v)
          }}
        />
      )}
    </>
  )
}

function MultilineCellEditor({
  initial,
  label,
  onSave,
  onCancel,
}: {
  initial: string
  label: string
  onSave: (v: string) => void
  onCancel: () => void
}) {
  const [val, setVal] = useState(initial)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <Modal title={label || '入力'} onClose={onCancel} widthClass="w-[560px]">
      <textarea
        ref={ref}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault()
            onSave(val.trim())
          }
        }}
        rows={12}
        className="w-full resize-y rounded-[8px] border border-[var(--line)] bg-[var(--surface)] p-2.5 text-[13px] leading-relaxed outline-none focus:border-[var(--green-l)]"
      />
      <div className="mt-3 flex items-center justify-between">
        <span className="text-[11px] text-[var(--ink3)]">
          Ctrl/⌘+Enter で保存 ・ Esc で取消
        </span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={onCancel}>
            キャンセル
          </Button>
          <Button size="sm" onClick={() => onSave(val.trim())}>
            保存
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function MemberChip({ members, id }: { members: Member[]; id: string }) {
  const m = members.find((x) => String(x.id) === id)
  if (!m) return <span className="text-[12px] text-[var(--ink3)]">—</span>
  return (
    <span className="flex items-center gap-1.5 overflow-hidden" title={m.name}>
      <Avatar name={m.name} seed={String(m.id)} />
      <span className="overflow-hidden text-ellipsis whitespace-nowrap text-[12px]">
        {m.name}
      </span>
    </span>
  )
}

function SelectCell({
  editing,
  setEditing,
  value,
  options,
  onSave,
  display,
  pad,
  className,
}: {
  editing: boolean
  setEditing: (v: boolean) => void
  value: string
  options: Array<{ value: string; label: string; color?: string; textColor?: string }>
  onSave: (v: string) => void
  display: React.ReactNode
  pad: string
  className?: string
}) {
  const ref = useRef<HTMLSelectElement>(null)
  useEffect(() => {
    if (editing) ref.current?.focus()
  }, [editing])

  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        className={cn(
          'box-border flex h-full w-full items-center overflow-hidden rounded text-left hover:bg-[var(--line2)]',
          pad,
          className,
        )}
      >
        {display ?? <span className="text-[12px] text-[var(--ink3)]">—</span>}
      </button>
    )
  }

  return (
    <select
      ref={ref}
      defaultValue={value}
      className={cn(
        'box-border h-full w-full min-w-0 rounded border border-[var(--green-l)] bg-[var(--surface)] text-[12.5px] outline-none',
        pad,
        className,
      )}
      onBlur={() => setEditing(false)}
      // Esc で選ばずに閉じる（範囲のコピー・貼り付けの後も、これで閉じる）。
      onKeyDown={(e) => {
        if (e.key === 'Escape') setEditing(false)
      }}
      onChange={(e) => {
        setEditing(false)
        onSave(e.target.value)
      }}
    >
      <option value="">（未設定）</option>
      {options.map((o) => (
        <option
          key={o.value}
          value={o.value}
          style={o.color ? { background: o.color, color: o.textColor } : undefined}
        >
          {o.label}
        </option>
      ))}
    </select>
  )
}

function TextCellInput({
  type,
  initial,
  onCommit,
  onCancel,
  onEnter,
  pad,
  className,
}: {
  type: string
  initial: string
  onCommit: (v: string) => void
  onCancel: () => void
  /** Enter で確定した後に呼ぶ（blur での確定では呼ばない）。 */
  onEnter?: () => void
  pad: string
  className?: string
}) {
  const ref = useRef<HTMLInputElement>(null)
  const doneRef = useRef(false)
  const [val, setVal] = useState(initial)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  const isDate = type === 'date'
  const commitToday = () => {
    doneRef.current = true
    onCommit(fmtISO(new Date()))
  }
  const input = (
    <input
      ref={ref}
      type={type}
      value={val}
      onChange={(e) => setVal(e.target.value)}
      onBlur={() => {
        // Enter で確定した直後に、消えていく入力欄の blur でもう一度保存しない。
        if (doneRef.current) return
        onCommit(val.trim())
      }}
      onKeyDown={(e) => {
        // Ctrl+; … 今日の日付にして確定（日付列だけ）。
        if (isDate && (e.ctrlKey || e.metaKey) && e.key === ';') {
          e.preventDefault()
          commitToday()
          return
        }
        if (e.key === 'Enter') {
          // 変換中（日本語入力の確定の Enter）は確定にしない。
          if (e.nativeEvent.isComposing) return
          doneRef.current = true
          onCommit(val.trim())
          onEnter?.()
        }
        if (e.key === 'Escape') {
          doneRef.current = true
          onCancel()
        }
      }}
      className={cn(
        'box-border h-full w-full min-w-0 rounded border border-[var(--green-l)] bg-[var(--surface)] text-[12.5px] outline-none',
        pad,
        className,
        isDate && 'pr-14',
      )}
    />
  )
  if (!isDate) return input
  return (
    <div className="relative h-full w-full min-w-0">
      {input}
      {/* 入力欄の blur で確定されないよう、マウスを押した時点でフォーカスを奪わせない。 */}
      <button
        type="button"
        tabIndex={-1}
        title="今日の日付にする（Ctrl+;）"
        onMouseDown={(e) => e.preventDefault()}
        onClick={commitToday}
        className="absolute right-6 top-1/2 -translate-y-1/2 rounded bg-[var(--line2)] px-1 text-[10.5px] leading-4 text-[var(--ink2)] hover:bg-[var(--green-l)] hover:text-white"
      >
        今日
      </button>
    </div>
  )
}
