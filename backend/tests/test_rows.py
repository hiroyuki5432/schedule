"""Rows: auto-numbering + optimistic locking (the concurrent-edit safety net)."""
from __future__ import annotations

from tests.conftest import make_row, make_sheet


def test_create_row_autonumbers(auth_client):
    sid = make_sheet(auth_client)
    r1 = make_row(auth_client, sid)
    r2 = make_row(auth_client, sid)
    # Each new row gets a distinct key and version starts at 1.
    assert r1["key_value"] != r2["key_value"]
    assert r1["version"] == 1


def test_update_with_correct_version_succeeds(auth_client):
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    r = auth_client.patch(
        f"/api/rows/{row['id']}",
        json={"data": {"x": "1"}, "version": row["version"]},
    )
    assert r.status_code == 200, r.text
    assert r.json()["version"] == row["version"] + 1
    assert r.json()["data"]["x"] == "1"


def test_stale_version_conflicts(auth_client):
    sid = make_sheet(auth_client)
    row = make_row(auth_client, sid)
    # First edit bumps the version to 2.
    auth_client.patch(
        f"/api/rows/{row['id']}",
        json={"data": {"x": "1"}, "version": row["version"]},
    )
    # A second edit using the STALE original version must be rejected with 409
    # and return the current record so the client can refresh.
    r = auth_client.patch(
        f"/api/rows/{row['id']}",
        json={"data": {"x": "2"}, "version": row["version"]},
    )
    assert r.status_code == 409, r.text
    body = r.json()
    assert "current" in body
    assert body["current"]["version"] == 2
    # The losing edit did not take effect.
    assert body["current"]["data"].get("x") == "1"


# --------------------------------------------------------------------------- #
# まとめて削除（要望: まとめて選択して削除）
# --------------------------------------------------------------------------- #
def test_bulk_delete_removes_every_selected_row(auth_client):
    sheet_id = make_sheet(auth_client)
    ids = [make_row(auth_client, sheet_id)["id"] for _ in range(4)]

    r = auth_client.post("/api/rows/bulk-delete", json={"ids": ids[:3]})
    assert r.status_code == 200, r.text
    assert r.json()["deleted"] == 3
    # 消したものはゴミ箱に入る（元に戻せる）。
    assert r.json()["trash_id"] is not None

    left = auth_client.get(f"/api/sheets/{sheet_id}/rows").json()
    assert [row["id"] for row in left] == [ids[3]]


def test_bulk_delete_counts_children_taken_with_their_parent(auth_client):
    sheet_id = make_sheet(auth_client)
    parent = make_row(auth_client, sheet_id)
    for _ in range(2):
        c = auth_client.post(f"/api/rows/{parent['id']}/children", json={"data": {}})
        assert c.status_code == 201, c.text

    r = auth_client.post("/api/rows/bulk-delete", json={"ids": [parent["id"]]})
    assert r.json()["deleted"] == 3  # 親1 + 子2
    assert auth_client.get(f"/api/sheets/{sheet_id}/rows").json() == []


def test_bulk_delete_is_all_or_nothing_across_sheets(auth_client, client, org_admin):
    """他組織の行IDを混ぜても、こちらの行まで巻き添えで消えない。"""
    sheet_id = make_sheet(auth_client)
    mine = make_row(auth_client, sheet_id)["id"]

    r = auth_client.post("/api/rows/bulk-delete", json={"ids": [mine, 999999]})
    assert r.status_code == 404
    # 1件も消えていない。
    left = auth_client.get(f"/api/sheets/{sheet_id}/rows").json()
    assert [row["id"] for row in left] == [mine]


def test_bulk_delete_of_nothing_is_a_no_op(auth_client):
    assert auth_client.post("/api/rows/bulk-delete", json={"ids": []}).json()["deleted"] == 0


def test_bulk_delete_is_recorded_in_the_sheet_history(auth_client):
    sheet_id = make_sheet(auth_client)
    ids = [make_row(auth_client, sheet_id)["id"] for _ in range(2)]
    auth_client.post("/api/rows/bulk-delete", json={"ids": ids})

    events = auth_client.get(f"/api/sheets/{sheet_id}/history").json()
    deletes = [e for e in events if e["kind"] == "delete"]
    assert len(deletes) == 2


# ---------------------------------------------------------------------------
# 子タスクを作るとき、親の値を引き継ぐ（列の設定 inherit_to_child）
# ---------------------------------------------------------------------------
def _add_col(client, sheet_id, name, type_, config=None):
    r = client.post(
        f"/api/sheets/{sheet_id}/columns",
        json={"name": name, "type": type_, "config": config or {}},
    )
    assert r.status_code in (200, 201), r.text
    return str(r.json()["id"])


def test_child_inherits_only_columns_marked_to_inherit(auth_client):
    sid = make_sheet(auth_client)
    keep = _add_col(auth_client, sid, "案件", "text", {"inherit_to_child": True})
    skip = _add_col(auth_client, sid, "メモ", "text")
    parent = make_row(auth_client, sid, {keep: "A社", skip: "親だけのメモ"})

    child = auth_client.post(f"/api/rows/{parent['id']}/children", json={}).json()
    assert child["data"].get(keep) == "A社"
    assert skip not in child["data"]


def test_explicit_value_beats_inherited_and_empty_parent_value_is_not_copied(auth_client):
    sid = make_sheet(auth_client)
    a = _add_col(auth_client, sid, "案件", "text", {"inherit_to_child": True})
    b = _add_col(auth_client, sid, "区分", "text", {"inherit_to_child": True})
    parent = make_row(auth_client, sid, {a: "A社", b: ""})

    child = auth_client.post(
        f"/api/rows/{parent['id']}/children", json={"data": {a: "B社"}}
    ).json()
    assert child["data"][a] == "B社"
    assert b not in child["data"]


def test_member_column_still_inherits_by_default(auth_client, org_admin):
    sid = make_sheet(auth_client)
    m = _add_col(auth_client, sid, "担当", "member")
    parent = make_row(auth_client, sid, {m: str(org_admin["admin_id"])})
    child = auth_client.post(f"/api/rows/{parent['id']}/children", json={}).json()
    assert child["data"].get(m) == str(org_admin["admin_id"])
    # 明示的に外せる。
    col = auth_client.get(f"/api/sheets/{sid}/columns").json()
    cid = next(c["id"] for c in col if str(c["id"]) == m)
    r = auth_client.patch(f"/api/columns/{cid}", json={"config": {"inherit_to_child": False}})
    assert r.status_code == 200, r.text
    child2 = auth_client.post(f"/api/rows/{parent['id']}/children", json={}).json()
    assert m not in child2["data"]


def test_inserting_next_to_a_child_inherits_the_same_way(auth_client):
    """入口が違っても結果は同じ（子の前後への挿入も、親の値を引き継ぐ）。"""
    sid = make_sheet(auth_client)
    keep = _add_col(auth_client, sid, "案件", "text", {"inherit_to_child": True})
    parent = make_row(auth_client, sid, {keep: "A社"})
    child = auth_client.post(f"/api/rows/{parent['id']}/children", json={}).json()
    r = auth_client.post(
        f"/api/sheets/{sid}/rows", json={"data": {}, "insert_after_id": child["id"]}
    )
    assert r.status_code == 201, r.text
    assert r.json()["parent_row_id"] == parent["id"]
    assert r.json()["data"].get(keep) == "A社"


def test_status_and_key_columns_are_never_inherited(auth_client):
    sid = make_sheet(auth_client)
    parent = make_row(auth_client, sid, {})
    child = auth_client.post(f"/api/rows/{parent['id']}/children", json={}).json()
    assert child["key_value"] != parent["key_value"]


# ---------------------------------------------------------------------------
# ドラッグでの並べ替え（POST /api/rows/{id}/move）
# ---------------------------------------------------------------------------
def _order(client, sid):
    """画面と同じ並び（親の直後に子）。GET の並び順がそのまま画面の並び。"""
    return [r["id"] for r in client.get(f"/api/sheets/{sid}/rows").json()]


def test_move_top_level_row_takes_its_children_along(auth_client):
    sid = make_sheet(auth_client)
    a = make_row(auth_client, sid)["id"]
    b = make_row(auth_client, sid)["id"]
    c = make_row(auth_client, sid)["id"]
    a1 = auth_client.post(f"/api/rows/{a}/children", json={}).json()["id"]
    a2 = auth_client.post(f"/api/rows/{a}/children", json={}).json()["id"]

    r = auth_client.post(f"/api/rows/{a}/move", json={"after_id": c})
    assert r.status_code == 200, r.text
    got = _order(auth_client, sid)
    # a は子ごと c の後ろへ。b, c の順は変わらない。
    assert [i for i in got if i in (b, c)] == [b, c]
    assert got.index(a) < got.index(a1) < got.index(a2)
    assert got.index(c) < got.index(a)
    assert got.index(a2) - got.index(a) == 2  # 子は親の直後にまとまっている


def test_move_before_and_the_child_order_among_siblings(auth_client):
    sid = make_sheet(auth_client)
    a = make_row(auth_client, sid)["id"]
    b = make_row(auth_client, sid)["id"]
    assert auth_client.post(f"/api/rows/{b}/move", json={"before_id": a}).status_code == 200
    assert _order(auth_client, sid) == [b, a]

    c1 = auth_client.post(f"/api/rows/{a}/children", json={}).json()["id"]
    c2 = auth_client.post(f"/api/rows/{a}/children", json={}).json()["id"]
    assert auth_client.post(f"/api/rows/{c2}/move", json={"before_id": c1}).status_code == 200
    got = _order(auth_client, sid)
    assert got.index(c2) < got.index(c1)
    assert got.index(a) < got.index(c2)


def test_a_child_cannot_move_under_another_parent_and_content_is_untouched(auth_client):
    sid = make_sheet(auth_client)
    a = make_row(auth_client, sid)["id"]
    b = make_row(auth_client, sid)["id"]
    c1 = auth_client.post(f"/api/rows/{a}/children", json={}).json()
    before = auth_client.get(f"/api/sheets/{sid}/rows").json()

    r = auth_client.post(f"/api/rows/{c1['id']}/move", json={"after_id": b})
    assert r.status_code == 400
    r = auth_client.post(f"/api/rows/{a}/move", json={"before_id": c1["id"]})
    assert r.status_code == 400  # 自分の子の位置へは動かせない
    r = auth_client.post(f"/api/rows/{a}/move", json={})
    assert r.status_code == 400
    assert auth_client.get(f"/api/sheets/{sid}/rows").json() == before

    # 並べ替えは行の内容・バージョンを変えない。
    auth_client.post(f"/api/rows/{b}/move", json={"before_id": a})
    after = {r["id"]: r for r in auth_client.get(f"/api/sheets/{sid}/rows").json()}
    for r in before:
        assert after[r["id"]]["version"] == r["version"]
        assert after[r["id"]]["data"] == r["data"]
