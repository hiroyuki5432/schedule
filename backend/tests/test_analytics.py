"""分析（自由分析）: 日報の集計元データと、ビューの保存.

ここで守るもの:
- 集計元の合計が日報そのものの合計と一致する（入口が違っても数字がそろう）。
- タスクに結びつかない日報も消さずに返す（消すと他の画面と合計が合わなくなる）。
- 期間の外・他の組織の日報は混ざらない。
- ビューは「自分の」と「共有された」だけが見え、上書き・削除は作った人と管理者だけ。
- ビューはバックアップ → 復元で戻る。
"""
from __future__ import annotations

from fastapi.testclient import TestClient

from app import models
from app.main import app
from app.security import hash_password

from .conftest import make_row, make_sheet


def _log(client, d: str, hours: float, row_id=None, cat1=None, cat2=None):
    body = {"work_date": d, "hours": hours, "cat1": cat1, "cat2": cat2}
    if row_id is not None:
        body["row_id"] = row_id
    r = client.post("/api/worklog", json=body)
    assert r.status_code == 201, r.text


def _member(db, org_id: int, email: str = "m@t.local") -> TestClient:
    u = models.User(
        org_id=org_id, email=email, name="Member", role="member",
        worklog_required=True, password_hash=hash_password("pw123456"),
    )
    db.add(u)
    db.commit()
    c = TestClient(app)
    r = c.post("/api/auth/login", json={"email": email, "password": "pw123456"})
    assert r.status_code == 200, r.text
    return c


def test_facts_sum_matches_worklog_and_keep_untasked_hours(auth_client):
    sid = make_sheet(auth_client, "開発")
    row = make_row(auth_client, sid)
    _log(auth_client, "2026-11-02", 3, row["id"], "開発", "作成")
    _log(auth_client, "2026-11-02", 1.5, row["id"], "開発", "作成")  # 同じ軸 → 1行にまとまる
    _log(auth_client, "2026-11-03", 2, None, "会議", "定例")  # タスクなし
    _log(auth_client, "2026-12-01", 8, row["id"], "開発", "作成")  # 期間外

    r = auth_client.get("/api/analytics/worklog?from=2026-11-01&to=2026-11-30")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["from"] == "2026-11-01"
    assert body["category_levels"] == ["大分類", "中分類"]
    facts = body["facts"]
    assert sum(f["hours"] for f in facts) == 6.5
    assert sum(f["count"] for f in facts) == 3
    merged = [f for f in facts if f["row_id"] == row["id"]]
    assert len(merged) == 1 and merged[0]["hours"] == 4.5 and merged[0]["count"] == 2
    untasked = [f for f in facts if f["row_id"] is None]
    assert untasked and untasked[0]["cat1"] == "会議"
    # 日報が付いたタスクは、どのシートの行か・表示名つきで返る
    tasks = {t["id"]: t for t in body["tasks"]}
    assert tasks[row["id"]]["sheet_id"] == sid
    assert tasks[row["id"]]["label"]


def test_parent_task_is_returned_even_without_its_own_logs(auth_client):
    sid = make_sheet(auth_client)
    parent = make_row(auth_client, sid)
    r = auth_client.post(f"/api/rows/{parent['id']}/children", json={})
    assert r.status_code in (200, 201), r.text
    child = r.json()
    _log(auth_client, "2026-11-02", 2, child["id"], "開発", "作成")

    body = auth_client.get("/api/analytics/worklog?from=2026-11-01&to=2026-11-30").json()
    tasks = {t["id"]: t for t in body["tasks"]}
    assert tasks[child["id"]]["parent_row_id"] == parent["id"]
    assert parent["id"] in tasks  # 親の名前で束ねられるように


def test_range_is_validated(auth_client):
    assert auth_client.get("/api/analytics/worklog?from=2026-12-01&to=2026-11-01").status_code == 400
    assert auth_client.get("/api/analytics/worklog?from=2020-01-01&to=2026-11-01").status_code == 400


def test_other_orgs_logs_are_not_mixed_in(auth_client, db):
    _log(auth_client, "2026-11-02", 3, None, "会議", "定例")
    other = models.Organization(name="O", slug="o", settings={})
    db.add(other)
    db.flush()
    db.add(models.WorkLog(org_id=other.id, user_id=None, work_date=__import__("datetime").date(2026, 11, 2), hours=99))
    db.commit()
    facts = auth_client.get("/api/analytics/worklog?from=2026-11-01&to=2026-11-30").json()["facts"]
    assert sum(f["hours"] for f in facts) == 3


def test_views_visibility_and_edit_rights(auth_client, db):
    org_id = auth_client.org_admin["org_id"]  # type: ignore[attr-defined]
    cfg = {"rows": ["member"], "period": {"kind": "recent", "weeks": 12}}
    r = auth_client.post("/api/analytics/views", json={"name": "共有の見方", "shared": True, "config": cfg})
    assert r.status_code == 201, r.text
    shared = r.json()
    assert shared["can_edit"] and shared["owner_name"] == "Admin"
    r = auth_client.post("/api/analytics/views", json={"name": "管理者だけ", "shared": False, "config": cfg})
    private = r.json()

    member = _member(db, org_id)
    names = [v["name"] for v in member.get("/api/analytics/views").json()]
    assert names == ["共有の見方"]  # 他人の非共有ビューは見えない
    seen = member.get("/api/analytics/views").json()[0]
    assert seen["can_edit"] is False
    assert member.put(f"/api/analytics/views/{shared['id']}", json={"name": "x", "config": {}}).status_code == 403
    assert member.delete(f"/api/analytics/views/{shared['id']}").status_code == 403
    assert member.delete(f"/api/analytics/views/{private['id']}").status_code == 404

    # メンバーが自分で作ったものは、管理者も直せる
    mine = member.post("/api/analytics/views", json={"name": "自分用", "config": cfg}).json()
    assert member.put(f"/api/analytics/views/{mine['id']}", json={"name": "自分用2", "config": cfg}).json()["name"] == "自分用2"
    assert auth_client.get("/api/analytics/views").json()  # 管理者からは非共有の他人ビューは見えない
    assert all(v["name"] != "自分用2" for v in auth_client.get("/api/analytics/views").json())


def test_view_name_is_required(auth_client):
    r = auth_client.post("/api/analytics/views", json={"name": "  ", "config": {}})
    assert r.status_code == 400


def test_views_survive_backup_and_restore(auth_client):
    auth_client.post("/api/analytics/views", json={"name": "月次", "shared": True, "config": {"rows": ["c1"]}})
    r = auth_client.post("/api/backups", json={"label": "t"})
    assert r.status_code in (200, 201), r.text
    backup_id = r.json()["id"]
    v = auth_client.get("/api/analytics/views").json()[0]
    auth_client.delete(f"/api/analytics/views/{v['id']}")
    assert auth_client.get("/api/analytics/views").json() == []

    r = auth_client.post(f"/api/backups/{backup_id}/restore")
    assert r.status_code == 200, r.text
    back = auth_client.get("/api/analytics/views").json()
    assert [x["name"] for x in back] == ["月次"] and back[0]["config"] == {"rows": ["c1"]}


def test_outcome_data_returns_snapshots_and_relevant_events(auth_client):
    sid = make_sheet(auth_client)
    col = auth_client.post(
        f"/api/sheets/{sid}/columns", json={"name": "状態", "type": "status"}
    ).json()
    other = auth_client.post(f"/api/sheets/{sid}/columns", json={"name": "メモ", "type": "text"}).json()
    row = make_row(auth_client, sid)
    auth_client.put(
        f"/api/rows/{row['id']}/effort/2026-11-02", json={"planned_hours": 8}
    )
    auth_client.get(f"/api/sheets/{sid}")  # 今週の記録ができる
    row = auth_client.get(f"/api/sheets/{sid}").json()["rows"][0]
    r = auth_client.patch(
        f"/api/rows/{row['id']}",
        json={"data": {str(col["id"]): "完了", str(other["id"]): "x"}, "version": row["version"]},
    )
    assert r.status_code == 200, r.text

    body = auth_client.get(f"/api/analytics/sheets/{sid}/outcomes").json()
    labels = [e["field_label"] for e in body["events"]]
    assert "状態" in labels
    assert "メモ" not in labels  # 関係ない変更は返さない
    assert any(x.startswith("予定工数 ") for x in labels)
    assert body["snapshots"] and body["snapshots"][-1]["rows"][0]["id"] == row["id"]


def test_actions_are_shared_and_only_owner_or_admin_can_delete(auth_client, db):
    org_id = auth_client.org_admin["org_id"]  # type: ignore[attr-defined]
    member = _member(db, org_id)
    a = auth_client.post(
        "/api/analytics/actions",
        json={"started_on": "2026-11-16", "title": "定例を週1に", "metric": {"kind": "share", "value": "会議"}},
    )
    assert a.status_code == 201, a.text
    aid = a.json()["id"]
    assert [x["title"] for x in member.get("/api/analytics/actions").json()] == ["定例を週1に"]
    assert member.delete(f"/api/analytics/actions/{aid}").status_code == 403
    assert auth_client.post("/api/analytics/actions", json={"started_on": "2026-11-16", "title": " "}).status_code == 400
    assert auth_client.delete(f"/api/analytics/actions/{aid}").status_code == 204
