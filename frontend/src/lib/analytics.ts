// 分析（自由分析）の集計 — 日報を「軸」で束ね、掘り下げ、絞り込む。
//
// 軸はコードに固定しない。開いた時点のデータから組み立てる:
//   人      … 日報を付けたメンバー
//   時間    … 月（締め日どおり: lib/period.ts）・週（組織の週の始まり）
//   分類    … 日報の分類の段（大分類→中分類→…）。段数も名前も組織の設定どおり
//   タスク  … シート・親タスク・タスク
//   シートの列 … 選んだシートの全部の列（参照・数式・ステータスも、画面と同じ値で）
// なので、シートに列を足す・日報の分類を増やす、では作り直しは要らない。
//
// 分類は木（中分類は大分類ごとに別物）なので、2段目以降の値は「大分類 › 中分類」の
// 道のりで持つ。同じ名前の中分類が別の大分類の下にあっても混ざらない。
import { addWeeks, fmtISO, parseDate, startOfWeek } from './dates'
import { periodBounds, periodForDate } from './period'
import type { ClosingSettings } from './period'
import type { WorklogFact } from '@/types/api'

export const NO_TASK = '（タスクなし）'
export const OTHER_SHEET = '（このシート以外のタスク）'
export const NO_PARENT = '（親タスクなし）'
export const BLANK = '（空欄）'
export const NO_CATEGORY = '（未分類）'
export const UNKNOWN_MEMBER = '（不明なメンバー）'
export const PATH_SEP = ' › '

/** 「（…）」で始まる値は、データの値ではなく「無い」ことを表す。並べるときは最後へ。 */
export const isSpecial = (v: string) => v.startsWith('（')

export type Measure = 'hours' | 'share' | 'tasks'
export const MEASURES: Record<Measure, string> = {
  hours: '実績時間',
  share: '構成比',
  tasks: 'タスク数',
}

/** 期間。相対（weeks / months）で保存すると、いつ開いても「直近」になる。 */
export type Period =
  | { kind: 'weeks'; n: number }
  | { kind: 'months'; n: number }
  | { kind: 'fixed'; from: string; to: string }

export interface ViewConfig {
  version: 1
  /** 「シートの列」の軸をどのシートから取るか。 */
  sheetId: string | null
  /** 行の軸（掘り下げる順）。 */
  rows: string[]
  /** 列の軸（null = なし）。 */
  col: string | null
  measure: Measure
  period: Period
  /** 絞り込むメンバー（空 = 全員）。 */
  members: string[]
  /** 軸 → 含める値。キーが無い = 絞り込まない。 */
  filters: Record<string, string[]>
  /** 列IDで指す軸の、保存したときの列名（列が消えたときに理由を出すため）。 */
  colNames: Record<string, string>
}

export interface DrillStep {
  dim: string
  value: string
}

/** 日報を (人, 日, タスク, 分類) でまとめた1行。 */
export interface Fact {
  userId: string | null
  date: string
  rowId: string | null
  cats: Array<string | null>
  hours: number
  count: number
}

export type DimGroup = '人' | '時間' | '分類' | 'タスク' | 'シートの列'

export interface Dim {
  key: string
  label: string
  group: DimGroup
  /** 時間の軸は値の順（古い→新しい）に並べる。 */
  time?: boolean
  get: (f: Fact) => string
}

export interface TaskRef {
  sheetId: string
  parentId: string | null
  label: string
}

export interface DimContext {
  memberName: (id: string) => string | undefined
  /** 日報の分類の段の名前（1〜3段）。 */
  levels: string[]
  weekStartWeekday: number
  closing: ClosingSettings
  task: (rowId: string) => TaskRef | undefined
  sheetName: (id: string) => string | undefined
  /** 「シートの列」の軸の元にするシートの列。 */
  columns: Array<{ id: string; name: string }>
  /** 列の値（画面に出ているとおり）。行がこのシートに無ければ undefined。 */
  colValue: (colId: string, rowId: string) => string | undefined
}

export const colDimKey = (colId: string) => `col:${colId}`
export const catDimKey = (level: number) => `cat${level + 1}`

/** 開いた時点のデータから、選べる軸を全部作る。 */
export function buildDims(ctx: DimContext): Dim[] {
  const dims: Dim[] = [
    {
      key: 'member',
      label: 'メンバー',
      group: '人',
      get: (f) => (f.userId ? (ctx.memberName(f.userId) ?? UNKNOWN_MEMBER) : UNKNOWN_MEMBER),
    },
    { key: 'month', label: '月', group: '時間', time: true, get: (f) => periodForDate(f.date, ctx.closing).label },
    {
      key: 'week',
      label: '週',
      group: '時間',
      time: true,
      get: (f) => fmtISO(startOfWeek(parseDate(f.date), ctx.weekStartWeekday)),
    },
  ]
  ctx.levels.forEach((name, i) => {
    dims.push({ key: catDimKey(i), label: name, group: '分類', get: (f) => catPath(f.cats, i) })
  })
  dims.push(
    {
      key: 'sheet',
      label: 'シート',
      group: 'タスク',
      get: (f) => {
        const t = f.rowId ? ctx.task(f.rowId) : undefined
        return t ? (ctx.sheetName(t.sheetId) ?? t.sheetId) : NO_TASK
      },
    },
    {
      key: 'parent',
      label: '親タスク',
      group: 'タスク',
      get: (f) => {
        const t = f.rowId ? ctx.task(f.rowId) : undefined
        if (!t) return NO_TASK
        if (!t.parentId) return NO_PARENT
        return ctx.task(t.parentId)?.label ?? NO_PARENT
      },
    },
    {
      key: 'task',
      label: 'タスク',
      group: 'タスク',
      get: (f) => (f.rowId ? (ctx.task(f.rowId)?.label ?? NO_TASK) : NO_TASK),
    },
  )
  for (const c of ctx.columns) {
    dims.push({
      key: colDimKey(c.id),
      label: c.name,
      group: 'シートの列',
      get: (f) => {
        if (!f.rowId) return NO_TASK
        const v = ctx.colValue(c.id, f.rowId)
        if (v === undefined) return OTHER_SHEET
        return v.trim() === '' ? BLANK : v
      },
    })
  }
  return dims
}

/** 分類の i 段目の値（大分類から i 段目までの道のり）。 */
export function catPath(cats: Array<string | null>, level: number): string {
  const segs = cats.slice(0, level + 1).map((c) => (c && c.trim() ? c : NO_CATEGORY))
  if (segs.every((s) => s === NO_CATEGORY)) return NO_CATEGORY
  return segs.join(PATH_SEP)
}

/** 表示用の値。上の段の分類が1つに決まっているなら、道のりの先頭を省く。 */
export function displayValue(dimKey: string, value: string, pinned: Set<string>): string {
  const m = /^cat(\d)$/.exec(dimKey)
  if (!m || isSpecial(value)) return value
  const level = Number(m[1]) - 1
  for (let up = level - 1; up >= 0; up--) {
    if (pinned.has(catDimKey(up))) return value.split(PATH_SEP).slice(up + 1).join(PATH_SEP)
  }
  return value
}

/** 1つの値に決まっている軸（掘り下げ中の軸と、値が1つだけの絞り込み）。 */
export function pinnedDims(cfg: ViewConfig, drill: DrillStep[]): Set<string> {
  const out = new Set(drill.map((d) => d.dim))
  for (const [k, v] of Object.entries(cfg.filters)) if (v.length === 1) out.add(k)
  return out
}

export function filterFacts(
  facts: Fact[],
  dims: Map<string, Dim>,
  cfg: ViewConfig,
  drill: DrillStep[],
  skipFilter?: string,
): Fact[] {
  const members = cfg.members.length ? new Set(cfg.members) : null
  const filters = Object.entries(cfg.filters)
    .filter(([k]) => k !== skipFilter && dims.has(k))
    .map(([k, vals]) => [dims.get(k)!, new Set(vals)] as const)
  const steps = drill.filter((d) => dims.has(d.dim)).map((d) => [dims.get(d.dim)!, d.value] as const)
  return facts.filter(
    (f) =>
      (!members || (f.userId != null && members.has(f.userId))) &&
      filters.every(([d, vals]) => vals.has(d.get(f))) &&
      steps.every(([d, v]) => d.get(f) === v),
  )
}

export interface Group {
  key: string
  facts: Fact[]
  hours: number
}

export function groupFacts(facts: Fact[], dim: Dim): Group[] {
  const map = new Map<string, Group>()
  for (const f of facts) {
    const k = dim.get(f)
    let g = map.get(k)
    if (!g) {
      g = { key: k, facts: [], hours: 0 }
      map.set(k, g)
    }
    g.facts.push(f)
    g.hours += f.hours
  }
  return sortGroups([...map.values()], dim)
}

/** 時間の軸は古い順。それ以外は時間の多い順、同じなら名前順。「（…）」は最後。 */
export function sortGroups(groups: Group[], dim: Dim): Group[] {
  return groups.sort((a, b) => {
    const sa = isSpecial(a.key)
    const sb = isSpecial(b.key)
    if (sa !== sb) return sa ? 1 : -1
    if (dim.time) return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    return b.hours - a.hours || a.key.localeCompare(b.key, 'ja')
  })
}

export function measureOf(facts: Fact[], m: Measure, totalHours: number): number {
  if (m === 'tasks') return new Set(facts.filter((f) => f.rowId).map((f) => f.rowId)).size
  const h = facts.reduce((s, f) => s + f.hours, 0)
  return m === 'share' ? (totalHours ? h / totalHours : 0) : h
}

export function fmtMeasure(v: number, m: Measure): string {
  if (m === 'share') return `${Math.round(v * 1000) / 10}%`
  if (m === 'tasks') return `${v}件`
  return `${Math.round(v * 10) / 10}h`
}

/** 期間を、今日から見た実際の日付にする（両端を含む）。 */
export function resolvePeriod(
  p: Period,
  today: Date,
  weekStartWeekday: number,
  closing: ClosingSettings,
): { from: string; to: string } {
  if (p.kind === 'fixed') return { from: p.from, to: p.to }
  if (p.kind === 'weeks') {
    const start = startOfWeek(today, weekStartWeekday)
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6)
    return { from: addWeeks(fmtISO(start), -(Math.max(1, p.n) - 1)), to: fmtISO(end) }
  }
  const cur = periodForDate(fmtISO(today), closing)
  let y = cur.year
  let m = cur.month - (Math.max(1, p.n) - 1)
  while (m < 1) {
    m += 12
    y -= 1
  }
  return { from: periodBounds(y, m, closing).start, to: periodBounds(cur.year, cur.month, closing).end }
}

export const PERIODS: Array<[string, Period]> = [
  ['w4', { kind: 'weeks', n: 4 }],
  ['w12', { kind: 'weeks', n: 12 }],
  ['w26', { kind: 'weeks', n: 26 }],
  ['m1', { kind: 'months', n: 1 }],
  ['m3', { kind: 'months', n: 3 }],
  ['m6', { kind: 'months', n: 6 }],
  ['m12', { kind: 'months', n: 12 }],
]
export const periodKey = (p: Period) =>
  p.kind === 'fixed' ? 'fixed' : (PERIODS.find(([, x]) => x.kind === p.kind && x.n === p.n)?.[0] ?? 'm3')

/** サーバの日報の集計行を画面の形にする（ID は文字列にそろえる）。 */
export function toFacts(rows: WorklogFact[] | undefined): Fact[] {
  return (rows ?? []).map((f) => ({
    userId: f.user_id == null ? null : String(f.user_id),
    date: f.work_date,
    rowId: f.row_id == null ? null : String(f.row_id),
    cats: [f.cat1, f.cat2, f.cat3],
    hours: Number(f.hours),
    count: f.count,
  }))
}

export function periodLabel(p: Period): string {
  if (p.kind === 'weeks') return `直近${p.n}週`
  if (p.kind === 'months') return p.n === 1 ? '今月' : `直近${p.n}か月`
  return `${p.from} 〜 ${p.to}`
}

export function defaultConfig(levels: string[], sheetId: string | null): ViewConfig {
  return {
    version: 1,
    sheetId,
    rows: [...levels.slice(0, 2).map((_, i) => catDimKey(i)), 'task'],
    col: 'month',
    measure: 'hours',
    period: { kind: 'months', n: 3 },
    members: [],
    filters: {},
    colNames: {},
  }
}

/**
 * 保存したビューを、今のデータで使える形に直す。使えなくなった軸・条件は外し、
 * **何をなぜ外したかを返す**（黙って外さない）。
 */
export function reconcileConfig(
  raw: Partial<ViewConfig> | Record<string, unknown>,
  dims: Map<string, Dim>,
  levels: string[],
  sheetId: string | null,
): { cfg: ViewConfig; notes: string[] } {
  const base = defaultConfig(levels, sheetId)
  const r = raw as Partial<ViewConfig>
  const cfg: ViewConfig = {
    ...base,
    ...r,
    version: 1,
    rows: Array.isArray(r.rows) ? [...r.rows] : base.rows,
    filters: { ...(r.filters ?? {}) },
    members: Array.isArray(r.members) ? [...r.members] : [],
    colNames: { ...(r.colNames ?? {}) },
  }
  const notes: string[] = []
  const why = (k: string) => {
    if (k.startsWith('col:')) {
      const name = cfg.colNames[k.slice(4)]
      return `列「${name ?? k.slice(4)}」がシートに見つかりません（削除されたか、別のシートを選んでいます）`
    }
    if (/^cat\d$/.test(k)) return `日報の分類の${k.slice(3)}段目がありません（分類の設定が変わりました）`
    return `軸「${k}」はありません`
  }
  const dropped = new Set<string>()
  cfg.rows = cfg.rows.filter((k) => dims.has(k) || (dropped.add(k), false))
  if (cfg.col && !dims.has(cfg.col)) {
    dropped.add(cfg.col)
    cfg.col = null
  }
  for (const k of Object.keys(cfg.filters)) {
    if (!dims.has(k)) {
      dropped.add(k)
      delete cfg.filters[k]
    }
  }
  for (const k of dropped) notes.push(`${why(k)}。この軸・条件を外して表示しています`)
  if (cfg.rows.length === 0) cfg.rows = ['member']
  return { cfg, notes }
}

/** 保存用: 列の軸に、今の列名を控えておく。 */
export function withColNames(cfg: ViewConfig, columns: Array<{ id: string; name: string }>): ViewConfig {
  const used = new Set([...cfg.rows, cfg.col ?? '', ...Object.keys(cfg.filters)].filter((k) => k.startsWith('col:')))
  const colNames: Record<string, string> = {}
  for (const k of used) {
    const id = k.slice(4)
    const c = columns.find((x) => x.id === id)
    colNames[id] = c ? c.name : (cfg.colNames[id] ?? id)
  }
  return { ...cfg, colNames }
}

// --- ツリー表示 --------------------------------------------------------------
// 行の軸の順番がそのままツリーの段になる。閉じている段は子を作らない。

export interface TreeNode {
  kind: 'node'
  /** 値の道のり（開閉の状態のキー）。 */
  path: string
  values: string[]
  level: number
  key: string
  facts: Fact[]
  hours: number
  /** 下の段の値の数（最下段は 0）。 */
  childCount: number
  leaf: boolean
  open: boolean
  /** 兄弟の最後か（罫線用）。 */
  last: boolean
  /** 上の段ごとに、縦線を下へ続けるか。 */
  guides: boolean[]
  parentHours: number
}
export interface TreeMore {
  kind: 'more'
  path: string
  level: number
  guides: boolean[]
  count: number
  facts: Fact[]
}
export type TreeRow = TreeNode | TreeMore

export const pathKey = (values: string[]) => JSON.stringify(values)

export function buildTree(
  facts: Fact[],
  axes: Dim[],
  open: ReadonlySet<string>,
  more: ReadonlySet<string>,
  top: number,
): TreeRow[] {
  const out: TreeRow[] = []
  const walk = (list: Fact[], level: number, values: string[], guides: boolean[], parentHours: number) => {
    const groups = groupFacts(list, axes[level])
    const parentPath = pathKey(values)
    const showAll = more.has(parentPath)
    const shown = showAll ? groups : groups.slice(0, top)
    const truncated = shown.length < groups.length
    shown.forEach((g, i) => {
      const nodeValues = [...values, g.key]
      const path = pathKey(nodeValues)
      const leaf = level === axes.length - 1
      const isOpen = !leaf && open.has(path)
      const last = i === shown.length - 1 && !truncated
      out.push({
        kind: 'node',
        path,
        values: nodeValues,
        level,
        key: g.key,
        facts: g.facts,
        hours: g.hours,
        childCount: leaf ? 0 : new Set(g.facts.map((f) => axes[level + 1].get(f))).size,
        leaf,
        open: isOpen,
        last,
        guides,
        parentHours,
      })
      if (isOpen) walk(g.facts, level + 1, nodeValues, level ? [...guides, !last] : guides, g.hours)
    })
    if (truncated) {
      const rest = groups.slice(shown.length)
      out.push({
        kind: 'more',
        path: parentPath,
        level,
        guides,
        count: rest.length,
        facts: rest.flatMap((g) => g.facts),
      })
    }
  }
  if (axes.length) walk(facts, 0, [], [], facts.reduce((s, f) => s + f.hours, 0))
  return out
}

/** 上から depth 段目まで見えるようにする開閉状態（depth=2 なら1段目を全部開く）。 */
export function expandedTo(facts: Fact[], axes: Dim[], depth: number): Set<string> {
  const open = new Set<string>()
  const walk = (list: Fact[], level: number, values: string[]) => {
    if (level >= depth - 1 || level >= axes.length - 1) return
    for (const g of groupFacts(list, axes[level])) {
      const next = [...values, g.key]
      open.add(pathKey(next))
      walk(g.facts, level + 1, next)
    }
  }
  if (axes.length) walk(facts, 0, [])
  return open
}
