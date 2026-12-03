"""親タスクの予定工数 = 子の合計 ＋ 未割当（月単位）。

決まり（STATUS.md「親子の工数」）:

- 子を持つ親は、自分で予定を持たない。親に入れた数字は **見積**
  (`effort_entries.estimate_hours`) として月単位で扱う。
- 月ごとに **未割当 = max(0, 見積 − 子の予定合計)**。親の合計 = 子の合計 ＋ 未割当。
  見積の無い月は未割当 0（＝子からの積み上げ）。
- 親ごとの「◯月まで内訳確定」(`rows.breakdown_until`) より前の月は未割当 0。
- 未割当は、その月の **今週以降** の週へ、親の見積と子の予定の差（不足分）の比で
  載せる。過去の週の予定は書き換えない（過去は実績で見る／予定は履歴として残す）。

未割当は計算で出せるが、**親の行の `planned_hours` に書き出しておく**。こうすると
ダッシュボード・集計・CSV/Excel 出力・スナップショットなど、予定を「親の分＋子の分」で
足している既存の処理がすべてそのまま正しい合計を出す（どこか1か所で計算し忘れて
二重計上・計上漏れになる、が起きない）。その代わり、子の予定・親の見積・確定月・
子の増減が変わる入口すべてで `recompute_parents` を呼ぶこと。呼び忘れても壊れ方は
「親の数字が一つ前の状態のまま」で、次にその親のどこかを触ると正しい値に戻る。

月の切り方は `periods.Closing`（＝ front の `lib/period.ts`）と同じでなければならない。
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Iterable

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import EffortEntry, Organization, Row, Sheet
from app.periods import Closing, week_business_days
from app.weeks import current_week_start

_CENT = Decimal("0.01")
_ZERO = Decimal("0")


def _d(v) -> Decimal:
    if v is None:
        return _ZERO
    return v if isinstance(v, Decimal) else Decimal(str(v))


class _OrgCtx:
    def __init__(self, closing: Closing, cur_week: date):
        self.closing = closing
        self.cur_week = cur_week


def _ctx_for(db: Session, row: Row, cache: dict[int, _OrgCtx], today: date | None) -> _OrgCtx:
    sheet = db.get(Sheet, row.sheet_id)
    org_id = sheet.org_id if sheet else 0
    if org_id not in cache:
        org = db.get(Organization, org_id) if org_id else None
        settings = (org.settings if org else None) or {}
        try:
            wsd = int(settings.get("week_start_weekday", 1))
        except (TypeError, ValueError):
            wsd = 1
        cache[org_id] = _OrgCtx(Closing.from_settings(settings), current_week_start(wsd, today))
    return cache[org_id]


def _has_children(db: Session, row_id: int) -> bool:
    return (
        db.execute(select(Row.id).where(Row.parent_row_id == row_id).limit(1)).first()
        is not None
    )


def allocate(total: Decimal, weights: dict[date, Decimal]) -> dict[date, Decimal]:
    """`total` を重みの比で 0.01 単位に配る。端数は重みの一番大きい週へ寄せ、
    合計は必ず `total` に一致させる。"""
    keys = sorted(weights)
    wsum = sum(weights.values(), _ZERO)
    if not keys or total <= 0:
        return {}
    if wsum <= 0:
        weights = {k: Decimal(1) for k in keys}
        wsum = Decimal(len(keys))
    out = {k: (total * weights[k] / wsum).quantize(_CENT, rounding=ROUND_HALF_UP) for k in keys}
    diff = total - sum(out.values(), _ZERO)
    if diff:
        big = max(keys, key=lambda k: (weights[k], -keys.index(k)))
        out[big] += diff
    return out


def _month_key(closing: Closing, d: date) -> tuple[int, int]:
    return closing.period_of(d)


def unallocated_targets(
    *,
    estimate: dict[date, Decimal],
    own_planned: dict[date, Decimal],
    child_planned: dict[date, Decimal],
    closing: Closing,
    cur_week: date,
    breakdown_until: date | None,
) -> dict[date, Decimal | None]:
    """今週以降の各週に、親の行が持つべき予定（＝未割当の取り分）を返す。

    純粋関数（DB を触らない）— テストはここを直接たたく。
    """
    weeks = set(estimate) | set(own_planned) | set(child_planned)
    by_month: dict[tuple[int, int], list[date]] = defaultdict(list)
    for w in weeks:
        by_month[_month_key(closing, w)].append(w)
    confirmed_to = (
        (breakdown_until.year, breakdown_until.month) if breakdown_until is not None else None
    )
    out: dict[date, Decimal | None] = {}
    for mk, ws in by_month.items():
        future = sorted(w for w in ws if w >= cur_week)
        if not future:
            continue
        for w in future:
            out[w] = None
        if confirmed_to is not None and mk <= confirmed_to:
            continue
        est_total = sum((estimate.get(w, _ZERO) for w in ws), _ZERO)
        if est_total <= 0:
            continue
        kids_total = sum((child_planned.get(w, _ZERO) for w in ws), _ZERO)
        frozen = sum((own_planned.get(w, _ZERO) for w in ws if w < cur_week), _ZERO)
        remaining = est_total - kids_total - frozen
        if remaining <= 0:
            continue
        # 重み: 見積と子の予定の差（不足分）→ 見積 → 営業日数 → 均等。
        gaps = {
            w: max(_ZERO, estimate.get(w, _ZERO) - child_planned.get(w, _ZERO)) for w in future
        }
        weights = gaps
        if sum(weights.values(), _ZERO) <= 0:
            weights = {w: estimate.get(w, _ZERO) for w in future}
        if sum(weights.values(), _ZERO) <= 0:
            weights = {
                w: Decimal(week_business_days(w, closing.holidays)) for w in future
            }
        for w, v in allocate(remaining, weights).items():
            out[w] = v if v > 0 else None
    return out


def _recompute_one(db: Session, parent: Row, ctx: _OrgCtx) -> None:
    child_ids = list(
        db.execute(select(Row.id).where(Row.parent_row_id == parent.id)).scalars()
    )
    entries = {
        e.week_start: e
        for e in db.execute(
            select(EffortEntry).where(EffortEntry.row_id == parent.id)
        ).scalars()
    }
    if not child_ids:
        # 子がいなくなった親は普通の行に戻る: 見積をそのまま予定に戻す（今週以降）。
        for w, e in entries.items():
            if w >= ctx.cur_week and e.estimate_hours is not None:
                if _d(e.planned_hours) != _d(e.estimate_hours):
                    e.planned_hours = e.estimate_hours
                    e.version = (e.version or 0) + 1
        return
    child_planned: dict[date, Decimal] = {
        w: _d(s)
        for w, s in db.execute(
            select(EffortEntry.week_start, func.sum(EffortEntry.planned_hours))
            .where(EffortEntry.row_id.in_(child_ids))
            .group_by(EffortEntry.week_start)
        ).all()
        if s is not None
    }
    targets = unallocated_targets(
        estimate={w: _d(e.estimate_hours) for w, e in entries.items() if e.estimate_hours is not None},
        own_planned={w: _d(e.planned_hours) for w, e in entries.items() if e.planned_hours is not None},
        child_planned=child_planned,
        closing=ctx.closing,
        cur_week=ctx.cur_week,
        breakdown_until=parent.breakdown_until,
    )
    for w, new in targets.items():
        e = entries.get(w)
        if e is None:
            if new is None:
                continue
            db.add(EffortEntry(row_id=parent.id, week_start=w, planned_hours=new, version=1))
            continue
        if e.planned_hours is None and new is None:
            continue
        if e.planned_hours is not None and new is not None and _d(e.planned_hours) == new:
            continue
        e.planned_hours = new
        e.version = (e.version or 0) + 1


def recompute_parents(
    db: Session, parent_ids: Iterable[int | None], *, today: date | None = None
) -> None:
    """親の未割当（＝親の行の予定）を計算し直す。commit はしない。

    書き込みは値が変わる週だけ（何度呼んでも2回目以降は何も書かない）。子が
    いない親は「普通の行に戻った」とみなし、見積を予定へ戻す。
    """
    db.flush()
    cache: dict[int, _OrgCtx] = {}
    for pid in {int(p) for p in parent_ids if p is not None}:
        parent = db.get(Row, pid)
        if parent is None or parent.parent_row_id is not None:
            continue
        _recompute_one(db, parent, _ctx_for(db, parent, cache, today))
    db.flush()


def before_first_child(db: Session, parent: Row) -> None:
    """子がまだいない親に子を足す直前に呼ぶ。親に入っていた予定を見積として
    控える（＝親で先に決めた数字が、子を作っても動かない）。commit はしない。"""
    if _has_children(db, parent.id):
        return
    for e in db.execute(select(EffortEntry).where(EffortEntry.row_id == parent.id)).scalars():
        if _d(e.estimate_hours) != _d(e.planned_hours) or (
            e.estimate_hours is None) != (e.planned_hours is None):
            e.estimate_hours = e.planned_hours
            e.version = (e.version or 0) + 1


def recompute_all_in_org(db: Session, org_id: int) -> None:
    """締め日・休日・週の始まりが変わったとき用: 組織の全親を計算し直す。"""
    parent_ids = db.execute(
        select(Row.parent_row_id)
        .join(Sheet, Sheet.id == Row.sheet_id)
        .where(Sheet.org_id == org_id, Row.parent_row_id.is_not(None))
        .distinct()
    ).scalars()
    recompute_parents(db, list(parent_ids))
