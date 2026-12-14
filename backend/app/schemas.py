"""Pydantic v2 request/response models. Field names mirror docs/API.md exactly."""
from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

Role = Literal["admin", "member"]
ColumnType = Literal[
    "text", "number", "date", "dropdown", "status", "member", "lookup", "formula"
]
#: 値を自動計算する列（参照(LOOKUP)／数式）。手入力できず、Excel の取り込み・書き出し
#: の対象外。解決はフロント側で行う。
COMPUTED_COLUMN_TYPES = ("lookup", "formula")


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------
class LoginRequest(BaseModel):
    email: str
    password: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    email: str
    role: Role
    org_id: int


# ---------------------------------------------------------------------------
# Organization
# ---------------------------------------------------------------------------
class OrgOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    slug: str
    settings: dict[str, Any]


class OrgSignup(BaseModel):
    """Public self-service org creation: makes a new group + its first admin."""
    org_name: str
    admin_name: str
    admin_email: str
    admin_password: str


class OrgUpdate(BaseModel):
    name: Optional[str] = None
    # Shallow-merged into the existing settings (top-level keys), so updating
    # `worklog` masters never clobbers `week_start_weekday`.
    settings: Optional[dict[str, Any]] = None


# ---------------------------------------------------------------------------
# Members
# ---------------------------------------------------------------------------
class MemberOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    email: str
    role: Role
    # Whether this user files a daily 日報 (drives 未入力 reminders).
    worklog_required: bool = True
    # Whether the account is active. Frozen (凍結) accounts cannot log in.
    is_active: bool = True


class MemberCreate(BaseModel):
    name: str
    email: str
    password: str
    role: Role = "member"
    worklog_required: bool = True


class MemberUpdate(BaseModel):
    name: Optional[str] = None
    role: Optional[Role] = None
    password: Optional[str] = None
    worklog_required: Optional[bool] = None
    is_active: Optional[bool] = None


# ---------------------------------------------------------------------------
# Columns
# ---------------------------------------------------------------------------
class ColumnOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    sheet_id: int
    name: str
    type: ColumnType
    order: int
    is_key: bool
    config: dict[str, Any]


class ColumnCreate(BaseModel):
    name: str
    type: ColumnType
    config: dict[str, Any] = Field(default_factory=dict)
    order: Optional[int] = None
    is_key: Optional[bool] = None


class ColumnUpdate(BaseModel):
    name: Optional[str] = None
    type: Optional[ColumnType] = None
    config: Optional[dict[str, Any]] = None
    order: Optional[int] = None
    is_key: Optional[bool] = None
    #: 「いまこの値が入っている行をどうするか」（要望: プルダウンを削るとき、どこに
    #: あてがうかを選べるように）。`{"旧の値": "新しい値"}` で付け替え、値を null に
    #: すると空にする。列そのものの属性ではないので、保存前に取り出して行に適用する。
    #: 選択肢の *改名* は id で自動追従するので、ここに書くのは主に「削除する選択肢の
    #: 行き先」。
    value_remap: Optional[dict[str, Optional[str]]] = None


# ---------------------------------------------------------------------------
# Sheets
# ---------------------------------------------------------------------------
class SheetOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    order: int
    has_week_grid: bool
    #: マスタシート（一覧に出さない参照用）。
    is_master: bool = False
    key_column_id: Optional[int] = None
    color_basis_column_id: Optional[int] = None
    settings: dict[str, Any] = Field(default_factory=dict)


class SheetCreate(BaseModel):
    name: str
    has_week_grid: bool = True
    is_master: bool = False


class SheetUpdate(BaseModel):
    name: Optional[str] = None
    has_week_grid: Optional[bool] = None
    is_master: Optional[bool] = None
    key_column_id: Optional[int] = None
    color_basis_column_id: Optional[int] = None
    order: Optional[int] = None
    settings: Optional[dict[str, Any]] = None


class SheetDetailOut(BaseModel):
    sheet: SheetOut
    columns: list[ColumnOut]
    rows: list["RowOut"]


# ---------------------------------------------------------------------------
# Rows
# ---------------------------------------------------------------------------
class RowOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    sheet_id: int
    # Parent task id for a subtask (子タスク); null for top-level tasks.
    parent_row_id: Optional[int] = None
    key_value: Optional[str] = None
    data: dict[str, Any]
    version: int
    # Manual progress 0-100 (手入力進捗%); null if unset.
    progress: Optional[int] = None
    # Week (week_start) the current progress applies to.
    progress_week: Optional[date] = None
    # Predecessor task ids (先行タスク).
    depends_on: list[int] = Field(default_factory=list)
    # 親タスク: この月（期間の月の1日）まで内訳確定。Null = 未確定。
    breakdown_until: Optional[date] = None


class RowCreate(BaseModel):
    key_value: Optional[str] = None
    data: dict[str, Any] = Field(default_factory=dict)
    # 途中に挿入する（要望: Excel の「上に行を挿入」）。どちらも無ければ末尾。
    # 指定した行の直前／直後に入る。子タスクを指したときは、同じ親の子として入る。
    insert_before_id: Optional[int] = None
    insert_after_id: Optional[int] = None


class RowMove(BaseModel):
    """行の並べ替え（ドラッグ）。どちらか一方に、基準にする行を指定する。"""

    before_id: Optional[int] = None
    after_id: Optional[int] = None


class RowBulkUpdateItem(BaseModel):
    id: int
    # 書き換えるセルだけ（{列ID: 値}）。ここに無い列は触らない。
    data: dict[str, Any] = Field(default_factory=dict)
    # ID（key_value）も書き換えるとき。
    key_value: Optional[str] = None


class RowBulkUpdate(BaseModel):
    """範囲の貼り付け・まとめて消去・フィルの書き込み。1トランザクションで処理する。"""

    items: list[RowBulkUpdateItem] = Field(default_factory=list)


class RowBulkDelete(BaseModel):
    """まとめて削除（要望: まとめて選択して削除）。1トランザクションで処理する。"""

    ids: list[int] = Field(default_factory=list)


class TrashOut(BaseModel):
    """ゴミ箱の1件（1回の削除操作）。"""

    id: int
    sheet_id: int
    row_count: int
    row_keys: str
    deleted_by_name: str
    deleted_at: datetime


class CellNoteOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    row_id: int
    cell_key: str
    text: str
    updated_by_name: str
    updated_at: datetime


class CellNoteIn(BaseModel):
    cell_key: str
    # 空ならメモを消す。
    text: str = ""


class BreakdownUpdate(BaseModel):
    """親タスクの「◯月まで内訳確定」。until = その期間の月の1日、null で取り消し。"""

    until: Optional[date] = None


class RowUpdate(BaseModel):
    data: dict[str, Any]
    version: int
    key_value: Optional[str] = None
    # Optional: only applied when present in the request body.
    progress: Optional[int] = None
    depends_on: Optional[list[int]] = None


# ---------------------------------------------------------------------------
# Effort
# ---------------------------------------------------------------------------
class EffortOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    row_id: int
    week_start: date
    planned_hours: Optional[float] = None
    actual_hours: Optional[float] = None
    # 子を持つ親の見積（親に入れた数字）。planned_hours はそこから計算した未割当。
    estimate_hours: Optional[float] = None
    version: int


class EffortUpsert(BaseModel):
    planned_hours: Optional[float] = None
    actual_hours: Optional[float] = None
    estimate_hours: Optional[float] = None
    version: Optional[int] = None


class EffortBulkItem(BaseModel):
    """One cell in a bulk write (range paste / range clear / undo of either)."""

    row_id: int
    week_start: date
    planned_hours: Optional[float] = None
    actual_hours: Optional[float] = None
    estimate_hours: Optional[float] = None


class EffortBulkRequest(BaseModel):
    items: list[EffortBulkItem] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Change history (変更履歴)
# ---------------------------------------------------------------------------
class RowEventOut(BaseModel):
    id: int
    row_id: Optional[int] = None
    row_key: Optional[str] = None
    # Resolved display name of who made the change ("(削除済み)" when the account
    # is gone).
    user_name: str
    kind: Literal["create", "update", "delete", "effort"]
    field_label: str
    old_value: Optional[str] = None
    new_value: Optional[str] = None
    created_at: datetime


# ---------------------------------------------------------------------------
# Milestones
# ---------------------------------------------------------------------------
class MilestoneOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    row_id: int
    name: str
    kind: Literal["phase", "milestone"] = "phase"
    boundary_date: date
    color: Optional[str] = None
    order: int
    done: bool = False
    actual_date: Optional[date] = None


class MilestoneIn(BaseModel):
    name: str
    kind: Literal["phase", "milestone"] = "phase"
    boundary_date: date
    color: Optional[str] = None
    order: int = 0
    done: bool = False
    actual_date: Optional[date] = None


# ---------------------------------------------------------------------------
# Snapshot / changes
# ---------------------------------------------------------------------------
class SnapshotOut(BaseModel):
    rows: list[dict[str, Any]]
    effort: list[dict[str, Any]]
    # Week the returned data actually represents (nearest recorded snapshot <=
    # requested; oldest record when the request predates all snapshots). None when
    # no snapshot exists at all (brand-new sheet → live state).
    as_of_week: Optional[str] = None
    # True when as_of_week == the requested week (an exact record for that week).
    exact: bool = False


class ChangeOut(BaseModel):
    row_id: Optional[int] = None
    field: str
    old: Any = None
    new: Any = None


# ---------------------------------------------------------------------------
# Aggregate
# ---------------------------------------------------------------------------
class AggregateRow(BaseModel):
    group: Any
    planned_sum: float
    actual_sum: float
    count: int


# ---------------------------------------------------------------------------
# Work logs (日報)
# ---------------------------------------------------------------------------
class WorkLogOut(BaseModel):
    id: int
    user_id: Optional[int] = None
    work_date: date
    row_id: Optional[int] = None
    # Resolved for display (the linked task); null if unlinked or deleted.
    row_key_value: Optional[str] = None
    # Display text for the linked task, built from the sheet's configured columns
    # (settings.worklog_task_columns). Falls back to ID＋件名.
    row_label: Optional[str] = None
    sheet_id: Optional[int] = None
    cat1: Optional[str] = None
    cat2: Optional[str] = None
    cat3: Optional[str] = None
    memo: Optional[str] = None
    hours: float


class WorkLogCreate(BaseModel):
    work_date: date
    row_id: Optional[int] = None
    cat1: Optional[str] = None
    cat2: Optional[str] = None
    cat3: Optional[str] = None
    memo: Optional[str] = None
    hours: float


class WorkLogUpdate(BaseModel):
    work_date: Optional[date] = None
    row_id: Optional[int] = None
    cat1: Optional[str] = None
    cat2: Optional[str] = None
    cat3: Optional[str] = None
    memo: Optional[str] = None
    hours: Optional[float] = None


class TaskOption(BaseModel):
    """A task (row) the current user is assigned to — for the 実績入力 picker."""
    row_id: int
    key_value: Optional[str] = None
    title: str
    # Display text from the sheet's configured columns (ID＋件名 by default).
    label: str = ""
    sheet_id: int
    sheet_name: str


class UserDayWorkLog(BaseModel):
    """One member's work logs for a day (みんなの入力一覧)."""
    user_id: int
    user_name: str
    total_hours: float
    logs: list[WorkLogOut]


# ---------------------------------------------------------------------------
# Notifications (アプリ内通知・ベル)
# ---------------------------------------------------------------------------
NotificationType = Literal["behind", "dep", "overrun", "milestone", "worklog_missing"]


class NotificationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    type: NotificationType
    title: str
    body: Optional[str] = None
    ref_kind: Optional[str] = None
    ref_id: Optional[str] = None
    created_at: datetime
    read_at: Optional[datetime] = None


class NotificationItem(BaseModel):
    """One alert the front end detected while rendering the schedule. Addressed to
    `target_user_id` (the task assignee). `dedupe_key` makes it idempotent."""
    target_user_id: int
    type: NotificationType
    title: str
    body: Optional[str] = None
    ref_kind: Optional[str] = None
    ref_id: Optional[str] = None
    dedupe_key: str


class NotificationRegister(BaseModel):
    items: list[NotificationItem] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Cross-sheet search
# ---------------------------------------------------------------------------
class SearchHit(BaseModel):
    row_id: int
    sheet_id: int
    sheet_name: str
    key_value: Optional[str] = None
    title: str = ""
    # Column name whose value matched; None when the ID or title matched.
    matched_field: Optional[str] = None


# ---------------------------------------------------------------------------
# Excel 取り込み設定（プリセット）
# ---------------------------------------------------------------------------
class ImportPresetOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    worksheet_name: str
    workbook_name: str
    # None = 取り込み時に新しいシートを作る（名前は target_sheet_name）。
    target_sheet_id: Optional[int] = None
    target_sheet_name: str
    has_week_grid: bool
    header_row: int
    # 1-based, inclusive; 0 = 最後まで（末尾の合計行・注記を切り落とす指定）。
    last_row: int
    id_column: int
    # 行の照合（'none' 照合しない / 'id' IDで照合 / 'replace' 入れ替え）。
    # '' はこの設定より前に保存されたもの（読むときに従来の意味へ解決される）。
    match_mode: str = ""
    mapping: list[Any] = Field(default_factory=list)
    updated_at: datetime
    last_used_at: Optional[datetime] = None


class ImportPresetSave(BaseModel):
    """Upsert a 取り込み設定. Keyed by `worksheet_name` within the org, so finishing
    the wizard on the same worksheet again refreshes the setting instead of adding
    a near-duplicate."""

    worksheet_name: str
    name: str = ""
    workbook_name: str = ""
    target_sheet_id: Optional[int] = None
    target_sheet_name: str = ""
    has_week_grid: bool = True
    header_row: int = 0
    last_row: int = 0
    id_column: int = 0
    match_mode: str = ""
    mapping: list[Any] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# データのお掃除
# ---------------------------------------------------------------------------
class CleanupRequest(BaseModel):
    """何を消すか。None / False は「触らない」。

    しきい値つきのものは「これより古いものを消す」という指定（`None` は無効）。
    `dry_run` が既定で真 — 履歴も断面も戻せないので、必ず件数を見てから確定する。
    """

    #: これより古い変更履歴を消す（日数）。
    row_events_keep_days: Optional[int] = None
    #: これより古い週次スナップショットを消す（週数）。
    snapshots_keep_weeks: Optional[int] = None
    #: 既読の通知を消す。
    notifications_read: bool = False
    #: 消した列のセル（`rows.data` に残った、どの列にも属さない値）を消す。
    orphan_cells: bool = False
    #: これより前に削除した行（ゴミ箱）を完全に消す（日数）。
    trash_keep_days: Optional[int] = None
    #: 開始日/完了日の移行前の値のうち、実列に入っているぶんと重複するコピーを消す。
    legacy_cells: bool = False
    #: 予定も実績も入っていない工数セルを消す。
    empty_effort: bool = False
    #: 新しいほうから何件のバックアップを残すか（残り＝削除）。
    backups_keep: Optional[int] = None
    dry_run: bool = True


# ---------------------------------------------------------------------------
# 一括置換
# ---------------------------------------------------------------------------
class ReplaceRequest(BaseModel):
    """一括置換の指定（要望: 列のみ／シート全体の置換）。

    `dry_run` が既定で真なのはわざと — 置換は取り消せないので、画面は必ず一度
    「何件・どう変わるか」を受け取ってから確定する。
    """

    #: 列ID（文字列）。省略＝このシートの全列。`"__id__"` は ID(key_value) だけ。
    column_id: Optional[str] = None
    find: str
    replace: str = ""
    #: セル全体が一致したときだけ置換する（Excel の「完全に同一」）。
    whole_cell: bool = False
    case_sensitive: bool = False
    #: シート全体のときに ID(key_value) も対象にするか。
    include_key: bool = False
    #: プルダウンの選択肢も同じ規則で置換する（既定は真）。
    include_options: bool = True
    dry_run: bool = True


class ReplaceHit(BaseModel):
    row_key: str
    column_name: str
    before: str
    after: str


class ReplaceResult(BaseModel):
    #: 変わる（変わった）行数とセル数。
    rows: int
    cells: int
    #: 置換したプルダウンの選択肢の数。
    options: int
    #: 実際に書き込んだか（dry_run の反対）。
    applied: bool
    samples: list[ReplaceHit] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# バックアップ / リストア
# ---------------------------------------------------------------------------
class BackupOut(BaseModel):
    """List/detail shape. The payload itself is never returned here — it is the
    whole group and can be many MB; use the download endpoint for it."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    label: str
    format_version: int
    # Row counts per table (sheets / rows / work_logs / members …).
    summary: dict[str, Any] = Field(default_factory=dict)
    size_bytes: int
    created_at: datetime
    created_by_name: str


class BackupCreate(BaseModel):
    label: str = ""


class MarkReadRequest(BaseModel):
    # When omitted/empty, marks ALL of the caller's notifications read.
    ids: Optional[list[int]] = None


SheetDetailOut.model_rebuild()


# --------------------------------------------------------------------------- #
# 分析（自由分析）
# --------------------------------------------------------------------------- #
class WorklogFact(BaseModel):
    """日報を (人, 日, タスク, 分類) でまとめた1行。画面はこれを軸ごとに束ねる。"""

    user_id: Optional[int] = None
    work_date: date
    row_id: Optional[int] = None
    cat1: Optional[str] = None
    cat2: Optional[str] = None
    cat3: Optional[str] = None
    hours: float
    # まとめる前の日報の件数（「日報 N件」の表示用）。
    count: int


class AnalyticsTask(BaseModel):
    """日報が結びつくタスクの最小限の情報（どのシートのどの行か、親、表示名）。"""

    id: int
    sheet_id: int
    parent_row_id: Optional[int] = None
    key_value: Optional[str] = None
    label: str


class WorklogFacts(BaseModel):
    from_: date = Field(alias="from")
    to: date
    category_levels: list[str]
    facts: list[WorklogFact]
    tasks: list[AnalyticsTask]

    model_config = ConfigDict(populate_by_name=True)


class AnalysisViewOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    shared: bool
    owner_id: Optional[int] = None
    owner_name: str = ""
    # 開いている人が上書き・削除できるか（作った人と管理者）。
    can_edit: bool = False
    config: dict[str, Any] = Field(default_factory=dict)
    updated_at: datetime


class AnalysisViewSave(BaseModel):
    name: str
    shared: bool = False
    config: dict[str, Any] = Field(default_factory=dict)


class OutcomeRow(BaseModel):
    """ある週の記録の中の1行（完了判定と当初の値に使うぶんだけ）。"""

    id: int
    data: dict[str, Any]
    planned: float
    actual: float
    #: 予定工数がある最後の週（期限の列が無いときの期限の目安）
    last_planned_week: Optional[date] = None
    milestones: list[dict[str, Any]] = Field(default_factory=list)


class OutcomeSnapshot(BaseModel):
    for_week: date
    rows: list[OutcomeRow]


class OutcomeEvent(BaseModel):
    row_id: int
    kind: str
    field_label: str
    old_value: Optional[str] = None
    new_value: Optional[str] = None
    created_at: datetime


class OutcomeData(BaseModel):
    snapshots: list[OutcomeSnapshot]
    events: list[OutcomeEvent]


class ActionSave(BaseModel):
    started_on: date
    title: str
    note: str = ""
    metric: dict[str, Any] = Field(default_factory=dict)


class ActionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    started_on: date
    title: str
    note: str
    metric: dict[str, Any]
    owner_name: str = ""
    can_edit: bool = False


# ---------------------------------------------------------------------------
# 月次計画（指図 × 人）
# ---------------------------------------------------------------------------
class MonthlyMember(BaseModel):
    id: int
    name: str
    status: Literal["draft", "confirmed", "stale"]
    confirmed_at: Optional[datetime]
    missing_code: list[str]


class MonthlyLockInfo(BaseModel):
    locked_at: datetime
    locked_by_name: str


class MonthlyGroup(BaseModel):
    code: str
    label: str
    invalid: bool


class MonthlyRow(BaseModel):
    row_id: int
    name: str
    parent_name: Optional[str]
    has_children: bool
    code: Optional[str]
    member_id: Optional[int]
    hours: float
    plan: Optional[float]


class MonthlyStd(BaseModel):
    hours: Optional[float]
    days: Optional[float]
    formula: str
    fiscal_year: int
    reason: str


class StdHoursMonth(BaseModel):
    period: str
    days: Optional[float]
    calendar_days: int
    hours: Optional[float]


class StdHoursOut(BaseModel):
    fiscal_start_month: int
    fiscal_year: int
    formula: str
    error: str
    months: list[StdHoursMonth]


class StdHoursSave(BaseModel):
    fiscal_start_month: int = Field(ge=1, le=12)
    fiscal_year: int = Field(ge=2000, le=2099)
    formula: str = Field("", max_length=200)
    days: dict[str, Optional[Annotated[float, Field(ge=0, le=31)]]] = Field(default_factory=dict)


class SashizuItem(BaseModel):
    value: str
    label: str
    invalid: bool
    status: Literal["new", "update", "same"]
    old_label: str
    old_invalid: bool


class SashizuSkipped(BaseModel):
    row: int
    reason: str


class SashizuPreviewOut(BaseModel):
    column_id: int
    sheets: list[str]
    sheet_name: str
    header_row: int
    headers: list[str]
    code_column: int
    name_column: int
    invalid_column: int
    items: list[SashizuItem]
    not_in_file: list[str]
    skipped: list[SashizuSkipped]


class SashizuApplyItem(BaseModel):
    value: str = Field(min_length=1, max_length=200)
    label: str = Field("", max_length=200)
    invalid: bool = False


class SashizuApply(BaseModel):
    column_id: int
    items: list[SashizuApplyItem] = Field(max_length=500)


class MonthlyPlanOut(BaseModel):
    period: str
    start: date
    end: date
    close_date: date
    configured: bool
    open: bool
    lock: Optional[MonthlyLockInfo]
    can_lock: bool
    lock_blocker: str
    std: MonthlyStd
    members: list[MonthlyMember]
    groups: list[MonthlyGroup]
    rows: list[MonthlyRow]


class MonthlyOption(BaseModel):
    value: str
    label: str = Field("", max_length=200)
    invalid: bool = False


class MonthlyColumn(BaseModel):
    id: int
    name: str
    type: str
    options: list[MonthlyOption]
    redundant_children: int


class MonthlySheet(BaseModel):
    id: int
    name: str
    columns: list[MonthlyColumn]


class MonthlyPlanSettingsOut(BaseModel):
    sheet_id: Optional[int]
    sashizu_column_id: Optional[int]
    assignee_column_id: Optional[int]
    sheets: list[MonthlySheet]


class MonthlyPlanSettingsSave(BaseModel):
    sheet_id: int
    sashizu_column_id: int
    assignee_column_id: int
    options: list[MonthlyOption] = Field(default_factory=list)
