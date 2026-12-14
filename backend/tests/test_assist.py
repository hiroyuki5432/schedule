"""「AI に相談」。AI の受付は偽物に差し替える（本物の CLI はここでは動かさない）。"""
import time

import pytest
from fastapi.testclient import TestClient

from app import models
from app.config import settings
from app.db import SessionLocal
from app.main import app
from app.routers import assist
from app.security import hash_password

from .conftest import make_row, make_sheet


@pytest.fixture
def ai(monkeypatch):
    """偽の受付。``ai.reply`` を返し、送られた依頼を ``ai.sent`` に残す。"""

    class Fake:
        sent: list = []
        reply = [{"text": "⏳ 調べています…"}, {"answer": "超過はありません"}]
        during = None  # 返事の前に実行する（実行中の状態を調べる）

        def __call__(self, path, body, timeout):
            self.sent.append((path, body))
            if path != "/run":
                return
            if self.during:
                self.during(body)
            yield from self.reply

    fake = Fake()
    fake.sent = []
    monkeypatch.setattr(assist, "call_receiver", fake)
    monkeypatch.setattr(settings, "ASSIST_URL", "http://assist:8200")
    monkeypatch.setattr(settings, "ASSIST_KEY", "k")
    return fake


def ask(client, question="超過している人は?", conversation="c1"):
    return client.post("/api/assist/ask", json={"question": question, "conversation": conversation})


def wait(client, job_id):
    for _ in range(100):
        job = client.get(f"/api/assist/jobs/{job_id}").json()
        if job["status"] != "running":
            return job
        time.sleep(0.05)
    raise AssertionError("終わらない")


def test_disabled_by_default(auth_client):
    assert auth_client.get("/api/assist/status").json() == {"enabled": False}
    assert ask(auth_client).status_code == 404


def test_ask_stores_answer_and_history_goes_to_next_prompt(auth_client, ai):
    first = ask(auth_client)
    assert first.status_code == 201, first.text
    done = wait(auth_client, first.json()["id"])
    assert (done["status"], done["answer"]) == ("done", "超過はありません")
    wait(auth_client, ask(auth_client, "その理由は?").json()["id"])
    prompt = ai.sent[-1][1]["prompt"]
    assert "超過している人は?" in prompt and "超過はありません" in prompt
    assert [j["question"] for j in auth_client.get("/api/assist/jobs").json()] == [
        "超過している人は?", "その理由は?",
    ]


def test_token_reads_only_the_assist_data_and_only_while_running(auth_client, ai):
    sheet = make_sheet(auth_client, "開発")
    seen = {}

    def during(body):
        seen["token"] = body["token"]
        with TestClient(app) as bare:  # cookie を持たない
            head = {"Authorization": f"Bearer {body['token']}"}
            seen["tools"] = bare.get("/api/assist/data/tools", headers=head)
            seen["overview"] = bare.get("/api/assist/data/overview", headers=head)
            seen["sheets"] = bare.get("/api/sheets", headers=head)
            seen["write"] = bare.post("/api/sheets", headers=head, json={"name": "x"})

    ai.during = during
    wait(auth_client, ask(auth_client).json()["id"])
    assert [t["name"] for t in seen["tools"].json()] == [
        "overview", "rows", "effort", "worklog", "monthly_plan",
    ]
    assert f"開発 id={sheet}" in seen["overview"].json()["text"]
    assert seen["sheets"].status_code == 401
    assert seen["write"].status_code == 401
    with TestClient(app) as bare:  # 終わったあとは使えない
        head = {"Authorization": f"Bearer {seen['token']}"}
        assert bare.get("/api/assist/data/overview", headers=head).status_code == 401


def test_jobs_are_private(auth_client, ai, db):
    job_id = ask(auth_client).json()["id"]
    wait(auth_client, job_id)
    org_id = auth_client.org_admin["org_id"]
    db.add(models.User(org_id=org_id, email="b@t.local", name="B", role="admin",
                       password_hash=hash_password("pw123456")))
    db.commit()
    with TestClient(app) as other:
        other.post("/api/auth/login", json={"email": "b@t.local", "password": "pw123456"})
        assert other.get(f"/api/assist/jobs/{job_id}").status_code == 404
        assert other.get("/api/assist/jobs").json() == []


def test_stop_is_not_overwritten_by_a_late_answer(auth_client, ai):
    def during(body):
        with SessionLocal() as db:  # 途中の様子が出ている状態で止める
            db.get(models.AssistJob, body["job"]).answer = "⏳ 調べています…"
            db.commit()
        r = auth_client.post(f"/api/assist/jobs/{body['job']}/stop")
        assert r.json()["status"] == "stopped"

    ai.during = during
    job = wait(auth_client, ask(auth_client).json()["id"])
    time.sleep(0.2)
    job = auth_client.get(f"/api/assist/jobs/{job['id']}").json()
    assert (job["status"], job["answer"]) == ("stopped", "")
    assert ("/stop", {"job": job["id"]}) in ai.sent


def test_receiver_down_is_reported(auth_client, ai, monkeypatch):
    def down(path, body, timeout):
        raise OSError("refused")

    monkeypatch.setattr(assist, "call_receiver", down)
    job = wait(auth_client, ask(auth_client).json()["id"])
    assert job["status"] == "error" and "つながりません" in job["error"]


# ---- 道具の中身 ----------------------------------------------------------- #
@pytest.fixture
def tool(auth_client, db):
    """偽の受付を通さず、道具を直接呼ぶ。"""
    from app import assist_data

    def run(name, **args):
        user = db.get(models.User, auth_client.org_admin["admin_id"])
        db.expire_all()
        return assist_data.call(db, user, name, args)

    return run


def column(client, sheet, name, type_, config=None):
    r = client.post(f"/api/sheets/{sheet}/columns",
                    json={"name": name, "type": type_, "config": config or {}})
    assert r.status_code == 201, r.text
    return str(r.json()["id"])


def task_sheet(client, n=0):
    sheet = make_sheet(client, "開発")
    title = column(client, sheet, "件名", "text")
    owner = column(client, sheet, "担当", "member")
    column(client, sheet, "状態", "status")
    admin = str(client.org_admin["admin_id"])
    rows = [make_row(client, sheet, {title: f"タスク{i}", owner: admin}) for i in range(n)]
    return sheet, rows


def test_rows_resolves_names_and_says_what_it_cannot_read(auth_client, tool):
    task_sheet(auth_client, 2)
    text = tool("rows", sheet="開発")
    assert "担当=Admin" in text and "件名=タスク1" in text
    assert "読めない: 状態" in text and "全2行" in text


def test_rows_summarizes_a_large_sheet_and_pages(auth_client, tool):
    task_sheet(auth_client, 45)
    summary = tool("rows", sheet="開発")
    assert "全45行" in summary and "担当の内訳: Admin=45" in summary and "タスク10" not in summary
    page = tool("rows", sheet="開発", column="担当", value="Admin")
    assert "全45行のうち 1〜40 番目（続きあり: offset=40）" in page
    assert "タスク44" in tool("rows", sheet="開発", column="担当", value="Admin", offset="40")


def test_rows_late_is_filtered_and_counted_by_the_server(auth_client, tool):
    _, rows = task_sheet(auth_client, 3)
    for row, day, done in ((rows[0], "2020-01-06", False), (rows[1], "2020-01-06", True),
                           (rows[2], "2099-01-05", False)):
        r = auth_client.put(f"/api/rows/{row['id']}/milestones", json=[
            {"name": "設計", "boundary_date": day, "color": "#fff", "done": done}])
        assert r.status_code == 200, r.text
    text = tool("rows", sheet="開発", late="yes")
    assert "全1行" in text and "タスク0" in text and "予定日超過" in text
    assert "タスク1" not in text and "タスク2" not in text


def test_effort_totals_by_member_within_the_period(auth_client, tool):
    _, rows = task_sheet(auth_client, 2)
    for row, week, plan, actual in (
        (rows[0], "2026-07-06", 10, 4), (rows[1], "2026-07-13", 5, None),
        (rows[0], "2026-08-03", 100, None),
    ):
        r = auth_client.put(f"/api/rows/{row['id']}/effort/{week}",
                            json={"planned_hours": plan, "actual_hours": actual})
        assert r.status_code == 200, r.text
    text = tool("effort", group_by="member", month_from="2026-07")
    assert "- Admin: 予定 15h / 実績 4h" in text
    assert "合計: 予定 15h / 実績 4h" in text


def test_worklog_totals_and_entries(auth_client, tool):
    _, rows = task_sheet(auth_client, 1)
    r = auth_client.post("/api/worklog", json={
        "work_date": "2026-07-07", "row_id": rows[0]["id"], "hours": 2.5, "memo": "調査\nした"})
    assert r.status_code == 201, r.text
    args = {"from": "2026-07-01", "to": "2026-07-31"}
    assert "- Admin: 2.5h（1件）" in tool("worklog", group_by="person", **args)
    assert "メモ: 調査 した" in tool("worklog", group_by="entries", **args)


def test_monthly_plan_and_bad_arguments(auth_client, tool):
    from app import assist_data

    assert "月次計画 2026-07" in tool("monthly_plan", month="2026-07")
    for name, args in (
        ("rows", {"sheet": "無い"}), ("effort", {"group_by": "x"}),
        ("worklog", {"from": "a", "to": "b", "group_by": "person"}),
        ("overview", {"sql": "1"}), ("rows", {}),
    ):
        with pytest.raises(assist_data.BadRequest):
            tool(name, **args)
