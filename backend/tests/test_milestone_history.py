"""計画通り度の指標の元データ: ◇の変更履歴と、週次スナップショットに残す項目。

◇は PUT のたびに全部作り直されるので id では追えない。名前で突き合わせて
「予定日が 7/10 → 7/24 に動いた」を記録できていることを確かめる。
"""
from __future__ import annotations

from datetime import date

from app import models
from app.snapshot_service import STATE_VERSION, ensure_current_snapshot
from tests.conftest import make_row, make_sheet


def _put(client, row_id: int, items: list[dict]) -> None:
    r = client.put(f"/api/rows/{row_id}/milestones", json=items)
    assert r.status_code == 200, r.text


def _ms_events(client, row_id: int) -> list[dict]:
    events = client.get(f"/api/rows/{row_id}/history").json()
    return [e for e in events if e["field_label"].startswith(("◇", "フェーズ"))]


def test_milestone_slip_is_recorded_with_both_dates(auth_client):
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    _put(auth_client, row["id"], [
        {"name": "設計完了", "kind": "milestone", "boundary_date": "2026-07-10", "order": 0},
    ])
    _put(auth_client, row["id"], [
        {"name": "設計完了", "kind": "milestone", "boundary_date": "2026-07-24", "order": 0},
    ])

    events = _ms_events(auth_client, row["id"])
    slip = [e for e in events if e["field_label"] == "◇ 設計完了 予定日"]
    assert len(slip) == 1
    assert slip[0]["old_value"] == "2026-07-10"
    assert slip[0]["new_value"] == "2026-07-24"
    # 最初の PUT は「追加」として残る（いつ計画に載ったかが分かる）。
    assert any(e["field_label"] == "◇ 設計完了 追加" for e in events)


def test_unchanged_milestones_are_not_recorded_again(auth_client):
    """全置換でも、中身が同じなら何も記録しない（並べ直しで履歴が埋まらない）。"""
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    items = [
        {"name": "開発", "kind": "phase", "boundary_date": "2026-07-01", "order": 0},
        {"name": "出荷", "kind": "milestone", "boundary_date": "2026-08-01", "order": 1},
    ]
    _put(auth_client, row["id"], items)
    before = len(_ms_events(auth_client, row["id"]))
    _put(auth_client, row["id"], items)
    assert len(_ms_events(auth_client, row["id"])) == before


def test_achievement_records_actual_date_and_done(auth_client):
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    base = {"name": "出荷", "kind": "milestone", "boundary_date": "2026-08-01", "order": 0}
    _put(auth_client, row["id"], [base])
    _put(auth_client, row["id"], [{**base, "done": True, "actual_date": "2026-08-05"}])

    by_label = {e["field_label"]: e for e in _ms_events(auth_client, row["id"])}
    assert by_label["◇ 出荷 実績日"]["new_value"] == "2026-08-05"
    assert by_label["◇ 出荷 達成"]["new_value"] == "はい"
    assert "◇ 出荷 予定日" not in by_label


def test_same_name_milestones_are_told_apart_by_position(auth_client):
    """同名の◇が2つあっても、2つ目の移動を1つ目の移動と取り違えない。"""
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    _put(auth_client, row["id"], [
        {"name": "レビュー", "kind": "milestone", "boundary_date": "2026-07-01", "order": 0},
        {"name": "レビュー", "kind": "milestone", "boundary_date": "2026-08-01", "order": 1},
    ])
    _put(auth_client, row["id"], [
        {"name": "レビュー", "kind": "milestone", "boundary_date": "2026-07-01", "order": 0},
        {"name": "レビュー", "kind": "milestone", "boundary_date": "2026-08-15", "order": 1},
    ])
    moved = [e for e in _ms_events(auth_client, row["id"]) if e["field_label"].endswith("予定日")]
    assert [(e["field_label"], e["old_value"], e["new_value"]) for e in moved] == [
        ("◇ レビュー(2) 予定日", "2026-08-01", "2026-08-15")
    ]


def test_removed_milestone_is_recorded(auth_client):
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    _put(auth_client, row["id"], [
        {"name": "出荷", "kind": "milestone", "boundary_date": "2026-08-01", "order": 0},
    ])
    _put(auth_client, row["id"], [])
    labels = [e["field_label"] for e in _ms_events(auth_client, row["id"])]
    assert "◇ 出荷 削除" in labels


# ---- 週次スナップショット ----------------------------------------------------


def test_snapshot_keeps_milestones_estimate_and_structure(db):
    org = models.Organization(name="T", slug="t", settings={"week_start_weekday": 1})
    db.add(org)
    db.flush()
    sheet = models.Sheet(org_id=org.id, name="S", has_week_grid=True)
    db.add(sheet)
    db.flush()
    parent = models.Row(sheet_id=sheet.id, key_value="P", data={})
    db.add(parent)
    db.flush()
    child = models.Row(
        sheet_id=sheet.id, key_value="C", data={}, parent_row_id=parent.id,
        depends_on=[str(parent.id)],
    )
    parent.breakdown_until = date(2026, 7, 1)
    db.add(child)
    db.flush()
    db.add(models.EffortEntry(
        row_id=parent.id, week_start=date(2026, 6, 22), planned_hours=4, estimate_hours=20,
    ))
    db.add(models.RowMilestone(
        row_id=child.id, name="出荷", kind="milestone", boundary_date=date(2026, 8, 1),
        order=0, done=True, actual_date=date(2026, 8, 3),
    ))
    db.commit()

    ensure_current_snapshot(db, sheet, today=date(2026, 6, 24))
    snap = db.query(models.SheetSnapshot).filter_by(sheet_id=sheet.id).one()
    state = snap.state
    assert state["state_version"] == STATE_VERSION
    p = state["rows"][str(parent.id)]
    c = state["rows"][str(child.id)]

    assert p["effort"][0]["estimate_hours"] == 20.0
    assert p["breakdown_until"] == "2026-07-01"
    assert c["parent_row_id"] == parent.id
    assert c["depends_on"] == [str(parent.id)]
    assert c["milestones"] == [{
        "name": "出荷", "kind": "milestone", "order": 0,
        "boundary_date": "2026-08-01", "actual_date": "2026-08-03", "done": True,
    }]
    # ◇の無い行は「空」と記録される（古いスナップショットの「キーが無い＝不明」と区別）。
    assert p["milestones"] == []
