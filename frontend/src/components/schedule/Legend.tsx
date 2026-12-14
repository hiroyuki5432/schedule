// Phase color legend + markers. DYNAMIC: shows the sheet's default milestone
// phases (configured in settings) plus any distinct milestone {name,color}
// actually present across the rows, plus the computed 遅延 (late) state. Includes
// a small "?" help tooltip explaining where the colors come from.

import { useMemo, useState } from 'react'
import type { ScheduleRowModel } from '@/hooks/useScheduleData'
import { LATE_FILL } from '@/lib/gantt'
import { HelpIcon } from '@/components/ui/icons'
import type { DefaultMilestone } from '@/types/api'

interface Props {
  rows: ScheduleRowModel[]
  /** Sheet-level default phases (shown so colors are visible before assigning). */
  defaultMilestones?: DefaultMilestone[]
  /** 子タスクの全開閉。子を持つ行が無いシートでは渡さない（ボタンを出さない）。 */
  tree?: { onCollapseAll: () => void; onExpandAll: () => void }
}

interface Phase {
  label: string
  color: string
}

const LATE_COLOR = LATE_FILL

export function Legend({ rows, defaultMilestones = [], tree }: Props) {
  const phases = useMemo<Phase[]>(() => {
    // Show ONLY the sheet's default phases (configured in settings). Per-row
    // milestones inherit these colors by name, so the legend stays the single
    // source of truth for what each color means.
    const seen = new Map<string, string>()
    for (const d of defaultMilestones) {
      // Milestone-kind presets are ◇ points (covered by the ◇ legend item below),
      // not colored spans — only phases contribute a color swatch.
      if (d.kind === 'milestone') continue
      const label = d.name?.trim()
      if (label && !seen.has(label)) seen.set(label, d.color || 'var(--p-neutral)')
    }
    const out: Phase[] = [...seen.entries()].map(([label, color]) => ({ label, color }))
    // Only surface 遅延 when a row actually overshot a not-done boundary today.
    const hasLate = rows.some((r) => r.gantt.cells.some((c) => c?.late))
    if (hasLate) out.push({ label: '遅延（節目超過）', color: LATE_COLOR })
    return out
  }, [rows, defaultMilestones])

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-[22px] pb-2.5 text-[12px] text-[var(--ink2)]">
      {tree && (
        <Item>
          <TreeButton onClick={tree.onCollapseAll}>▶ 全部たたむ</TreeButton>
          <TreeButton onClick={tree.onExpandAll}>▼ 全部開く</TreeButton>
        </Item>
      )}
      {phases.map((p) => (
        <Item key={p.label}>
          <Sw color={p.color} />
          {p.label}
        </Item>
      ))}
      <Item>
        <span className="flex flex-col items-center leading-none">
          <span className="text-[8px] text-[#8a8778]">8</span>
          <span className="h-px w-3" style={{ background: 'rgba(51,50,44,.14)' }} />
          <span className="text-[8px] font-semibold text-[#33322c]">10</span>
        </span>
        上＝予定 / 下＝実績
      </Item>
      <Item>
        <span
          className="h-[9px] w-[9px] border-[1.6px] border-[var(--ink)] bg-white"
          style={{ transform: 'rotate(45deg)' }}
        />
        <span
          className="ml-1 h-[9px] w-[9px] border-[1.6px] border-[var(--ink)] bg-[var(--ink)]"
          style={{ transform: 'rotate(45deg)' }}
        />
        予定／実績の節目
      </Item>
      <Item>
        <span className="font-semibold text-[var(--accent)]">20</span>
        前週から変更
      </Item>
      <HelpButton />
    </div>
  )
}

function Sw({ color }: { color: string }) {
  return <span className="h-3 w-3 rounded-[3px]" style={{ background: color }} />
}

function Item({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center gap-1.5">{children}</div>
}

function TreeButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-[7px] border border-[var(--line)] bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--ink2)] hover:bg-[var(--line2)]"
    >
      {children}
    </button>
  )
}

function HelpButton() {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative flex items-center">
      <button
        type="button"
        aria-label="フェーズの色について"
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onClick={() => setOpen((o) => !o)}
        className="flex h-5 w-5 items-center justify-center rounded-full text-[var(--ink3)] hover:bg-[var(--line2)] hover:text-[var(--ink2)]"
      >
        <HelpIcon className="h-[15px] w-[15px]" />
      </button>
      {open && (
        <div className="absolute left-0 top-6 z-40 w-[240px] rounded-[10px] border border-[var(--line)] bg-[var(--ink)] px-3 py-2 text-[11.5px] leading-relaxed text-white shadow-lg">
          色は設定画面の「既定マイルストン」で定義（◇で日付・達成を設定）。遅延=最後の節目を過ぎて未達成。前週から予定を変えた週は文字色が変わります。
        </div>
      )}
    </div>
  )
}
