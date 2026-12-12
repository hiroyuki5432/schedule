import { describe, expect, it } from 'vitest'
import {
  BLANK,
  NO_CATEGORY,
  NO_PARENT,
  NO_TASK,
  OTHER_SHEET,
  buildDims,
  catPath,
  defaultConfig,
  displayValue,
  filterFacts,
  groupFacts,
  measureOf,
  pinnedDims,
  reconcileConfig,
  resolvePeriod,
  withColNames,
  buildTree,
  expandedTo,
  pathKey,
} from './analytics'
import type { DimContext, Fact, ViewConfig } from './analytics'

const tasks: Record<string, { sheetId: string; parentId: string | null; label: string }> = {
  '10': { sheetId: '1', parentId: null, label: 'A-1 親' },
  '11': { sheetId: '1', parentId: '10', label: 'A-2 子' },
  '20': { sheetId: '2', parentId: null, label: 'B-1 別シート' },
}
const colValues: Record<string, Record<string, string>> = {
  '100': { '10': '案件X', '11': '案件X' }, // 行11は親から引き継いだ値
  '101': { '10': '', '11': '進行中' },
}

const ctx: DimContext = {
  memberName: (id) => ({ '1': '佐藤', '2': '鈴木' })[id],
  levels: ['大分類', '中分類'],
  weekStartWeekday: 1,
  closing: {},
  task: (id) => tasks[id],
  sheetName: (id) => ({ '1': '開発', '2': '保守' })[id],
  columns: [
    { id: '100', name: '案件' },
    { id: '101', name: '状態' },
  ],
  colValue: (colId, rowId) => colValues[colId]?.[rowId],
}

const f = (p: Partial<Fact>): Fact => ({
  userId: '1',
  date: '2026-11-02',
  rowId: null,
  cats: [null, null],
  hours: 1,
  count: 1,
  ...p,
})

const facts: Fact[] = [
  f({ userId: '1', rowId: '10', cats: ['開発', '作成'], hours: 3 }),
  f({ userId: '1', rowId: '11', cats: ['開発', '修正'], hours: 2, date: '2026-11-10' }),
  f({ userId: '2', rowId: '20', cats: ['保守', '修正'], hours: 4, date: '2026-12-01' }),
  f({ userId: '2', rowId: null, cats: ['会議', null], hours: 1.5 }),
  f({ userId: '99', rowId: null, cats: [null, null], hours: 0.5 }),
]

const dims = buildDims(ctx)
const dimMap = new Map(dims.map((d) => [d.key, d]))
const cfg = (over: Partial<ViewConfig> = {}): ViewConfig => ({ ...defaultConfig(ctx.levels, '1'), ...over })
const total = (fs: Fact[]) => fs.reduce((s, x) => s + x.hours, 0)

describe('軸は開いた時点のデータから作る', () => {
  it('分類の段とシートの列がそのまま軸になる', () => {
    const keys = dims.map((d) => d.key)
    expect(keys).toEqual(['member', 'month', 'week', 'cat1', 'cat2', 'sheet', 'parent', 'task', 'col:100', 'col:101'])
    expect(dimMap.get('cat2')!.label).toBe('中分類')
    expect(dimMap.get('col:100')!.label).toBe('案件')
  })

  it('どの軸で束ねても合計は日報の合計と一致する（タスクなし・不明も消さない）', () => {
    for (const d of dims) {
      const groups = groupFacts(facts, d)
      expect(groups.reduce((s, g) => s + g.hours, 0)).toBeCloseTo(total(facts))
    }
  })

  it('タスクなし・別シート・空欄・親なしを区別して出す', () => {
    const byCol = (k: string) => Object.fromEntries(groupFacts(facts, dimMap.get(k)!).map((g) => [g.key, g.hours]))
    expect(byCol('col:100')).toEqual({ 案件X: 5, [OTHER_SHEET]: 4, [NO_TASK]: 2 })
    expect(byCol('col:101')).toEqual({ 進行中: 2, [BLANK]: 3, [OTHER_SHEET]: 4, [NO_TASK]: 2 })
    expect(byCol('parent')).toEqual({ 'A-1 親': 2, [NO_PARENT]: 7, [NO_TASK]: 2 })
    expect(byCol('member')['（不明なメンバー）']).toBe(0.5)
  })

  it('「（…）」の値は最後に並ぶ。時間の軸は古い順', () => {
    const keys = groupFacts(facts, dimMap.get('col:100')!).map((g) => g.key)
    expect(keys[0]).toBe('案件X')
    expect(groupFacts(facts, dimMap.get('month')!).map((g) => g.key)).toEqual(['2026-11', '2026-12'])
  })
})

describe('分類は木として扱う', () => {
  it('中分類は大分類の道のりで持つ（同名の中分類が混ざらない）', () => {
    const keys = groupFacts(facts, dimMap.get('cat2')!).map((g) => g.key)
    expect(keys).toContain('開発 › 修正')
    expect(keys).toContain('保守 › 修正')
    expect(keys).toContain(`会議 › ${NO_CATEGORY}`)
    expect(catPath([null, null], 1)).toBe(NO_CATEGORY)
  })

  it('大分類が1つに決まっているときは、中分類だけを表示する', () => {
    expect(displayValue('cat2', '開発 › 修正', new Set(['cat1']))).toBe('修正')
    expect(displayValue('cat2', '開発 › 修正', new Set())).toBe('開発 › 修正')
    const pinned = pinnedDims(cfg({ filters: { cat1: ['開発'] } }), [])
    expect(pinned.has('cat1')).toBe(true)
  })
})

describe('絞り込みと掘り下げ', () => {
  it('メンバー・値の条件・掘り下げを重ねる', () => {
    const c = cfg({ members: ['1'], filters: { cat1: ['開発'] } })
    expect(total(filterFacts(facts, dimMap, c, []))).toBe(5)
    expect(total(filterFacts(facts, dimMap, c, [{ dim: 'task', value: 'A-2 子' }]))).toBe(2)
  })

  it('条件の編集中は、その条件だけ外して候補を出す', () => {
    const c = cfg({ filters: { cat1: ['開発'] } })
    const cands = groupFacts(filterFacts(facts, dimMap, c, [], 'cat1'), dimMap.get('cat1')!).map((g) => g.key)
    expect(cands).toContain('保守')
  })

  it('構成比とタスク数', () => {
    expect(measureOf(facts.slice(0, 2), 'share', 10)).toBeCloseTo(0.5)
    expect(measureOf(facts, 'tasks', 0)).toBe(3)
  })
})

describe('保存したビューの読み直し', () => {
  it('消えた列・分類の段は理由を出して外す（黙って外さない）', () => {
    const saved = withColNames(
      cfg({ rows: ['col:999', 'cat3', 'task'], col: 'col:999', filters: { 'col:999': ['x'] } }),
      [{ id: '999', name: '工程' }],
    )
    expect(saved.colNames).toEqual({ '999': '工程' })
    const { cfg: c, notes } = reconcileConfig(saved, dimMap, ctx.levels, '1')
    expect(c.rows).toEqual(['task'])
    expect(c.col).toBeNull()
    expect(c.filters).toEqual({})
    expect(notes.join('\n')).toContain('列「工程」')
    expect(notes.join('\n')).toContain('3段目')
  })

  it('軸が全部消えたら、メンバーで見る', () => {
    expect(reconcileConfig({ rows: ['col:1'] }, dimMap, ctx.levels, '1').cfg.rows).toEqual(['member'])
  })
})

describe('期間は相対で保存し、開いた日から数える', () => {
  const today = new Date(2026, 11, 12) // 2026-12-12 (土)
  it('直近N週（今週を含む）', () => {
    expect(resolvePeriod({ kind: 'weeks', n: 1 }, today, 1, {})).toEqual({ from: '2026-12-07', to: '2026-12-13' })
    expect(resolvePeriod({ kind: 'weeks', n: 4 }, today, 1, {}).from).toBe('2026-11-16')
  })
  it('直近Nか月（締め日どおり・年をまたぐ）', () => {
    expect(resolvePeriod({ kind: 'months', n: 1 }, today, 1, {})).toEqual({ from: '2026-12-01', to: '2026-12-31' })
    expect(resolvePeriod({ kind: 'months', n: 13 }, today, 1, {}).from).toBe('2025-12-01')
  })
})

describe('ツリー表示', () => {
  const axes = [dimMap.get('cat1')!, dimMap.get('member')!]
  const rowsOf = (open: string[] = [], more: string[] = [], top = 10) =>
    buildTree(facts, axes, new Set(open), new Set(more), top)

  it('閉じた状態は1段目だけ。開くとその場に子が入る', () => {
    expect(rowsOf().every((r) => r.level === 0)).toBe(true)
    const opened = rowsOf([pathKey(['開発'])])
    const i = opened.findIndex((r) => r.kind === 'node' && r.key === '開発')
    expect(opened[i + 1].level).toBe(1)
  })

  it('子の合計は親と一致し、1段目の合計は全体と一致する', () => {
    const rows = buildTree(facts, axes, expandedTo(facts, axes, 2), new Set(), 10)
    const nodes = rows.filter((r) => r.kind === 'node') as Extract<(typeof rows)[number], { kind: 'node' }>[]
    expect(nodes.filter((n) => n.level === 0).reduce((s, n) => s + n.hours, 0)).toBeCloseTo(total(facts))
    for (const p of nodes.filter((n) => n.level === 0)) {
      const kids = nodes.filter((n) => n.level === 1 && n.values[0] === p.key)
      expect(kids.reduce((s, n) => s + n.hours, 0)).toBeCloseTo(p.hours)
    }
  })

  it('上位を超えた分は「ほか N件」にまとまり、開くと全部出る', () => {
    const cut = rowsOf([], [], 1)
    const more = cut.find((r) => r.kind === 'more')!
    expect(more.kind === 'more' && more.count).toBeGreaterThan(0)
    expect(rowsOf([], [pathKey([])], 1).some((r) => r.kind === 'more')).toBe(false)
  })
})
