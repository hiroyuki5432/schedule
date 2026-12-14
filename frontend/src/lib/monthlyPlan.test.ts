import { describe, expect, it } from 'vitest'
import { buildPlanTable, NO_MEMBER, rowTotal, shiftPeriod, stdGap } from './monthlyPlan'
import type { MonthlyPlan, MonthlyRow } from '@/types/monthlyPlan'

const row = (p: Partial<MonthlyRow> & { row_id: number; hours: number }): MonthlyRow => ({
  name: 'x',
  parent_name: null,
  has_children: false,
  code: 'XXX',
  member_id: 1,
  plan: null,
  ...p,
})

const plan = (rows: MonthlyRow[]): MonthlyPlan => ({
  period: '2026-12',
  start: '2026-11-26',
  end: '2026-12-28',
  close_date: '2026-12-28',
  configured: true,
  open: true,
  lock: null,
  can_lock: false,
  lock_blocker: '',
  std: { hours: null, days: null, formula: '', fiscal_year: 2026, reason: '' },
  members: [1, 2].map((id) => ({
    id,
    name: id === 1 ? 'A' : 'B',
    status: 'draft' as const,
    confirmed_at: null,
    missing_code: [],
  })),
  groups: [
    { code: 'XXX', label: '開発', invalid: false },
    { code: 'MUKOU', label: '無効工数', invalid: true },
  ],
  rows,
})

describe('buildPlanTable', () => {
  it('指図なし・担当なしを合計から落とさない', () => {
    const t = buildPlanTable(
      plan([
        row({ row_id: 1, hours: 8 }),
        row({ row_id: 2, hours: 5, code: null }),
        row({ row_id: 3, hours: 2, member_id: null }),
      ]),
    )
    expect(rowTotal(t.total)).toEqual({ hours: 15 })
    expect(t.blocks.map((b) => b.label)).toEqual(['開発', '指図なし'])
    expect(t.columns.map((c) => c.id)).toEqual([1, 2, NO_MEMBER])
  })

  it('無効工数は有効と分け、人をまたいで同じ名前を1行にする', () => {
    const t = buildPlanTable(
      plan([
        row({ row_id: 1, hours: 10, code: 'MUKOU', name: '無効工数', has_children: true }),
        row({ row_id: 2, hours: 4, code: 'MUKOU', name: '教育', parent_name: '無効工数' }),
        row({ row_id: 3, hours: 6, code: 'MUKOU', name: '教育', parent_name: '無効工数', member_id: 2 }),
        row({ row_id: 4, hours: 16, code: 'MUKOU', name: '無効工数', member_id: 2 }),
        row({ row_id: 5, hours: 8 }),
      ]),
    )
    expect(t.invalid.lines.map((l) => [l.name, l.hours])).toEqual([
      ['教育', { 1: { hours: 4 }, 2: { hours: 6 } }],
      ['（内訳なし）', { 1: { hours: 10 }, 2: { hours: 16 } }],
    ])
    expect(rowTotal(t.validTotal).hours).toBe(8)
    expect(rowTotal(t.total).hours).toBe(44)
  })

  it('小数の足し算で端数を出さない', () => {
    const t = buildPlanTable(plan([row({ row_id: 1, hours: 0.1 }), row({ row_id: 2, hours: 0.2 })]))
    expect(t.total[1].hours).toBe(0.3)
  })
})

describe('計画', () => {
  it('確定した人の分だけ足し、未確定は 0 と区別する', () => {
    const t = buildPlanTable(
      plan([row({ row_id: 1, hours: 20, plan: 8 }), row({ row_id: 2, hours: 5, member_id: 2 })]),
    )
    expect(t.total[1]).toEqual({ hours: 20, plan: 8 })
    expect(t.total[2]).toEqual({ hours: 5 })
    expect(rowTotal(t.total)).toEqual({ hours: 25, plan: 8 })
  })

  it('担当を替えた行は1行にまとめ、前の人に計画、新しい人に予定を出す', () => {
    const t = buildPlanTable(
      plan([
        row({ row_id: 1, hours: 0, plan: 8 }),
        row({ row_id: 1, hours: 8, member_id: 2 }),
      ]),
    )
    expect(t.blocks[0].lines).toHaveLength(1)
    expect(t.blocks[0].lines[0].hours).toEqual({ 1: { hours: 0, plan: 8 }, 2: { hours: 8 } })
  })
})

describe('shiftPeriod', () => {
  it('年をまたぐ', () => {
    expect(shiftPeriod('2026-12', 1)).toBe('2027-01')
    expect(shiftPeriod('2026-01', -1)).toBe('2025-12')
  })
})

describe('stdGap', () => {
  it('総計 − 標準。超過は正、余力は負。未確定の計画は出さない', () => {
    expect(stdGap({ hours: 180, plan: 160.5 }, 170)).toEqual({ hours: 10, plan: -9.5 })
    expect(stdGap(undefined, 170)).toEqual({ hours: -170 })
  })
})
