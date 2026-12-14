"""月次計画（指図 × 人の月度集計と確定）— docs/MONTHLY_PLAN_DESIGN.md。

- 月度の切り方は ``periods.Closing``。集計はサーバだけで行う（締め日の計算を
  画面にもう1つ作らない）。
- 人＝行の担当（member 列）。工数は行ごとなので、1行は1人分。
- 指図は **行の値 → 無ければ親の値**。子に値をコピーする引き継ぎ設定は使わない
  （親の指図を付け替えても子が古いままになり、合計が黙ってずれるため）。
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import std_hours
from app.models import (
    Column,
    EffortEntry,
    MonthlyConfirmation,
    MonthlyLock,
    MonthlyPlanItem,
    Organization,
    Row,
    Sheet,
    User,
)
from app.periods import Closing
from app.routers.worklog import _title_column_id

SETTINGS_KEY = "monthly_plan"
# 締め日の判定は日本時間。サーバ（コンテナ）は UTC なので、そのままだと締め日の
# 翌朝9時まで取消できてしまう。
JST = timezone(timedelta(hours=9))


class Refused(Exception):
    """いまは実行できない操作。メッセージはそのまま画面に出す。"""


def today_jst() -> date:
    return datetime.now(JST).date()


def candidate_sheets(db: Session, org_id: int) -> list[Sheet]:
    """週次グリッドを持つシート（マスタは除く）。"""
    return list(
        db.execute(
            select(Sheet)
            .where(Sheet.org_id == org_id, Sheet.has_week_grid.is_(True), Sheet.is_master.is_(False))
            .order_by(Sheet.order, Sheet.id)
        ).scalars()
    )


def sheet_columns(db: Session, sheet_id: int) -> list[Column]:
    return list(
        db.execute(
            select(Column).where(Column.sheet_id == sheet_id).order_by(Column.order, Column.id)
        ).scalars()
    )


def _pick(saved: Any, items: list, *, only_one: bool) -> int | None:
    """保存した id が今も候補にあればそれ。無ければ、候補が1つのときだけそれ。"""
    ids = [i.id for i in items]
    if saved in ids:
        return saved
    return ids[0] if only_one and len(ids) == 1 else None


def resolve_settings(db: Session, org: Organization) -> dict[str, int | None]:
    """いま実際に使う設定。**書き込まない**。

    シートと担当列は候補が1つなら自動で決まる。指図列はプルダウン列が1つでも
    自動で決めない（別の意味のプルダウンを指図として集計すると気づけない）。
    """
    raw = (org.settings or {}).get(SETTINGS_KEY) or {}
    sheets = candidate_sheets(db, org.id)
    sheet_id = _pick(raw.get("sheet_id"), sheets, only_one=True)
    cols = sheet_columns(db, sheet_id) if sheet_id else []
    return {
        "sheet_id": sheet_id,
        "sashizu_column_id": _pick(
            raw.get("sashizu_column_id"),
            [c for c in cols if c.type == "dropdown"],
            only_one=False,
        ),
        "assignee_column_id": _pick(
            raw.get("assignee_column_id"), [c for c in cols if c.type == "member"], only_one=True
        ),
    }


def _value(row: Row | None, column_id: int) -> str:
    if row is None:
        return ""
    v = (row.data or {}).get(str(column_id))
    return "" if v is None else str(v).strip()


def redundant_children(db: Session, sheet_id: int, column_id: int) -> list[Row]:
    """指図が親と同じ値の子タスク（引き継ぎでコピーされたもの）。"""
    rows = {r.id: r for r in db.execute(select(Row).where(Row.sheet_id == sheet_id)).scalars()}
    out = []
    for r in rows.values():
        if r.parent_row_id is None:
            continue
        mine = _value(r, column_id)
        if mine and mine == _value(rows.get(r.parent_row_id), column_id):
            out.append(r)
    return out


def current_period(org: Organization, today: date | None = None) -> tuple[int, int]:
    return Closing.from_settings(org.settings).period_of(today or today_jst())


def find_lock(db: Session, org_id: int, period: date) -> MonthlyLock | None:
    return db.execute(
        select(MonthlyLock).where(MonthlyLock.org_id == org_id, MonthlyLock.period == period)
    ).scalar_one_or_none()


def find_confirmations(db: Session, org_id: int, period: date) -> list[MonthlyConfirmation]:
    return list(
        db.execute(
            select(MonthlyConfirmation)
            .where(MonthlyConfirmation.org_id == org_id, MonthlyConfirmation.period == period)
            .order_by(MonthlyConfirmation.id)
        ).scalars()
    )


class _Sheet:
    """対象シートの行を、月次計画の目で読む（名前・指図・担当）。"""

    def __init__(self, db: Session, sheet_id: int | None, sashizu_id: int | None,
                 assignee_id: int | None, frozen: dict[str, Any]):
        self.sashizu_id = sashizu_id
        self.assignee_id = assignee_id
        self.frozen = frozen  # 🔒したときの行の写し（row_id → 名前と指図）
        cols = sheet_columns(db, sheet_id) if sheet_id else []
        self.sashizu = next((c for c in cols if c.id == sashizu_id), None)
        self.title_id = _title_column_id(cols)
        self.rows = (
            list(
                db.execute(
                    select(Row).where(Row.sheet_id == sheet_id).order_by(Row.sort_order, Row.id)
                ).scalars()
            )
            if sheet_id
            else []
        )
        self.by_id = {r.id: r for r in self.rows}
        self.parents = {r.parent_row_id for r in self.rows if r.parent_row_id is not None}

    def name_of(self, r: Row) -> str:
        title = _value(r, self.title_id) if self.title_id else ""
        return title or r.key_value or f"#{r.id}"

    def describe(self, r: Row) -> dict[str, Any]:
        kept = self.frozen.get(str(r.id))
        if kept is not None:
            return dict(kept)
        parent = self.by_id.get(r.parent_row_id) if r.parent_row_id is not None else None
        code = None
        if self.sashizu_id:
            code = _value(r, self.sashizu_id) or _value(parent, self.sashizu_id) or None
        return {
            "name": self.name_of(r),
            "parent_name": self.name_of(parent) if parent is not None else None,
            "has_children": r.id in self.parents,
            "code": code,
        }

    def assignee(self, r: Row) -> str:
        return _value(r, self.assignee_id) if self.assignee_id else ""


def _period_hours(db: Session, sheet_id: int | None, start: date, end: date) -> dict[int, Decimal]:
    """行 → この月度の予定の合計。週は week_start が入る月度に属する。"""
    if not sheet_id:
        return {}
    found = db.execute(
        select(EffortEntry.row_id, func.sum(EffortEntry.planned_hours))
        .join(Row, Row.id == EffortEntry.row_id)
        .where(Row.sheet_id == sheet_id, EffortEntry.week_start >= start,
               EffortEntry.week_start <= end)
        .group_by(EffortEntry.row_id)
    ).all()
    return {rid: total for rid, total in found if total}


def _option_groups(sashizu: Column | None) -> list[dict[str, Any]]:
    if sashizu is None:
        return []
    return [
        {
            "code": str(o.get("value")),
            "label": o.get("label") or "",
            "invalid": bool(o.get("invalid")),
        }
        for o in (sashizu.config or {}).get("options", [])
        if isinstance(o, dict)
    ]


def build(db: Session, org: Organization, year: int, month: int) -> dict[str, Any]:
    closing = Closing.from_settings(org.settings)
    start, end = closing.bounds(year, month)
    close_date = closing.close_date(year, month)
    period = date(year, month, 1)
    is_open = today_jst() <= close_date
    lock = find_lock(db, org.id, period)
    # 🔒した月は、そのときのシート・列・指図で読む（あとで設定を変えても動かない）。
    saved = (lock.data or {}) if lock else None
    conf = resolve_settings(db, org) if saved is None else saved
    out: dict[str, Any] = {
        "period": f"{year:04d}-{month:02d}",
        "start": start,
        "end": end,
        "close_date": close_date,
        "configured": saved is not None or all(conf.values()),
        "open": is_open,
        "lock": (
            {"locked_at": lock.locked_at, "locked_by_name": lock.locked_by_name} if lock else None
        ),
        "can_lock": False,
        "lock_blocker": "",
        # 🔒した月はそのときの値。🔒の時点で出せなかった月だけ、今の設定で出す。
        "std": (saved or {}).get("std") or std_hours.for_period(org.settings, year, month),
        "members": [],
        "groups": [],
        "rows": [],
    }
    if not out["configured"]:
        return out

    sheet = _Sheet(db, conf.get("sheet_id"), conf.get("sashizu_column_id"),
                   conf.get("assignee_column_id"), (saved or {}).get("rows") or {})
    hours = _period_hours(db, conf.get("sheet_id"), start, end)
    users = {
        u.id: u
        for u in db.execute(select(User).where(User.org_id == org.id).order_by(User.id)).scalars()
    }
    by_name = {str(uid): uid for uid in users}
    confirmations = {c.user_id: c for c in find_confirmations(db, org.id, period)}

    # (行, 担当) ごとに、今の予定と確定した計画を並べる。確定のあとで担当を替えた行は、
    # 計画は前の担当、予定は新しい担当に出る。
    cells: dict[tuple[int, int | None], dict[str, Any]] = {}
    current: dict[int, dict[int, Decimal]] = {}
    missing: dict[int, list[str]] = {}
    for r in sheet.rows:
        total = hours.get(r.id)
        if total is None:
            continue
        info = sheet.describe(r)
        uid = by_name.get(sheet.assignee(r))
        cells[(r.id, uid)] = {**info, "row_id": r.id, "member_id": uid,
                              "hours": float(total), "plan": None}
        if uid is not None:
            current.setdefault(uid, {})[r.id] = total
            if info["code"] is None:
                missing.setdefault(uid, []).append(info["name"])

    for uid, c in confirmations.items():
        for item in c.items:
            cell = cells.get((item.row_id, uid))
            if cell is None:
                row = sheet.by_id.get(item.row_id)
                kept = sheet.frozen.get(str(item.row_id))
                if row is not None:
                    info = sheet.describe(row)
                elif kept is not None:
                    info = dict(kept)
                else:
                    info = {"name": item.name, "parent_name": item.parent_name,
                            "has_children": item.has_children, "code": item.code}
                cell = cells[(item.row_id, uid)] = {
                    **info, "row_id": item.row_id, "member_id": uid, "hours": 0.0, "plan": None
                }
            cell["plan"] = float(item.hours)
    # 確定した人（🔒した月は全員）の、計画に無い行は「計画 0」＝計画外の作業。
    for (_, uid), cell in cells.items():
        if cell["plan"] is None and uid is not None and (lock or uid in confirmations):
            cell["plan"] = 0.0

    member_ids = [uid for uid in users if uid in current or uid in confirmations]
    member_ids += [uid for uid in confirmations if uid not in users]
    required, waiting, changed = 0, [], []
    for uid in member_ids:
        user = users.get(uid)
        c = confirmations.get(uid)
        name = user.name if user else c.user_name
        stale = False
        if c is not None and lock is None:
            stale = {i.row_id: Decimal(str(i.hours)) for i in c.items} != current.get(uid, {})
        out["members"].append(
            {
                "id": uid,
                "name": name,
                "status": "draft" if c is None else "stale" if stale else "confirmed",
                "confirmed_at": c.confirmed_at if c else None,
                "missing_code": [] if lock else missing.get(uid, []),
            }
        )
        if user is not None and user.is_active:
            required += 1
            if c is None:
                waiting.append(name)
            elif stale:
                changed.append(name)

    if lock is None:
        if not required:
            out["lock_blocker"] = "この月度の予定がまだありません"
        elif waiting:
            out["lock_blocker"] = "まだ確定していない人がいます：" + "、".join(waiting)
        elif is_open and changed:
            # 締め日を過ぎたら確定し直せないので、変わっていても閉じられる。
            out["lock_blocker"] = "確定後に予定が変わった人がいます：" + "、".join(changed)
        else:
            out["can_lock"] = True

    out["rows"] = list(cells.values())
    groups = saved.get("groups") if saved is not None else _option_groups(sheet.sashizu)
    by_code = {g["code"]: g for g in groups or []}
    for row in out["rows"]:
        code = row["code"]
        if code and code not in by_code:
            # 選択肢に無い値（取り込みで入った値）も落とさない。
            by_code[code] = {"code": code, "label": "", "invalid": False}
    used = {row["code"] for row in out["rows"]}
    out["groups"] = [g for code, g in by_code.items() if code in used or g["invalid"]]
    return out


# --------------------------------------------------------------------------- #
# 確定・🔒。どれも commit はしない（呼ぶ側で1回）。
# --------------------------------------------------------------------------- #
def _serialize(db: Session, org_id: int) -> Organization:
    """確定と🔒が同時に走らないよう、グループの行を押さえて直列にする。"""
    return db.execute(
        select(Organization).where(Organization.id == org_id).with_for_update()
    ).scalar_one()


def _past_deadline(org: Organization, year: int, month: int) -> bool:
    return today_jst() > Closing.from_settings(org.settings).close_date(year, month)


def confirm(db: Session, user: User, year: int, month: int) -> None:
    org = _serialize(db, user.org_id)
    state = build(db, org, year, month)
    if not state["configured"]:
        raise Refused("先に月次計画の設定をしてください")
    if state["lock"]:
        raise Refused("この月はマネージャが確定しているので変えられません")
    me = next((m for m in state["members"] if m["id"] == user.id), None)
    if me is None:
        raise Refused("この月度にあなたの予定はありません")
    period = date(year, month, 1)
    old = next((c for c in find_confirmations(db, org.id, period) if c.user_id == user.id), None)
    if old is not None and not state["open"]:
        raise Refused("締め日を過ぎたので、確定し直せません")
    if me["missing_code"]:
        raise Refused("指図が空の行があります：" + "、".join(me["missing_code"]))
    if old is not None:
        db.delete(old)
        db.flush()
    db.add(
        MonthlyConfirmation(
            org_id=org.id,
            period=period,
            user_id=user.id,
            user_name=user.name,
            items=[
                MonthlyPlanItem(
                    row_id=r["row_id"], name=r["name"], parent_name=r["parent_name"],
                    has_children=r["has_children"], code=r["code"], hours=r["hours"],
                )
                for r in state["rows"]
                if r["member_id"] == user.id and r["hours"]
            ],
        )
    )


def cancel(db: Session, user: User, year: int, month: int) -> None:
    org = _serialize(db, user.org_id)
    period = date(year, month, 1)
    if find_lock(db, org.id, period):
        raise Refused("この月はマネージャが確定しているので変えられません")
    if _past_deadline(org, year, month):
        raise Refused("締め日を過ぎたので、取り消せません")
    for c in find_confirmations(db, org.id, period):
        if c.user_id == user.id:
            db.delete(c)


def lock_month(db: Session, user: User, year: int, month: int) -> None:
    org = _serialize(db, user.org_id)
    state = build(db, org, year, month)
    if not state["configured"]:
        raise Refused("先に月次計画の設定をしてください")
    if state["lock"]:
        raise Refused("この月はすでに確定しています")
    if not state["can_lock"]:
        raise Refused(state["lock_blocker"])
    conf = resolve_settings(db, org)
    sheet = _Sheet(db, conf["sheet_id"], conf["sashizu_column_id"], conf["assignee_column_id"], {})
    db.add(
        MonthlyLock(
            org_id=org.id,
            period=date(year, month, 1),
            locked_by=user.id,
            locked_by_name=user.name,
            data={
                **conf,
                # 出せた値だけ写す（null を写すと、その月は二度と出せなくなる）。
                "std": state["std"] if state["std"]["hours"] is not None else None,
                "groups": _option_groups(sheet.sashizu),
                "rows": {str(r.id): sheet.describe(r) for r in sheet.rows},
            },
        )
    )


def unlock_month(db: Session, user: User, year: int, month: int) -> None:
    org = _serialize(db, user.org_id)
    if _past_deadline(org, year, month):
        raise Refused("締め日を過ぎたので、解除できません")
    lock = find_lock(db, org.id, date(year, month, 1))
    if lock is not None:
        db.delete(lock)
