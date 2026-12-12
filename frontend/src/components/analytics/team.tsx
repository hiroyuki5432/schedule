// 対象のメンバーの選択（組織タブと打ち手タブで共通）。
import { usePersistentState } from '@/hooks/usePersistentState'
import { cn } from '@/lib/format'
import type { Member } from '@/types/api'

/** 空の選択 = 在籍の全員。 */
export function useTeam(activeIds: string[]) {
  const [sel, setSel] = usePersistentState<string[]>('view:analytics:team', [])
  const valid = sel.filter((id) => activeIds.includes(id))
  return { sel: valid, setSel, ids: valid.length ? valid : activeIds }
}

export function TeamToggles({ members, team }: { members: Member[]; team: ReturnType<typeof useTeam> }) {
  const chip = (on: boolean) =>
    cn(
      'rounded-full border px-2.5 py-0.5 text-[12px]',
      on
        ? 'border-[var(--green)] bg-[var(--green)] text-white'
        : 'border-[var(--line)] bg-[var(--surface)] text-[var(--ink2)]',
    )
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[12px] text-[var(--ink2)]">対象:</span>
      <button type="button" className={chip(team.sel.length === 0)} onClick={() => team.setSel([])}>
        全員
      </button>
      {members
        .filter((m) => m.is_active)
        .map((m) => {
          const id = String(m.id)
          const on = team.sel.includes(id)
          return (
            <button
              key={id}
              type="button"
              aria-pressed={on}
              className={chip(on)}
              onClick={() => team.setSel(on ? team.sel.filter((x) => x !== id) : [...team.sel, id])}
            >
              {m.name}
            </button>
          )
        })}
    </div>
  )
}
