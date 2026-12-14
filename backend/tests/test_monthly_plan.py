"""月次計画（指図 × 人の月度集計）。"""
from __future__ import annotations

import io
from datetime import date

import pytest
from openpyxl import Workbook

from app import backup_service, models, monthly_plan, std_hours

from tests.conftest import make_row, make_sheet


def _column(client, sid, name, ctype, config=None) -> int:
    r = client.post(
        f"/api/sheets/{sid}/columns",
        json={"name": name, "type": ctype, "config": config or {}},
    )
    assert r.status_code in (200, 201), r.text
    return int(r.json()["id"])


def _setup(client, *, offset=0):
    sid = make_sheet(client)
    title = _column(client, sid, "件名", "text")
    who = _column(client, sid, "担当者", "member")
    sashizu = _column(
        client, sid, "指図", "dropdown",
        {"options": [{"id": "a", "value": "XXX"}, {"id": "b", "value": "MUKOU"}],
         "inherit_to_child": True},
    )
    if offset:
        r = client.patch("/api/org", json={"settings": {"closing": {"offset_business_days": offset}}})
        assert r.status_code == 200, r.text
    return sid, title, who, sashizu


def _save(client, sid, who, sashizu):
    members = client.get("/api/monthly-plan/settings").json()
    assert members["sheets"], members
    r = client.put(
        "/api/monthly-plan/settings",
        json={
            "sheet_id": sid,
            "sashizu_column_id": sashizu,
            "assignee_column_id": who,
            "options": [
                {"value": "XXX", "label": "開発"},
                {"value": "MUKOU", "label": "無効工数", "invalid": True},
            ],
        },
    )
    assert r.status_code == 200, r.text
    return r.json()


def _effort(db, row_id, week, hours):
    db.add(models.EffortEntry(row_id=int(row_id), week_start=date.fromisoformat(week),
                              planned_hours=hours))
    db.commit()


def test_not_configured_until_sashizu_column_is_chosen(auth_client):
    sid, _, who, _ = _setup(auth_client)
    body = auth_client.get("/api/monthly-plan?period=2026-12").json()
    assert body["configured"] is False and body["rows"] == []
    conf = auth_client.get("/api/monthly-plan/settings").json()
    # シートと担当は1つしか無いので決まる。指図は自動で決めない。
    assert conf["sheet_id"] == sid and conf["assignee_column_id"] == who
    assert conf["sashizu_column_id"] is None


def test_save_turns_inheritance_off_and_keeps_option_ids(auth_client, db):
    sid, _, who, sashizu = _setup(auth_client)
    _save(auth_client, sid, who, sashizu)
    cfg = db.get(models.Column, sashizu).config
    assert cfg["inherit_to_child"] is False
    assert [o["id"] for o in cfg["options"]] == ["a", "b"]
    assert cfg["options"][1]["invalid"] is True


def test_sums_by_period_member_and_inherited_code(auth_client, db):
    admin = auth_client.org_admin["admin_id"]
    sid, title, who, sashizu = _setup(auth_client, offset=3)
    _save(auth_client, sid, who, sashizu)
    parent = make_row(auth_client, sid, {str(title): "開発A", str(who): admin, str(sashizu): "XXX"})
    child = auth_client.post(
        f"/api/rows/{parent['id']}/children", json={"data": {str(title): "設計"}}
    ).json()
    assert str(sashizu) not in child["data"]
    loose = make_row(auth_client, sid, {str(title): "調査"})
    # 2026年12月度（3稼働日前締め）は 11/26〜12/28。
    _effort(db, child["id"], "2026-11-30", 8)
    _effort(db, child["id"], "2026-12-21", 4)
    _effort(db, child["id"], "2027-01-04", 100)  # 1月度
    _effort(db, loose["id"], "2026-12-07", 5)    # 指図も担当も無い

    body = auth_client.get("/api/monthly-plan?period=2026-12").json()
    assert body["close_date"] == "2026-12-28"
    got = {r["row_id"]: r for r in body["rows"]}
    c = got[int(child["id"])]
    assert (c["hours"], c["code"], c["member_id"], c["parent_name"]) == (12.0, "XXX", admin, "開発A")
    orphan = got[int(loose["id"])]
    assert (orphan["hours"], orphan["code"], orphan["member_id"]) == (5.0, None, None)
    assert sum(r["hours"] for r in body["rows"]) == 17.0
    assert [m["id"] for m in body["members"]] == [admin]


def test_clear_inherited_keeps_the_totals(auth_client, db):
    sid, title, who, sashizu = _setup(auth_client)
    parent = make_row(auth_client, sid, {str(title): "開発A", str(sashizu): "XXX"})
    child = auth_client.post(f"/api/rows/{parent['id']}/children", json={"data": {}}).json()
    assert child["data"][str(sashizu)] == "XXX"  # 引き継ぎでコピーされた
    _effort(db, child["id"], "2026-12-07", 8)
    conf = _save(auth_client, sid, who, sashizu)
    col = next(c for c in conf["sheets"][0]["columns"] if c["id"] == sashizu)
    assert col["redundant_children"] == 1

    assert auth_client.post("/api/monthly-plan/clear-inherited").json() == {"cleared": 1}
    body = auth_client.get("/api/monthly-plan?period=2026-12").json()
    assert [(r["code"], r["hours"]) for r in body["rows"]] == [("XXX", 8.0)]


def test_members_cannot_change_settings(auth_client, db):
    sid, _, who, sashizu = _setup(auth_client)
    user = db.get(models.User, auth_client.org_admin["admin_id"])
    user.role = "member"
    db.commit()
    r = auth_client.put(
        "/api/monthly-plan/settings",
        json={"sheet_id": sid, "sashizu_column_id": sashizu, "assignee_column_id": who},
    )
    assert r.status_code == 403


# ---- 確定と🔒 -------------------------------------------------------------- #
def _today(monkeypatch, iso):
    monkeypatch.setattr(monthly_plan, "today_jst", lambda: date.fromisoformat(iso))


def _ready(client, db, monkeypatch, today="2026-12-13"):
    _today(monkeypatch, today)
    admin = client.org_admin["admin_id"]
    sid, title, who, sashizu = _setup(client)
    _save(client, sid, who, sashizu)
    row = make_row(client, sid, {str(title): "開発A", str(who): admin, str(sashizu): "XXX"})
    _effort(db, row["id"], "2026-12-07", 8)
    return {"sid": sid, "title": title, "who": who, "sashizu": sashizu,
            "row": int(row["id"]), "admin": admin}


def _plan(client):
    return client.get("/api/monthly-plan?period=2026-12").json()


def _set_hours(db, row_id, hours):
    entry = db.query(models.EffortEntry).filter_by(row_id=row_id).one()
    entry.planned_hours = hours
    db.commit()


def _cells(body):
    return [(r["name"], r["plan"], r["hours"], r["code"]) for r in body["rows"]]


CONFIRM = "/api/monthly-plan/2026-12/confirm"
LOCK = "/api/monthly-plan/2026-12/lock"


def test_confirm_keeps_the_plan_and_marks_changes(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    assert _plan(auth_client)["rows"][0]["plan"] is None
    assert auth_client.post(CONFIRM).status_code == 200
    _set_hours(db, s["row"], 20)
    body = _plan(auth_client)
    assert _cells(body) == [("開発A", 8.0, 20.0, "XXX")]
    assert body["members"][0]["status"] == "stale"
    assert body["can_lock"] is False
    assert auth_client.post(LOCK).status_code == 409

    # 締め日までは上書き・取消ができる。
    body = auth_client.post(CONFIRM).json()
    assert _cells(body) == [("開発A", 20.0, 20.0, "XXX")] and body["can_lock"] is True
    body = auth_client.delete(CONFIRM).json()
    assert body["members"][0]["status"] == "draft" and body["rows"][0]["plan"] is None


def test_lock_freezes_plan_and_sashizu(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    auth_client.post(CONFIRM)
    body = auth_client.post(LOCK).json()
    assert body["lock"]["locked_by_name"] == "Admin"
    assert auth_client.post(CONFIRM).status_code == 409
    assert auth_client.delete(CONFIRM).status_code == 409

    # 指図の付け替え・改名・予定の変更をしても、計画と指図は動かない。
    row = db.get(models.Row, s["row"])
    row.data = {**row.data, str(s["sashizu"]): "MUKOU", str(s["title"]): "改名"}
    db.commit()
    _set_hours(db, s["row"], 3)
    body = _plan(auth_client)
    assert _cells(body) == [("開発A", 8.0, 3.0, "XXX")]
    assert [g["code"] for g in body["groups"] if not g["invalid"]] == ["XXX"]

    # 解除すると今の値に戻り、確定は残る。
    body = auth_client.delete(LOCK).json()
    assert _cells(body) == [("改名", 8.0, 3.0, "MUKOU")]
    assert body["members"][0]["status"] == "stale"


def test_deleted_row_stays_in_the_confirmed_plan(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    auth_client.post(CONFIRM)
    assert auth_client.delete(f"/api/rows/{s['row']}").status_code in (200, 204)
    body = _plan(auth_client)
    assert _cells(body) == [("開発A", 8.0, 0.0, "XXX")]
    assert body["members"][0]["status"] == "stale"


def test_deadline_day_and_the_day_after(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch, today="2026-12-31")
    assert auth_client.post(CONFIRM).status_code == 200
    assert auth_client.post(CONFIRM).status_code == 200
    _set_hours(db, s["row"], 12)

    _today(monkeypatch, "2027-01-01")
    assert auth_client.post(CONFIRM).status_code == 409
    assert auth_client.delete(CONFIRM).status_code == 409
    # 確定し直せないので、変わっていても閉じられる。残るのは確定した値。
    body = auth_client.post(LOCK).json()
    assert _cells(body) == [("開発A", 8.0, 12.0, "XXX")]
    assert auth_client.delete(LOCK).status_code == 409


def test_confirm_refuses_rows_without_sashizu(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    other = make_row(auth_client, s["sid"], {str(s["title"]): "調査", str(s["who"]): s["admin"]})
    _effort(db, other["id"], "2026-12-07", 2)
    r = auth_client.post(CONFIRM)
    assert r.status_code == 409 and "調査" in r.json()["detail"]


def test_only_admin_can_lock(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    user = db.get(models.User, s["admin"])
    user.role = "member"
    db.commit()
    assert auth_client.post(CONFIRM).status_code == 200
    assert auth_client.post(LOCK).status_code == 403


def test_backup_restores_confirmations(auth_client, db, monkeypatch):
    _ready(auth_client, db, monkeypatch)
    auth_client.post(CONFIRM)
    auth_client.post(LOCK)
    org_id = auth_client.org_admin["org_id"]
    payload = backup_service.export_org(db, org_id)
    auth_client.delete(LOCK)
    auth_client.delete(CONFIRM)
    backup_service.restore_org(db, org_id, payload)
    db.commit()
    body = _plan(auth_client)
    assert body["lock"] is not None and _cells(body) == [("開発A", 8.0, 8.0, "XXX")]


# ---- 標準稼働時間 ----------------------------------------------------------- #
def _std(client, formula="稼働日 × 8 + 10", days=20, method="put", **extra):
    body = {"fiscal_start_month": 4, "fiscal_year": 2026, "formula": formula,
            "days": {"2026-12": days}, **extra}
    return getattr(client, method)(
        "/api/monthly-plan/std-hours" + ("/preview" if method == "post" else ""), json=body
    )


def test_std_formula_evaluation():
    assert std_hours.evaluate("稼働日 × 8 + 10", 20) == 170
    assert std_hours.evaluate("（稼働日－１）×７．７５", 19) == 139.5
    for bad in ("稼働日 ** 2", "__import__('os')", "日数 * 8", "8h * 稼働日", "1 / 0", "稼働日 - 30", ""):
        with pytest.raises(std_hours.FormulaError):
            std_hours.evaluate(bad, 20)
    assert std_hours.fiscal_year(2027, 3, 4) == 2026
    assert std_hours.months_of(2026, 4)[0] == (2026, 4)
    assert std_hours.months_of(2026, 4)[-1] == (2027, 3)
    assert std_hours.months_of(2026, 1)[-1] == (2026, 12)


def test_std_hours_in_the_plan_and_per_fiscal_year(auth_client, db, monkeypatch):
    _ready(auth_client, db, monkeypatch)
    assert _plan(auth_client)["std"]["hours"] is None
    preview = _std(auth_client, method="post").json()
    assert preview["months"][8]["hours"] == 170
    assert _plan(auth_client)["std"]["hours"] is None  # 試し計算は保存しない

    assert _std(auth_client).status_code == 200
    assert _plan(auth_client)["std"]["hours"] == 170
    # 前の年度の式は引き継がない。
    next_year = auth_client.get("/api/monthly-plan?period=2027-04").json()["std"]
    assert next_year["hours"] is None and "2027年度" in next_year["reason"]
    assert _std(auth_client, formula="稼働日 ** 2").status_code == 400
    assert _plan(auth_client)["std"]["hours"] == 170


def test_std_hours_frozen_by_lock(auth_client, db, monkeypatch):
    _ready(auth_client, db, monkeypatch)
    auth_client.post(CONFIRM)
    _std(auth_client)
    auth_client.post(LOCK)
    _std(auth_client, days=10)
    assert _plan(auth_client)["std"]["hours"] == 170
    auth_client.delete(LOCK)
    assert _plan(auth_client)["std"]["hours"] == 90


def test_std_hours_entered_after_lock_still_appear(auth_client, db, monkeypatch):
    _ready(auth_client, db, monkeypatch)
    auth_client.post(CONFIRM)
    auth_client.post(LOCK)
    _std(auth_client)
    assert _plan(auth_client)["std"]["hours"] == 170


def test_only_admin_saves_std_hours(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    user = db.get(models.User, s["admin"])
    user.role = "member"
    db.commit()
    assert _std(auth_client).status_code == 403


# ---- 指図の一覧の取り込み ---------------------------------------------------- #
def _xlsx(rows, formats=None):
    wb = Workbook()
    ws = wb.active
    ws.title = "指図一覧"
    for row in rows:
        ws.append(row)
    for cell, fmt in (formats or {}).items():
        ws[cell].number_format = fmt
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _preview(client, data, **form):
    return client.post(
        "/api/monthly-plan/options/preview",
        files={"file": ("a.xlsx", data)},
        data={k: str(v) for k, v in form.items()},
    )


def test_import_sashizu_preview_then_apply(auth_client, db, monkeypatch):
    s = _ready(auth_client, db, monkeypatch)
    data = _xlsx(
        [
            ["指図の一覧"],
            ["指図番号", "指図名称", "無効工数"],
            ["XXX", "開発A", None],
            [123, "新規", "○"],
            ["YYY", None, "たぶん"],
            [None, "番号の無い行", None],
            ["DUP", "一", None],
            ["DUP", "二", None],
        ],
        {"A4": "000000"},
    )
    body = _preview(auth_client, data).json()
    assert (body["header_row"], body["code_column"], body["name_column"], body["invalid_column"]) == (2, 1, 2, 3)
    items = {i["value"]: (i["label"], i["invalid"], i["status"]) for i in body["items"]}
    assert items["XXX"] == ("開発A", False, "update")
    assert items["000123"] == ("新規", True, "new")
    assert "DUP" not in items and items["YYY"][1] is False
    assert [x["row"] for x in body["skipped"]] == [5, 6, 8]
    assert "MUKOU" in body["not_in_file"]

    apply = {"column_id": body["column_id"], "items": body["items"]}
    assert auth_client.post("/api/monthly-plan/options/apply", json=apply).status_code == 200
    db.expire_all()
    options = db.get(models.Column, s["sashizu"]).config["options"]
    by_value = {o["value"]: o for o in options}
    assert by_value["XXX"]["label"] == "開発A" and "MUKOU" in by_value
    assert by_value["000123"]["invalid"] is True and by_value["000123"]["id"]
    again = _preview(auth_client, data).json()
    assert {i["status"] for i in again["items"]} == {"same"}


def test_import_sashizu_without_name_keeps_labels(auth_client, db, monkeypatch):
    _ready(auth_client, db, monkeypatch)
    data = _xlsx([["番号", "名称"], ["MUKOU", "別の名前"]])
    body = _preview(auth_client, data, name_column=0).json()
    assert body["items"][0]["status"] == "same"
    assert _preview(auth_client, b"not excel").status_code == 400
