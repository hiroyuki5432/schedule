import { describe, expect, it } from 'vitest'
import {
  businessDays,
  finalMilestoneDate,
  metricValue,
  readThresholds,
  summarize,
  taskOutcomes,
  timeStats,
} from './outcomes'
import type { TaskInput } from './outcomes'
import type { Fact } from './analytics'
import type { Column, Milestone, OutcomeData, OutcomeRow, Row } from '@/types/api'

const statusCol = { id: '3', name: '状態', type: 'status', config: {} } as unknown as Column
const endCol = { id: '5', name: '完了日', type: 'date', config: { sched_role: 'end' } } as unknown as Column
const ctx = { columns: [statusCol, endCol], memberName: new Map<string, string>() }

const snapRow = (over: Partial<OutcomeRow>): OutcomeRow => ({
  id: '1',
  data: { '3': '進行中', '5': '2026-11-06' },
  planned: 16,
  actual: 0,
  last_planned_week: '2026-11-02',
  milestones: [],
  ...over,
})
const task = (over: Partial<TaskInput> = {}): TaskInput => ({
  row: { id: '1', data: { '3': '完了', '5': '2026-11-27' } } as unknown as Row,
  key: 'P-1',
  title: 't',
  ownerId: '1',
  category: '実装',
  done: true,
  milestones: [],
  planned: 30,
  actual: 24,
  firstActualWeek: '2026-11-02',
  ...over,
})
const data = (snaps: Array<[string, Partial<OutcomeRow>]>, events: OutcomeData['events'] = []): OutcomeData => ({
  snapshots: snaps.map(([for_week, r]) => ({ for_week, rows: [snapRow(r)] })),
  events,
})
const ev = (field_label: string, old_value: string | null, new_value: string, at = '2026-11-12T03:00:00Z', kind = 'update') => ({
  row_id: '1',
  kind,
  field_label,
  old_value,
  new_value,
  created_at: at,
})

describe('時間の指標', () => {
  const f = (userId: string, date: string, rowId: string | null, hours: number): Fact => ({
    userId,
    date,
    rowId,
    cats: ['会議'],
    hours,
    count: 1,
  })

  it('稼働日は今日まで。所定・稼働率・入力率', () => {
    const days = businessDays('2026-11-02', '2026-11-13', '2026-11-06')
    expect(days).toEqual(['2026-11-02', '2026-11-04', '2026-11-05', '2026-11-06']) // 11/3 は祝日
    const facts = [f('1', '2026-11-02', '10', 6), f('1', '2026-11-02', '11', 2), f('1', '2026-11-04', null, 8)]
    const s = timeStats(facts, days, 8, ['1', '2'], ['1'])
    expect(s.capacity).toBe(64)
    expect(s.util).toBeCloseTo(16 / 64)
    expect(s.nonTaskShare).toBe(0.5)
    expect(s.fragmentation).toBe(2)
    expect(s.inputRate).toBe(0.5) // 日報を付ける人(1)の 4日中2日
  })

  it('打ち手の指標は、範囲の日報だけで出す。無ければ null', () => {
    const days = ['2026-11-02']
    const facts = [f('1', '2026-11-02', null, 4), f('1', '2026-11-09', null, 4)]
    expect(metricValue({ kind: 'share', value: '会議' }, facts, days, 8, ['1'], ['1'])).toBe(1)
    expect(metricValue({ kind: 'util' }, facts, days, 8, ['1'], ['1'])).toBe(0.5)
    expect(metricValue({ kind: 'util' }, facts, ['2026-10-01'], 8, ['1'], ['1'])).toBeNull()
  })
})

describe('完了日の決め方', () => {
  it('1. 変更履歴で完了になった日が最優先', () => {
    const [o] = taskOutcomes(
      [task()],
      data([['2026-11-02', {}], ['2026-11-23', { data: { '3': '完了' } }]], [ev('状態', '進行中', '完了')]),
      ctx,
    )
    expect([o.completedOn, o.basis]).toEqual(['2026-11-12', '変更履歴'])
  })

  it('2. 最後の◇の実績日', () => {
    const ms = [
      { kind: 'phase', order: 0, boundary_date: '2026-11-02', done: false, actual_date: null },
      { kind: 'milestone', order: 1, boundary_date: '2026-11-06', done: true, actual_date: '2026-11-10' },
    ] as unknown as Milestone[]
    expect(finalMilestoneDate(ms)).toBe('2026-11-10')
    const [o] = taskOutcomes([task({ milestones: ms })], data([]), ctx)
    expect(o.basis).toBe('マイルストン実績日')
  })

  it('3. 週次の記録。記録の最初から完了なら不明のまま', () => {
    const [o] = taskOutcomes(
      [task()],
      data([['2026-11-02', {}], ['2026-11-09', { data: { '3': '完了' } }]]),
      ctx,
    )
    expect([o.completedOn, o.basis]).toEqual(['2026-11-09', '週次の記録'])
    const [p] = taskOutcomes([task()], data([['2026-11-09', { data: { '3': '完了' } }]]), ctx)
    expect(p.completedOn).toBeNull()
    expect(summarize([p], '2026-01-01', '2026-12-31').unknownDate).toHaveLength(1)
  })
})

describe('当初の予定・期限と引き直し', () => {
  it('後から直した値ではなく、最初の記録の値と比べる', () => {
    const [o] = taskOutcomes(
      [task()],
      data(
        [['2026-11-02', {}], ['2026-11-09', { planned: 30, data: { '3': '進行中', '5': '2026-11-27' } }]],
        [
          ev('状態', '進行中', '完了'),
          ev('完了日', '2026-11-06', '2026-11-27', '2026-11-09T01:00:00Z'),
          ev('予定工数 2026-11-09', '8h', '16h', '2026-11-09T01:00:00Z', 'effort'),
          ev('予定工数 2026-11-16', '8h', '6h', '2026-11-09T02:00:00Z', 'effort'),
        ],
      ),
      ctx,
    )
    expect([o.origPlanned, o.origDue]).toEqual([16, '2026-11-06'])
    expect(o.replans).toBe(2)
    const s = summarize([o], '2026-11-01', '2026-11-30')
    expect(s.ratio).toBeCloseTo(1.5)
    expect(s.onTimeRate).toBe(0) // 当初の期限 11/6 に対して 11/12 完了
  })

  it('記録が無ければ比べない', () => {
    const [o] = taskOutcomes([task()], data([], [ev('状態', '進行中', '完了')]), ctx)
    const s = summarize([o], '2026-11-01', '2026-11-30')
    expect(s.completed).toHaveLength(1)
    expect([s.ratio, s.onTimeRate]).toEqual([null, null])
  })
})

it('しきい値は未設定・不正な値なら既定', () => {
  expect(readThresholds({ util_max: 'x', hours_per_day: 7.5 })).toMatchObject({ util_max: 105, hours_per_day: 7.5 })
})
