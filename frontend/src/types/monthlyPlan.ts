// 月次計画（指図 × 人）の型。backend/app/schemas.py の Monthly* と対。
export interface MonthlyGroup {
  code: string
  label: string
  invalid: boolean
}

export interface MonthlyRow {
  row_id: number
  name: string
  parent_name: string | null
  has_children: boolean
  code: string | null
  member_id: number | null
  /** 今の予定。 */
  hours: number
  /** 確定した計画。担当がまだ確定していなければ null。 */
  plan: number | null
}

export interface MonthlyMember {
  id: number
  name: string
  status: 'draft' | 'confirmed' | 'stale'
  confirmed_at: string | null
  /** 指図が空の行の名前（あると確定できない）。 */
  missing_code: string[]
}

export interface MonthlyPlan {
  period: string
  start: string
  end: string
  close_date: string
  configured: boolean
  /** 締め日まで（確定の取消・やり直し・🔒の解除ができる）。 */
  open: boolean
  lock: { locked_at: string; locked_by_name: string } | null
  can_lock: boolean
  lock_blocker: string
  std: MonthlyStd
  members: MonthlyMember[]
  groups: MonthlyGroup[]
  rows: MonthlyRow[]
}

export type MonthlyOption = {
  value: string
  label: string
  invalid: boolean
}

export interface MonthlyColumn {
  id: number
  name: string
  type: 'dropdown' | 'member'
  options: MonthlyOption[]
  redundant_children: number
}

export interface MonthlyPlanSettings {
  sheet_id: number | null
  sashizu_column_id: number | null
  assignee_column_id: number | null
  sheets: { id: number; name: string; columns: MonthlyColumn[] }[]
}

export type MonthlyPlanSettingsSave = {
  sheet_id: number
  sashizu_column_id: number
  assignee_column_id: number
  options: MonthlyOption[]
}

export interface MonthlyStd {
  /** 出せないときは null で、reason に理由。 */
  hours: number | null
  days: number | null
  formula: string
  fiscal_year: number
  reason: string
}

export interface StdHoursTable {
  fiscal_start_month: number
  fiscal_year: number
  formula: string
  error: string
  months: { period: string; days: number | null; calendar_days: number; hours: number | null }[]
}

export type StdHoursSave = {
  fiscal_start_month: number
  fiscal_year: number
  formula: string
  days: Record<string, number | null>
}

export interface SashizuItem {
  value: string
  label: string
  invalid: boolean
  status: 'new' | 'update' | 'same'
  old_label: string
  old_invalid: boolean
}

export interface SashizuPreview {
  column_id: number
  sheets: string[]
  sheet_name: string
  header_row: number
  headers: string[]
  code_column: number
  name_column: number
  invalid_column: number
  items: SashizuItem[]
  not_in_file: string[]
  skipped: { row: number; reason: string }[]
}

/** 列番号は1始まり。-1 は推測、0 は使わない。 */
export interface SashizuReadOptions {
  sheetName: string
  headerRow: number
  codeColumn: number
  nameColumn: number
  invalidColumn: number
}
