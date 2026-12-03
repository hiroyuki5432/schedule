"""親タスクの予定 = 子の合計 ＋ 未割当（月単位）— app.effort_rollup。

API のテストは今日より先（2030年）の週を使う。未割当は「今週以降」の週にだけ載るため。
"""
from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import select, text

from app.effort_rollup import allocate, unallocated_targets
from app.models import EffortEntry
from app.periods import Closing
from tests.conftest import make_row, make_sheet

D = Decimal
# 2030年1月の月曜（＝週の始まり）。1/7〜1/28 の4週が1月、2/4 は2月。
J1, J2, J3, J4 = "2030-01-07", "2030-01-14", "2030-01-21", "2030-01-28"
F1 = "2030-02-04"


# ---------------------------------------------------------------------------
# 純粋関数
# ---------------------------------------------------------------------------
def test_allocate_sums_exactly_and_puts_remainder_on_biggest():
    out = allocate(D("10"), {date(2030, 1, 7): D(1), date(2030, 1, 14): D(1), date(2030, 1, 21): D(1)})
    assert sum(out.values()) == D("10")
    assert sorted(out.values()) == [D("3.33"), D("3.33"), D("3.34")]


def _wk(s: str) -> date:
    return date.fromisoformat(s)


def test_unallocated_is_monthly_not_weekly():
    """親 100h を4週に、子が第1週に 40h — 週単位なら超過＋他週に残って 115h に膨らむ。
    月単位なら未割当 60h が残り3週（不足分の比）に載って、月の合計は 100h。"""
    est = {_wk(w): D(25) for w in (J1, J2, J3, J4)}
    t = unallocated_targets(
        estimate=est,
        own_planned={},
        child_planned={_wk(J1): D(40)},
        closing=Closing(),
        cur_week=_wk(J1),
        breakdown_until=None,
    )
    assert t[_wk(J1)] is None
    assert sum(v for v in t.values() if v) == D(60)


def test_no_estimate_means_pure_rollup():
    t = unallocated_targets(
        estimate={},
        own_planned={_wk(J2): D(5)},  # 古い値が残っていても
        child_planned={_wk(J2): D(8)},
        closing=Closing(),
        cur_week=_wk(J1),
        breakdown_until=None,
    )
    assert t == {_wk(J2): None}


def test_confirmed_month_drops_unallocated_but_later_months_keep_it():
    est = {_wk(J1): D(10), _wk(F1): D(10)}
    t = unallocated_targets(
        estimate=est,
        own_planned={},
        child_planned={},
        closing=Closing(),
        cur_week=_wk(J1),
        breakdown_until=date(2030, 1, 1),
    )
    assert t[_wk(J1)] is None
    assert t[_wk(F1)] == D(10)


def test_past_weeks_are_never_rewritten():
    est = {_wk(J1): D(25), _wk(J2): D(25)}
    t = unallocated_targets(
        estimate=est,
        own_planned={_wk(J1): D(25)},  # 過去の週に載っていた分
        child_planned={_wk(J2): D(10)},
        closing=Closing(),
        cur_week=_wk(J2),
        breakdown_until=None,
    )
    assert _wk(J1) not in t  # 過去は触らない
    assert t[_wk(J2)] == D(15)  # 50 − 子10 − 過去25


def test_closing_offset_moves_weeks_between_months():
    # 月末の5稼働日前締め: 2030/1/28(月) は 1月の締め(1/24)の後 → 2月の期間。
    c = Closing(offset_business_days=5)
    assert c.period_of(_wk(J4)) == (2030, 2)
    assert c.period_of(_wk(J3)) == (2030, 1)


def test_holiday_counts_match_front():
    from app.periods import jp_holidays

    counts = {2025: 19, 2026: 18, 2027: 17, 2028: 16, 2029: 19, 2030: 19}
    assert {y: len(jp_holidays(y)) for y in counts} == counts
    assert date(2026, 9, 22) in jp_holidays(2026)  # 国民の休日


# 前提: 同じ値を frontend/src/lib/period.test.ts でも確かめている。
@pytest.mark.parametrize(
    "iso,offset,expected",
    [
        ("2026-12-28", 0, (2026, 12)),
        ("2026-12-28", 3, (2026, 12)),
        ("2026-12-29", 3, (2027, 1)),
        ("2030-01-28", 5, (2030, 2)),
        ("2027-01-01", 0, (2027, 1)),
    ],
)
def test_period_vectors(iso, offset, expected):
    assert Closing(offset_business_days=offset).period_of(_wk(iso)) == expected


# ---------------------------------------------------------------------------
# API を通した流れ
# ---------------------------------------------------------------------------
def _planned(client, sid) -> dict[tuple[int, str], float]:
    return {
        (e["row_id"], e["week_start"]): float(e["planned_hours"] or 0)
        for e in client.get(f"/api/sheets/{sid}/effort").json()
    }


def _total(client, sid, ids, weeks) -> float:
    p = _planned(client, sid)
    return round(sum(p.get((i, w), 0) for i in ids for w in weeks), 2)


def _bulk(client, items):
    r = client.put("/api/effort/bulk", json={"items": items})
    assert r.status_code == 200, r.text


JAN = (J1, J2, J3, J4)


def test_parent_first_then_children_keeps_parent_number(auth_client):
    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    # 親（まだ子なし）に1月 100h。
    _bulk(auth_client, [{"row_id": p["id"], "week_start": w, "planned_hours": 25} for w in JAN])
    a = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    # 子を作っても何も動かない。
    assert _total(auth_client, sid, [p["id"], a["id"]], JAN) == 100
    b = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    ids = [p["id"], a["id"], b["id"]]
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 40}])
    assert _total(auth_client, sid, ids, JAN) == 100
    _bulk(auth_client, [{"row_id": b["id"], "week_start": J2, "planned_hours": 30}])
    assert _total(auth_client, sid, ids, JAN) == 100
    # 入れ間違いを直すと未割当が戻る。
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 50}])
    assert _total(auth_client, sid, ids, JAN) == 100
    # 子の合計が見積を超えたら、そのまま合計が増える（未割当 0）。
    _bulk(auth_client, [{"row_id": b["id"], "week_start": J3, "planned_hours": 50}])
    assert _total(auth_client, sid, ids, JAN) == 130
    assert _total(auth_client, sid, [p["id"]], JAN) == 0


def test_children_only_is_a_plain_sum(auth_client):
    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    a = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 8}])
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 3}])
    assert _total(auth_client, sid, [p["id"], a["id"]], JAN) == 3


def test_estimate_entered_on_parent_with_children(auth_client):
    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    a = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 10}])
    _bulk(auth_client, [{"row_id": p["id"], "week_start": w, "estimate_hours": 20} for w in JAN])
    assert _total(auth_client, sid, [p["id"], a["id"]], JAN) == 80


def test_planned_write_on_parent_with_children_is_refused(auth_client):
    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    auth_client.post(f"/api/rows/{p['id']}/children", json={})
    r = auth_client.put(
        "/api/effort/bulk",
        json={"items": [{"row_id": p["id"], "week_start": J1, "planned_hours": 5}]},
    )
    assert r.status_code == 400
    r = auth_client.put(f"/api/rows/{p['id']}/effort/{J1}", json={"planned_hours": 5})
    assert r.status_code == 400


def test_breakdown_confirm_and_undo(auth_client):
    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    _bulk(auth_client, [{"row_id": p["id"], "week_start": w, "planned_hours": 25} for w in (*JAN, F1)])
    a = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 60}])
    ids = [p["id"], a["id"]]
    r = auth_client.put(f"/api/rows/{p['id']}/breakdown", json={"until": "2030-01-15"})
    assert r.status_code == 200, r.text
    assert r.json()["breakdown_until"] == "2030-01-01"
    assert _total(auth_client, sid, ids, JAN) == 60  # 1月は子の合計だけ
    assert _total(auth_client, sid, ids, (F1,)) == 25  # 2月は見積のまま
    auth_client.put(f"/api/rows/{p['id']}/breakdown", json={"until": None})
    assert _total(auth_client, sid, ids, JAN) == 100
    # 子タスクには設定できない。
    assert auth_client.put(f"/api/rows/{a['id']}/breakdown", json={"until": "2030-01-01"}).status_code == 400


def test_deleting_and_restoring_a_child(auth_client):
    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    _bulk(auth_client, [{"row_id": p["id"], "week_start": w, "planned_hours": 25} for w in JAN])
    a = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    b = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    _bulk(auth_client, [{"row_id": a["id"], "week_start": J1, "planned_hours": 30}])
    ids = [p["id"], a["id"], b["id"]]
    # 子を1つ消しても、親の見積は残る（合計は 100 のまま、未割当が増える）。
    trash = auth_client.delete(f"/api/rows/{a['id']}").json()["trash_id"]
    assert _total(auth_client, sid, ids, JAN) == 100
    r = auth_client.post(f"/api/trash/{trash}/restore")
    assert r.status_code == 200, r.text
    assert _total(auth_client, sid, ids, JAN) == 100
    # 子が全部いなくなったら、親は普通の行に戻り見積がそのまま予定になる。
    auth_client.delete(f"/api/rows/{a['id']}")
    auth_client.delete(f"/api/rows/{b['id']}")
    assert _total(auth_client, sid, [p["id"]], JAN) == 100


# ---------------------------------------------------------------------------
# 移行（0019）: 画面の数字が1つも変わらないこと
# ---------------------------------------------------------------------------
def test_migration_preserves_every_displayed_number(auth_client, db):
    import importlib.util
    from pathlib import Path

    from app import effort_rollup

    sid = make_sheet(auth_client)
    p = make_row(auth_client, sid)
    a = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    b = auth_client.post(f"/api/rows/{p['id']}/children", json={}).json()
    q = make_row(auth_client, sid)  # 親自身の分が無い親（積み上げのまま）
    c = auth_client.post(f"/api/rows/{q['id']}/children", json={}).json()
    _bulk(
        auth_client,
        [
            {"row_id": a["id"], "week_start": J1, "planned_hours": 7},
            {"row_id": b["id"], "week_start": J3, "planned_hours": 4.5},
            {"row_id": a["id"], "week_start": F1, "planned_hours": 2},
            {"row_id": c["id"], "week_start": J2, "planned_hours": 6},
        ],
    )
    # 旧仕様の「親自身の分」を直接書く（いまの API は親への予定を断るので DB で）。
    for w, h in ((J1, 3), (J2, 10.25), (J4, 1)):
        db.execute(
            text(
                "INSERT INTO effort_entries (row_id, week_start, planned_hours, version) "
                "VALUES (:r, :w, :h, 1) ON CONFLICT (row_id, week_start) "
                "DO UPDATE SET planned_hours = :h"
            ),
            {"r": p["id"], "w": w, "h": h},
        )
    db.commit()
    weeks = (*JAN, F1)
    ids = [p["id"], a["id"], b["id"], q["id"], c["id"]]
    before = {(w, pid): _total(auth_client, sid, grp, (w,)) for w in weeks for pid, grp in ((p["id"], ids[:3]), (q["id"], ids[3:]))}

    path = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0019_parent_estimate.py"
    spec = importlib.util.spec_from_file_location("mig0019", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    assert mig.convert_existing(db.connection()) == 1  # p だけ
    db.commit()
    effort_rollup.recompute_parents(db, [p["id"], q["id"]])
    db.commit()

    after = {(w, pid): _total(auth_client, sid, grp, (w,)) for w in weeks for pid, grp in ((p["id"], ids[:3]), (q["id"], ids[3:]))}
    assert after == before
    # q には見積が入っていない（積み上げのまま）。
    assert not db.execute(
        select(EffortEntry).where(EffortEntry.row_id == q["id"], EffortEntry.estimate_hours.is_not(None))
    ).first()
