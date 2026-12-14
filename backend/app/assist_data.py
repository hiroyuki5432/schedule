"""「AI に相談」で AI が読むデータ（読むだけ）。

道具の定義（``TOOLS``）と中身をここ1か所に持つ。assist コンテナはこの定義を取りに来て
そのまま AI に見せるので、道具を足す・直すのはこのファイルだけでよい。

守ること:
- 書き込まない。
- 絞り込み・並べ替え・集計はここで済ませる（AI に数えさせない）。
- 返事には全件数と「続きあり」を入れる（黙って切らない）。
- 画面でだけ計算する列（参照・数式・ステータス）は、空欄に見せず「読めない」と言う。
"""
from __future__ import annotations

from collections import Counter
from datetime import date, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import monthly_plan, std_hours
from app.models import (
    Column,
    EffortEntry,
    Organization,
    Row,
    RowMilestone,
    Sheet,
    User,
    WorkLog,
)
from app.periods import Closing
from app.routers.worklog import _labels_for_rows, _title_column_id, category_levels

#: 1回の返事に並べる行の上限。
PAGE = 40
#: 画面の関数でしか正しく求まらない列（サーバに判定ロジックを複製しない）。
SCREEN_ONLY = ("lookup", "formula", "status")


class BadRequest(Exception):
    """引数の誤り。文言はそのまま AI に返して直させる。"""


def _param(name: str, description: str, required: bool = False) -> dict:
    return {"name": name, "description": description, "required": required}


TOOLS: list[dict[str, Any]] = [
    {
        "name": "overview",
        "description": "最初に呼ぶ。今日・今の月度・シートと列の一覧・メンバー・日報の分類の名前",
        "params": [],
    },
    {
        "name": "rows",
        "description": (
            "シートの行（タスク）の一覧。担当・件名・進捗・マイルストン（予定日と達成）を含む。"
            "条件が無く行が多いときは、件数と値の内訳だけを返す"
        ),
        "params": [
            _param("sheet", "シート名か id", True),
            _param("contains", "この文字を含む行だけ"),
            _param("column", "絞り込む列の名前（value と一緒に使う）"),
            _param("value", "その列の値（メンバー列は氏名）。空欄の行は （空欄）"),
            _param("late", "yes にすると、予定日を過ぎた未達のマイルストンがある行だけ"),
            _param("offset", "何件目から（続きを読むとき）"),
        ],
    },
    {
        "name": "effort",
        "description": (
            "予定工数と実績工数（時間）の合計。月度（締め日の区切り）の範囲で集計する。"
            "超過や偏りを調べるときに使う"
        ),
        "params": [
            _param("group_by", "member / task / month / sheet のどれか", True),
            _param("month_from", "YYYY-MM。省略すると今の月度"),
            _param("month_to", "YYYY-MM。省略すると month_from と同じ"),
            _param("sheet", "シート名か id。省略するとマスタ以外の全シート"),
            _param("member", "この氏名が担当の行だけ"),
            _param("contains", "タスク名にこの文字を含む行だけ"),
        ],
    },
    {
        "name": "worklog",
        "description": "日報（実際に入力された作業時間とメモ）の集計または明細",
        "params": [
            _param("from", "開始日 YYYY-MM-DD", True),
            _param("to", "終了日 YYYY-MM-DD", True),
            _param("group_by", "person / task / category / date / entries（明細とメモ）", True),
            _param("person", "この氏名の日報だけ"),
            _param("contains", "タスク名・分類・メモにこの文字を含むものだけ"),
            _param("offset", "何件目から（続きを読むとき）"),
        ],
    },
    {
        "name": "monthly_plan",
        "description": "月次計画: その月度の標準稼働時間、人ごとの予定と確定の状態、指図ごとの合計",
        "params": [_param("month", "YYYY-MM。省略すると今の月度")],
    },
]


# --------------------------------------------------------------------------- #
# 共通
# --------------------------------------------------------------------------- #
def _h(x: Any) -> str:
    return f"{float(x or 0):g}"


def _int(s: str, default: int = 0) -> int:
    if not s:
        return default
    try:
        return max(0, int(s))
    except ValueError:
        raise BadRequest(f"数で指定してください: {s}") from None


def _date(s: str) -> date:
    try:
        return date.fromisoformat(s)
    except ValueError:
        raise BadRequest(f"日付は YYYY-MM-DD の形にしてください: {s}") from None


def _month(s: str) -> tuple[int, int]:
    try:
        y, m = s.split("-")
        date(int(y), int(m), 1)
    except ValueError:
        raise BadRequest(f"月は YYYY-MM の形にしてください: {s}") from None
    return int(y), int(m)


def _members(db: Session, org_id: int) -> list[User]:
    return list(db.execute(select(User).where(User.org_id == org_id).order_by(User.id)).scalars())


def _sheets(db: Session, org_id: int) -> list[Sheet]:
    return list(
        db.execute(
            select(Sheet).where(Sheet.org_id == org_id).order_by(Sheet.order, Sheet.id)
        ).scalars()
    )


def _find_sheet(db: Session, org_id: int, key: str) -> Sheet:
    sheets = _sheets(db, org_id)
    hit = [s for s in sheets if s.name == key] or [s for s in sheets if str(s.id) == key]
    if len(hit) == 1:
        return hit[0]
    names = "、".join(f"{s.name}(id={s.id})" for s in sheets)
    why = "同じ名前のシートが複数あるので id で指定してください" if hit else "シートがありません"
    raise BadRequest(f"{why}: {key}。あるシート: {names}")


def _columns(db: Session, sheet_id: int) -> list[Column]:
    return monthly_plan.sheet_columns(db, sheet_id)


def _cell(col: Column, row: Row, names: dict[str, str]) -> str:
    v = (row.data or {}).get(str(col.id))
    if v is None or v == "":
        return ""
    if col.type == "member":
        return names.get(str(v), str(v))
    if col.type == "dropdown":
        for o in (col.config or {}).get("options", []):
            if isinstance(o, dict) and str(o.get("value")) == str(v) and o.get("label"):
                return f"{v}（{o['label']}）"
    return " ".join(str(v).split())


def _page(lines: list[str], offset: int, what: str) -> str:
    total = len(lines)
    part = lines[offset : offset + PAGE]
    head = f"全{total}{what}"
    if total > len(part):
        head += f"のうち {offset + 1 if part else 0}〜{offset + len(part)} 番目"
    if offset + len(part) < total:
        head += f"（続きあり: offset={offset + len(part)}）"
    return "\n".join([head, *part])


# --------------------------------------------------------------------------- #
# 道具
# --------------------------------------------------------------------------- #
def overview(db: Session, user: User) -> str:
    org = db.get(Organization, user.org_id)
    closing = Closing.from_settings(org.settings)
    today = monthly_plan.today_jst()
    year, month = closing.period_of(today)
    start, end = closing.bounds(year, month)
    out = [
        f"今日: {today}（相談している人: {user.name}）",
        f"今の月度: {year:04d}-{month:02d}（{start}〜{end}。週は開始日が入る月度に数える）",
        "メンバー: " + "、".join(
            m.name + ("（管理者）" if m.role == "admin" else "") + ("" if m.is_active else "（凍結）")
            for m in _members(db, user.org_id)
        ),
        "日報の分類: " + "→".join(category_levels(db, user.org_id)),
        "シート:",
    ]
    counts = dict(
        db.execute(select(Row.sheet_id, func.count(Row.id)).group_by(Row.sheet_id)).all()
    )
    for s in _sheets(db, user.org_id):
        cols = "、".join(f"{c.name}({c.type})" for c in _columns(db, s.id))
        kind = "マスタ" if s.is_master else "週次の工数あり" if s.has_week_grid else "表"
        out.append(f"- {s.name} id={s.id}（{kind}、{counts.get(s.id, 0)}行）列: {cols}")
    out.append(
        "型が lookup / formula / status の列は画面でだけ計算するため、ここでは値を読めない"
        "（遅れや状態は rows のマイルストンで判断する）。"
    )
    return "\n".join(out)


def rows(
    db: Session, user: User, sheet: str, contains: str = "", column: str = "",
    value: str = "", late: str = "", offset: str = "",
) -> str:
    s = _find_sheet(db, user.org_id, sheet)
    cols = _columns(db, s.id)
    readable = [c for c in cols if c.type not in SCREEN_ONLY]
    names = {str(m.id): m.name for m in _members(db, user.org_id)}
    all_rows = list(
        db.execute(select(Row).where(Row.sheet_id == s.id).order_by(Row.sort_order, Row.id)).scalars()
    )
    by_id = {r.id: r for r in all_rows}
    title_id = _title_column_id(cols)
    title = next((c for c in cols if c.id == title_id), None)

    def name_of(r: Row) -> str:
        return (_cell(title, r, names) if title else "") or r.key_value or f"#{r.id}"

    hidden = [c.name for c in cols if c.type in SCREEN_ONLY]
    note = f"（画面でだけ計算する列は読めない: {'、'.join(hidden)}）" if hidden else ""

    target = all_rows
    if column:
        col = next((c for c in readable if c.name == column), None)
        if col is None:
            usable = "、".join(c.name for c in readable)
            raise BadRequest(f"絞り込めない列です: {column}。使える列: {usable}")
        want = "" if value == "（空欄）" else value
        target = [
            r for r in target
            if _cell(col, r, names) == want or str((r.data or {}).get(str(col.id), "")) == value
        ]

    milestones: dict[int, list[RowMilestone]] = {}
    if s.has_week_grid and target:
        for m in db.execute(
            select(RowMilestone)
            .where(RowMilestone.row_id.in_([r.id for r in target]))
            .order_by(RowMilestone.boundary_date, RowMilestone.order)
        ).scalars():
            milestones.setdefault(m.row_id, []).append(m)

    today = monthly_plan.today_jst()

    def overdue(m: RowMilestone) -> bool:
        return not m.done and m.boundary_date < today

    if late:
        if not s.has_week_grid:
            raise BadRequest("このシートにはマイルストンがありません")
        target = [r for r in target if any(overdue(m) for m in milestones.get(r.id, []))]

    def line(r: Row) -> str:
        parts = [f"ID={r.key_value or ''}"]
        if r.parent_row_id in by_id:
            parts.append(f"親={name_of(by_id[r.parent_row_id])}")
        parts += [f"{c.name}={v}" for c in readable if (v := _cell(c, r, names))]
        if r.progress is not None:
            week = f"（{r.progress_week} の週）" if r.progress_week else ""
            parts.append(f"進捗={r.progress}%{week}")
        if ms := milestones.get(r.id):
            parts.append(
                "節目=" + ", ".join(
                    f"{m.name} {m.boundary_date}"
                    + (f" 達成{m.actual_date or ''}" if m.done
                       else " 未達・予定日超過" if overdue(m) else " 未達")
                    for m in ms
                )
            )
        return "- " + " | ".join(parts)

    lines = [line(r) for r in target]
    if contains:
        lines = [x for x in lines if contains.lower() in x.lower()]
    elif not column and not late and not offset and len(lines) > PAGE:
        out = [f"全{len(lines)}行。多いので内訳と先頭5行だけ。contains か column+value で絞る{note}"]
        for c in readable:
            if c.type not in ("dropdown", "member"):
                continue
            tally = Counter(_cell(c, r, names) or "（空欄）" for r in target)
            out.append(f"{c.name}の内訳: " + "、".join(f"{k}={n}" for k, n in tally.most_common(30)))
        return "\n".join([*out, *lines[:5], "（続きは offset=5）"])
    what = f"（{today} より前が予定日の未達マイルストンがある行）" if late else ""
    return "\n".join([f"シート「{s.name}」{what}{note}", _page(lines, _int(offset), "行")])


def effort(
    db: Session, user: User, group_by: str, month_from: str = "", month_to: str = "",
    sheet: str = "", member: str = "", contains: str = "",
) -> str:
    if group_by not in ("member", "task", "month", "sheet"):
        raise BadRequest("group_by は member / task / month / sheet のどれか")
    org = db.get(Organization, user.org_id)
    closing = Closing.from_settings(org.settings)
    first = _month(month_from) if month_from else closing.period_of(monthly_plan.today_jst())
    last = _month(month_to) if month_to else first
    if last < first:
        raise BadRequest("month_to は month_from 以降にする")
    start, end = closing.bounds(*first)[0], closing.bounds(*last)[1]
    sheets = (
        [_find_sheet(db, user.org_id, sheet)] if sheet
        else [s for s in _sheets(db, user.org_id) if not s.is_master and s.has_week_grid]
    )
    names = {str(m.id): m.name for m in _members(db, user.org_id)}
    plan_conf = monthly_plan.resolve_settings(db, org)

    # 行 → (シート名, 担当名)。担当列は月次計画の設定、無ければ最初の member 列。
    info: dict[int, tuple[str, str]] = {}
    row_objs: list[Row] = []
    assignee_notes: list[str] = []
    for s in sheets:
        cols = _columns(db, s.id)
        member_cols = [c for c in cols if c.type == "member"]
        col = next((c for c in member_cols if c.id == plan_conf["assignee_column_id"]), None)
        col = col or (member_cols[0] if member_cols else None)
        if len(member_cols) > 1:
            assignee_notes.append(f"{s.name}の担当は「{col.name}」列で数えた")
        for r in db.execute(select(Row).where(Row.sheet_id == s.id)).scalars():
            info[r.id] = (s.name, (_cell(col, r, names) if col else "") or "（担当なし）")
            row_objs.append(r)
    labels = _labels_for_rows(db, user.org_id, row_objs)

    entries = db.execute(
        select(EffortEntry).where(
            EffortEntry.row_id.in_(list(info)),
            EffortEntry.week_start >= start,
            EffortEntry.week_start <= end,
        )
    ).scalars() if info else []
    totals: dict[str, list[float]] = {}
    for e in entries:
        sname, who = info[e.row_id]
        label = labels.get(e.row_id) or f"#{e.row_id}"
        if member and who != member:
            continue
        if contains and contains.lower() not in label.lower():
            continue
        if group_by == "member":
            key = who
        elif group_by == "sheet":
            key = sname
        elif group_by == "month":
            y, m = closing.period_of(e.week_start)
            key = f"{y:04d}-{m:02d}"
        else:
            key = f"{label}［{sname} / {who}］"
        t = totals.setdefault(key, [0.0, 0.0])
        t[0] += float(e.planned_hours or 0)
        t[1] += float(e.actual_hours or 0)

    order = sorted(totals) if group_by == "month" else sorted(
        totals, key=lambda k: (-max(totals[k]), k)
    )
    lines = [f"- {k}: 予定 {_h(totals[k][0])}h / 実績 {_h(totals[k][1])}h" for k in order]
    out = [f"対象: {first[0]:04d}-{first[1]:02d}〜{last[0]:04d}-{last[1]:02d}（{start}〜{end}）"]
    out += assignee_notes
    out.append(
        f"合計: 予定 {_h(sum(t[0] for t in totals.values()))}h / "
        f"実績 {_h(sum(t[1] for t in totals.values()))}h"
    )
    if group_by == "member" and first == last:
        std = std_hours.for_period(org.settings, *first)
        out.append(
            f"1人の標準稼働時間: {_h(std['hours'])}h" if std["hours"] is not None
            else f"標準稼働時間は出せない: {std['reason']}"
        )
    if len(lines) > PAGE * 2:
        lines = [*lines[: PAGE * 2], f"（他 {len(lines) - PAGE * 2} 件は省略。大きい順。絞り込んで調べる）"]
    return "\n".join([*out, f"{len(order)}件", *lines])


def worklog(db: Session, user: User, **args: str) -> str:
    group_by = args["group_by"]
    if group_by not in ("person", "task", "category", "date", "entries"):
        raise BadRequest("group_by は person / task / category / date / entries のどれか")
    start, end = _date(args["from"]), _date(args["to"])
    if end < start or end - start > timedelta(days=366 * 3):
        raise BadRequest("期間は from ≦ to で3年以内にする")
    person, contains = args.get("person", ""), args.get("contains", "").lower()
    names = {m.id: m.name for m in _members(db, user.org_id)}
    logs = list(
        db.execute(
            select(WorkLog)
            .where(WorkLog.org_id == user.org_id, WorkLog.work_date >= start,
                   WorkLog.work_date <= end)
            .order_by(WorkLog.work_date, WorkLog.user_id, WorkLog.id)
        ).scalars()
    )
    ids = {w.row_id for w in logs if w.row_id is not None}
    found = list(db.execute(select(Row).where(Row.id.in_(ids))).scalars()) if ids else []
    labels = _labels_for_rows(db, user.org_id, found)

    picked: list[tuple[WorkLog, str, str, str]] = []
    for w in logs:
        who = names.get(w.user_id, "（削除されたメンバー）")
        task = labels.get(w.row_id) or "（タスクなし）"
        cat = "→".join(c for c in (w.cat1, w.cat2, w.cat3) if c) or "（分類なし）"
        if person and who != person:
            continue
        if contains and contains not in f"{task} {cat} {w.memo or ''}".lower():
            continue
        picked.append((w, who, task, cat))

    head = f"{start}〜{end} の日報: {len(picked)}件、合計 {_h(sum(float(p[0].hours) for p in picked))}h"
    offset = _int(args.get("offset", ""))
    if group_by == "entries":
        lines = [
            f"- {w.work_date} {who} | {task} | {cat} | {_h(w.hours)}h"
            + (f" | メモ: {' '.join(w.memo.split())}" if w.memo else "")
            for w, who, task, cat in picked
        ]
        return f"{head}\n{_page(lines, offset, '件')}"
    totals: dict[str, list[float]] = {}
    for w, who, task, cat in picked:
        key = {"person": who, "task": task, "category": cat, "date": str(w.work_date)}[group_by]
        t = totals.setdefault(key, [0.0, 0])
        t[0] += float(w.hours)
        t[1] += 1
    order = sorted(totals) if group_by == "date" else sorted(totals, key=lambda k: (-totals[k][0], k))
    lines = [f"- {k}: {_h(totals[k][0])}h（{totals[k][1]}件）" for k in order]
    return f"{head}\n{_page(lines, offset, 'グループ')}"


def monthly(db: Session, user: User, month: str = "") -> str:
    org = db.get(Organization, user.org_id)
    year, mon = _month(month) if month else monthly_plan.current_period(org)
    data = monthly_plan.build(db, org, year, mon)
    out = [f"月次計画 {data['period']}（{data['start']}〜{data['end']}）"]
    std = data["std"]
    out.append(
        f"1人の標準稼働時間: {_h(std['hours'])}h" if std["hours"] is not None
        else f"標準稼働時間は出せない: {std['reason']}"
    )
    if not data["configured"]:
        out.append("月次計画は未設定。予定は effort で調べる。")
        return "\n".join(out)
    if data["lock"]:
        out.append("この月度はマネージャが確定済み")
    status = {"draft": "未確定", "confirmed": "確定", "stale": "確定後に予定が変化"}
    out.append("人ごと:")
    for m in data["members"]:
        mine = [r for r in data["rows"] if r["member_id"] == m["id"]]
        planned = [r["plan"] for r in mine if r["plan"] is not None]
        out.append(
            f"- {m['name']}: 予定 {_h(sum(r['hours'] for r in mine))}h / "
            + (f"確定した計画 {_h(sum(planned))}h / " if planned else "")
            + status[m["status"]]
        )
    labels = {g["code"]: g["label"] for g in data["groups"]}
    totals: dict[str, float] = {}
    for r in data["rows"]:
        totals[r["code"] or ""] = totals.get(r["code"] or "", 0.0) + r["hours"]
    out.append("指図ごとの予定:")
    for code, h in sorted(totals.items(), key=lambda kv: -kv[1]):
        name = f"{code} {labels.get(code, '')}".strip() if code else "（指図なし）"
        out.append(f"- {name}: {_h(h)}h")
    return "\n".join(out)


_FUNCTIONS = {
    "overview": overview,
    "rows": rows,
    "effort": effort,
    "worklog": worklog,
    "monthly_plan": monthly,
}


def call(db: Session, user: User, name: str, args: dict[str, str]) -> str:
    tool = next((t for t in TOOLS if t["name"] == name), None)
    if tool is None:
        raise BadRequest(f"そんな道具はありません: {name}")
    known = {p["name"] for p in tool["params"]}
    if unknown := set(args) - known:
        raise BadRequest(f"使えない引数です: {'、'.join(sorted(unknown))}")
    if missing := [p["name"] for p in tool["params"] if p["required"] and not args.get(p["name"])]:
        raise BadRequest(f"必要な引数がありません: {'、'.join(missing)}")
    return _FUNCTIONS[name](db, user, **args)
