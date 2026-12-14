// 月次計画の表を組み立てる。月度の切り分けはサーバで済んでいる（締め日の計算を
// ここに持ち込まない）。ここは並べて足すだけ。
import type { MonthlyPlan, MonthlyRow } from '@/types/monthlyPlan'

/** 担当が決まらない時間の列。 */
export const NO_MEMBER = 0
/** 指図が決まらない行のまとまり。 */
export const NO_CODE = '__none'
export const INVALID_BLOCK = '__invalid'

/** 1つの担当の、予定（今の値）と計画（確定した値。未確定なら無い）。 */
export interface Value {
  hours: number
  plan?: number
}

/** 列（担当 id）→ 値。 */
export type Hours = Record<number, Value>

export interface PlanLine {
  key: string
  name: string
  hours: Hours
}

export interface PlanBlock {
  key: string
  code: string | null
  label: string
  hours: Hours
  lines: PlanLine[]
}

export interface PlanTable {
  /** 列の並び。担当なしの時間があるときだけ末尾に NO_MEMBER が付く。 */
  columns: { id: number; name: string }[]
  blocks: PlanBlock[]
  validTotal: Hours
  invalid: PlanBlock
  total: Hours
}

const round = (v: number) => Math.round(v * 100) / 100

function add(into: Hours, member: number, r: MonthlyRow) {
  const cur = into[member] ?? { hours: 0 }
  into[member] = {
    hours: round(cur.hours + r.hours),
    ...(r.plan === null && cur.plan === undefined
      ? {}
      : { plan: round((cur.plan ?? 0) + (r.plan ?? 0)) }),
  }
}

/** 標準との差（総計 − 標準）。計画が無い列は、差の計画も出さない。 */
export function stdGap(v: Value | undefined, std: number) {
  return {
    hours: round((v?.hours ?? 0) - std),
    ...(v?.plan === undefined ? {} : { plan: round(v.plan - std) }),
  }
}

export function rowTotal(h: Hours): Value {
  const values = Object.values(h)
  const plans = values.flatMap((v) => (v.plan === undefined ? [] : [v.plan]))
  return {
    hours: round(values.reduce((a, v) => a + v.hours, 0)),
    ...(plans.length ? { plan: round(plans.reduce((a, b) => a + b, 0)) } : {}),
  }
}

export const formatPlanHours = (v: number | undefined) => (v === undefined ? '' : String(round(v)))

function lineName(r: MonthlyRow): string {
  const own = r.has_children ? `${r.name}（内訳なし）` : r.name
  return r.parent_name ? `${r.parent_name} › ${own}` : own
}

export function buildPlanTable(plan: MonthlyPlan): PlanTable {
  const invalidCodes = new Set(plan.groups.filter((g) => g.invalid).map((g) => g.code))
  const blocks = new Map<string, PlanBlock>()
  for (const g of plan.groups) {
    if (!g.invalid) {
      blocks.set(g.code, { key: g.code, code: g.code, label: g.label, hours: {}, lines: [] })
    }
  }
  const none: PlanBlock = { key: NO_CODE, code: null, label: '指図なし', hours: {}, lines: [] }
  const invalid: PlanBlock = {
    key: INVALID_BLOCK,
    code: null,
    label: '無効工数',
    hours: {},
    lines: [],
  }
  const validTotal: Hours = {}
  const total: Hours = {}
  // 無効工数は担当ごとに親の行が分かれるので、同じ名前（教育・会議…）は1行にまとめる。
  const invalidLines = new Map<string, PlanLine>()
  const parentNames = new Set(
    plan.rows.filter((r) => r.code && invalidCodes.has(r.code)).map((r) => r.parent_name),
  )
  let hasNoMember = false

  for (const r of plan.rows) {
    const who = r.member_id ?? NO_MEMBER
    if (who === NO_MEMBER) hasNoMember = true
    add(total, who, r)
    if (r.code && invalidCodes.has(r.code)) {
      // 親そのものに入れた時間は「内訳なし」。子を持たない人の親の行も同じ扱いにする。
      const isParent = !r.parent_name && (r.has_children || parentNames.has(r.name))
      const name = isParent ? '（内訳なし）' : r.name
      let line = invalidLines.get(name)
      if (!line) {
        line = { key: name, name, hours: {} }
        invalidLines.set(name, line)
      }
      add(line.hours, who, r)
      add(invalid.hours, who, r)
      continue
    }
    const block = (r.code ? blocks.get(r.code) : undefined) ?? none
    // 確定のあとで担当を替えた行は、同じ行が2人に出る。1行にまとめる。
    let line = block.lines.find((l) => l.key === String(r.row_id))
    if (!line) {
      line = { key: String(r.row_id), name: lineName(r), hours: {} }
      block.lines.push(line)
    }
    add(line.hours, who, r)
    add(block.hours, who, r)
    add(validTotal, who, r)
  }
  invalid.lines = [...invalidLines.values()].sort(
    (a, b) => Number(a.name === '（内訳なし）') - Number(b.name === '（内訳なし）'),
  )
  const columns = plan.members.map((m) => ({ id: m.id, name: m.name }))
  if (hasNoMember) columns.push({ id: NO_MEMBER, name: '担当なし' })
  return {
    columns,
    blocks: [...blocks.values(), none].filter((b) => b.lines.length > 0),
    validTotal,
    invalid,
    total,
  }
}

/** 'YYYY-MM' を月単位で動かす。 */
export function shiftPeriod(period: string, months: number): string {
  const [y, m] = period.split('-').map(Number)
  const d = new Date(y, m - 1 + months, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
