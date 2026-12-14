// API entity types — mirror docs/API.md exactly.

export type Role = 'admin' | 'member'

export interface User {
  id: string
  name: string
  email: string
  role: Role
  org_id: string
}

/** A node in the 実績入力 category master (段ごとに入れ子). */
export interface WorkLogCategoryNode {
  name: string
  children?: WorkLogCategoryNode[]
}

/** Org-level 実績入力 master: cascading categories + a shared note. */
export interface WorkLogMaster {
  categories?: WorkLogCategoryNode[]
  /** Names of the category levels — 段数も名称も変更できる（既定: 大分類・中分類、
   *  最大3段）。未設定なら既定の2段。 */
  category_levels?: string[]
  /** Free-text 記載ルール shown at the bottom of 実績入力 for everyone. */
  note?: string
}

export interface OrgSettings {
  week_start_weekday?: number // 1..7, default 1 (Mon)
  /** Daily work-log masters (categories + properties). */
  worklog?: WorkLogMaster
  /** Per-group app title shown in the sidebar/login (defaults to 工数スケジュール). */
  app_title?: string
  /** Monthly close (締め日): aggregate months by 「月末の N 稼働日前締め」. When unset,
   *  totals use plain calendar months. `holidays` are extra org-specific 休日. */
  closing?: { offset_business_days?: number; holidays?: string[] }
  [k: string]: unknown
}

export interface Org {
  id: string
  name: string
  slug: string
  settings: OrgSettings
}

export interface Member {
  id: string
  name: string
  email: string
  role: Role
  /** Whether this user files a daily 日報 (drives 未入力 reminders). */
  worklog_required: boolean
  /** Whether the account is active. Frozen (凍結) accounts cannot log in. */
  is_active: boolean
}

/** A default phase/milestone preset configured per sheet. */
export interface DefaultMilestone {
  name: string
  color: string
  /** 'phase' = colored span (default); 'milestone' = ◇ point. Legacy = phase. */
  kind?: 'phase' | 'milestone'
  /** Phase only: relative width used to auto-distribute milestone dates across a
   *  row's 開始日→完了日 span. Default 1. */
  weight?: number
}

export interface SheetSettings {
  /** Frozen leading-column count on wide screens. Default 1. */
  pinned_columns?: number
  /** Frozen leading-column count on narrow screens (so the gantt stays scrollable). */
  pinned_columns_narrow?: number
  /** Default milestones (phases) a row starts from / picks colors from. */
  default_milestones?: DefaultMilestone[]
  /** Column ids offered as filters in the schedule 絞り込み panel. */
  filter_columns?: string[]
  /** When true, the manual progress column resets weekly. */
  progress_weekly_reset?: boolean
  /** Rows are "completed" (for the 完了を隠す toggle) when this column's value is
   *  one of `values`. When unset, falls back to status column === '完了'. */
  done_filter?: { column_id: string; values: string[] }
  /** Milestone diamond (◇) visibility for the whole sheet: all (default) / none /
   *  last-only. Set on the sheet settings page. */
  milestone_display?: 'all' | 'none' | 'last'
  /** Columns that make up a task's display text in 実績入力 / みんなの入力一覧.
   *  Entries are column ids or '__id__' (the task ID). Unset = ID＋件名. */
  worklog_task_columns?: string[]
  /** 稼働上限: 人数 × 稼働日 × 1日の時間。週計がこれを超えたら超過分を出す。 */
  capacity_people?: number
  capacity_hours_per_day?: number
  [k: string]: unknown
}

export interface Sheet {
  id: string
  name: string
  order: number
  has_week_grid: boolean
  /** マスタシート: 参照(LOOKUP)や数式の元にする一覧。サイドバーの「シート」や
   *  ダッシュボード等のシート選択には出さず、「マスタ」からだけ開ける。 */
  is_master: boolean
  key_column_id: string | null
  color_basis_column_id: string | null
  settings?: SheetSettings
}

export type ColumnType =
  | 'text'
  | 'number'
  | 'date'
  | 'dropdown'
  | 'status'
  | 'member'
  | 'lookup'
  | 'formula'

export interface DropdownOption {
  /** Stable id so renaming the value can follow through to stored row data. */
  id?: string
  value: string
  color?: string
  /** 月次計画: 指図の名称と、無効工数の印（指図の列だけで使う）。 */
  label?: string
  invalid?: boolean
  /** Frozen options are kept (existing data still displays) but hidden from the
   *  picker so they can't be chosen for new rows (要望: リストの凍結). */
  frozen?: boolean
}

export interface StatusRuleCondition {
  col_id: string
  op: string
  value: unknown
}

export interface StatusRule {
  conditions: StatusRuleCondition[]
  label: string
  color: string
}

export interface ColumnConfig {
  // dropdown
  options?: DropdownOption[]
  // status
  rules?: StatusRule[]
  /** status: when true, the badge is auto-derived from the row's milestones. */
  auto_from_milestones?: boolean
  /** 子タスクを作るとき、親の値をこの列に引き継ぐ。未設定なら担当（member）列だけ引き継ぐ。 */
  inherit_to_child?: boolean
  /** When true, this column's value resets each week (週次リセット). */
  weekly_reset?: boolean
  /** text only: edit in a large multi-line textarea (modal) instead of a single line. */
  multiline?: boolean
  /** Reserved date columns for the task span: 'start' = 開始日, 'end' = 完了日.
   *  Editing one re-distributes the row's milestone (◇) dates by phase weight. */
  sched_role?: 'start' | 'end'
  // lookup. Each of local_key/match/return may be the literal "__id__"
  // (meaning the row's key_value) or a column id.
  target_sheet_id?: string
  /** Which LOCAL value is the lookup key. Default "__id__" (this row's key_value). */
  local_key_column_id?: string
  /** Which TARGET column to match against. Default "__id__" (target row's key_value). */
  match_key_column_id?: string
  return_column_id?: string
  // formula. 同じ行の列を名前で参照する式（例: `[単価] * [数量]`）。値は保存されず、
  // 表示のたびに計算される（lib/formula.ts）。
  expr?: string
  /** formula: 小数の桁数。未設定なら計算結果そのまま。 */
  decimals?: number | null
  [k: string]: unknown
}

export interface Column {
  id: string
  sheet_id: string
  name: string
  type: ColumnType
  order: number
  is_key: boolean
  config: ColumnConfig | null
}

export type CellValue = string | number | boolean | null

export interface Row {
  id: string
  sheet_id: string
  /** Parent task id for a subtask (子タスク); null for top-level tasks. */
  parent_row_id: string | null
  key_value: string
  data: Record<string, CellValue>
  version: number
  /** Manual progress 0-100 (手入力進捗%); null if unset. */
  progress: number | null
  /** Week (YYYY-MM-DD) the current progress applies to (weekly reset). */
  progress_week: string | null
  /** Predecessor task ids (先行タスク). */
  depends_on: string[]
  /** 親タスク: この月（期間の月の1日、YYYY-MM-DD）まで内訳確定。null = 未確定。 */
  breakdown_until?: string | null
}

/** ゴミ箱の1件（1回の削除操作。子タスクを含む）。 */
export interface TrashEntry {
  id: number
  sheet_id: number
  row_count: number
  /** 一覧に出す ID（先頭いくつか）。 */
  row_keys: string
  deleted_by_name: string
  deleted_at: string
}

/** セルのメモ。cell_key は 列ID / '__id__' / 'w:YYYY-MM-DD'（週次工数のセル）/ 'm:YYYY-MM'（月表示の工数セル）。 */
export interface CellNote {
  id: number
  row_id: number
  cell_key: string
  text: string
  updated_by_name: string
  updated_at: string
}

export interface SheetDetail {
  sheet: Sheet
  columns: Column[]
  rows: Row[]
}

export interface Effort {
  row_id: string
  week_start: string // YYYY-MM-DD
  planned_hours: number | null
  actual_hours: number | null
  /** 子を持つ親の「見積」（親に入れた数字）。親の planned_hours はここから
   *  サーバが計算した未割当（backend/app/effort_rollup.py）。 */
  estimate_hours?: number | null
  version?: number
}

/** One cell in a bulk weekly-effort write (範囲貼り付け／一括クリア). */
export interface EffortBulkItem {
  row_id: string
  week_start: string
  planned_hours?: number | null
  actual_hours?: number | null
  estimate_hours?: number | null
}

/** One result from the cross-sheet search (Ctrl+K). */
export interface SearchHit {
  row_id: string
  sheet_id: string
  sheet_name: string
  key_value: string | null
  title: string
  /** Column whose value matched; null when the ID or title matched. */
  matched_field: string | null
}

/** One recorded change to a task (変更履歴). Values are display strings. */
export interface RowEvent {
  id: string
  row_id: string | null
  /** Task ID as it was at the time (survives the task being deleted). */
  row_key: string | null
  user_name: string
  kind: 'create' | 'update' | 'delete' | 'effort'
  /** What changed — column name, 「工数 2026-06-15」, 「ID」 etc. */
  field_label: string
  old_value: string | null
  new_value: string | null
  created_at: string
}

export interface Milestone {
  id: string
  row_id: string
  name: string
  /** 'phase' = colored gantt segment start; 'milestone' = ◇ point between phases. */
  kind: 'phase' | 'milestone'
  boundary_date: string // YYYY-MM-DD (planned boundary)
  color: string
  order: number
  /** Whether this milestone (phase boundary) has been achieved. */
  done: boolean
  /** Actual completion date (YYYY-MM-DD), or null. Compared to boundary_date. */
  actual_date: string | null
}

export interface SnapshotResult {
  rows: Row[]
  effort: Effort[]
  /** Week the data actually represents (nearest record ≤ requested; oldest when
   *  the request predates all snapshots). null when no snapshot exists. */
  as_of_week?: string | null
  /** True when as_of_week equals the requested week (exact record for it). */
  exact?: boolean
}

export interface ChangeEntry {
  row_id: string
  field: string
  old: unknown
  new: unknown
}

export interface AggregateRow {
  group: string
  planned_sum: number
  actual_sum: number
  count: number
}

/** A work-log line (実績入力). Hours roll up into the task's weekly actual. */
export interface WorkLog {
  id: string
  user_id: string | null
  work_date: string // YYYY-MM-DD
  row_id: string | null
  /** Resolved label of the linked task (read-only, from the server). */
  row_key_value: string | null
  /** Display text built from the sheet's configured columns (ID＋件名 by default). */
  row_label: string | null
  sheet_id: string | null
  cat1: string | null
  cat2: string | null
  cat3: string | null
  memo: string | null
  hours: number
}

// `type` (not `interface`) so it gets an implicit index signature and is
// assignable to the http client's JSON body type (Record<string, unknown>).
export type WorkLogInput = {
  work_date: string
  row_id?: string | null
  cat1?: string | null
  cat2?: string | null
  cat3?: string | null
  memo?: string | null
  hours: number
}

/** A task the current user is assigned to (for the 実績入力 task dropdown). */
export interface TaskOption {
  row_id: string
  key_value: string | null
  title: string
  /** Display text from the sheet's configured columns (ID＋件名 by default). */
  label: string
  sheet_id: string
  sheet_name: string
}

/** One member's work logs for a day (みんなの入力一覧). */
export interface UserDayWorkLog {
  user_id: string
  user_name: string
  total_hours: number
  logs: WorkLog[]
}

// ---- Notifications (アプリ内通知・ベル) ----
export type NotificationType =
  | 'behind'
  | 'dep'
  | 'overrun'
  | 'milestone'
  | 'worklog_missing'

export interface Notification {
  id: string
  type: NotificationType
  title: string
  body: string | null
  ref_kind: string | null
  ref_id: string | null
  created_at: string
  read_at: string | null
}

/** One alert detected on the front end while rendering the schedule. */
export interface NotificationItem {
  target_user_id: string
  type: NotificationType
  title: string
  body?: string | null
  ref_kind?: string | null
  ref_id?: string | null
  dedupe_key: string
}

// --- 分析（自由分析） --------------------------------------------------------
/** 日報を (人, 日, タスク, 分類) でまとめた1行。 */
export interface WorklogFact {
  user_id: string | null
  work_date: string
  row_id: string | null
  cat1: string | null
  cat2: string | null
  cat3: string | null
  hours: number
  /** まとめる前の日報の件数。 */
  count: number
}

export interface AnalyticsTask {
  id: string
  sheet_id: string
  parent_row_id: string | null
  key_value: string | null
  label: string
}

export interface WorklogFacts {
  from: string
  to: string
  category_levels: string[]
  facts: WorklogFact[]
  tasks: AnalyticsTask[]
}

export interface AnalysisView {
  id: string
  name: string
  shared: boolean
  owner_id: string | null
  owner_name: string
  /** 開いている人が上書き・削除できるか（作った人と管理者）。 */
  can_edit: boolean
  config: Record<string, unknown>
  updated_at: string
}

export interface OutcomeRow {
  id: string
  data: Record<string, CellValue>
  planned: number
  actual: number
  last_planned_week: string | null
  milestones: Array<Pick<Milestone, 'name' | 'kind' | 'order' | 'boundary_date' | 'done' | 'actual_date'>>
}

export interface OutcomeEvent {
  row_id: string
  kind: string
  field_label: string
  old_value: string | null
  new_value: string | null
  created_at: string
}

export interface OutcomeData {
  snapshots: Array<{ for_week: string; rows: OutcomeRow[] }>
  events: OutcomeEvent[]
}

export interface AnalysisAction {
  id: string
  started_on: string
  title: string
  note: string
  metric: Record<string, unknown>
  owner_name: string
  can_edit: boolean
}

/** 「AI に相談」の1回分（本人だけが読める）。 */
export interface AssistJob {
  id: number
  conversation: string
  question: string
  /** 実行中は途中の文章。"⏳ " で始まるものは本文ではなく途中の様子。 */
  answer: string
  status: 'running' | 'done' | 'error' | 'stopped'
  error: string
  created_at: string
}
