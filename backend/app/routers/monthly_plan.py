"""月次計画の API。GET は何も書き込まない（書くと全画面の再読み込みが走る）。"""
from __future__ import annotations

import re
from uuid import uuid4

from fastapi import APIRouter, Depends, Form, HTTPException, Query, UploadFile, status
from sqlalchemy.orm import Session

from app import history_service, monthly_plan, sashizu_import, std_hours
from app.db import get_db
from app.models import Column, Organization, User
from app.schemas import (
    MonthlyPlanOut,
    MonthlyPlanSettingsOut,
    MonthlyPlanSettingsSave,
    SashizuApply,
    SashizuPreviewOut,
    StdHoursOut,
    StdHoursSave,
)
from app.routers.excel import _SWATCHES
from app.security import current_user, require_admin
from app.xlsx_import import upload_bytes

router = APIRouter(prefix="/api/monthly-plan", tags=["monthly-plan"])

PERIOD_RE = re.compile(r"^(20\d\d)-(0[1-9]|1[0-2])$")


def _bad(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_400_BAD_REQUEST, detail=detail)


def _period(period: str) -> tuple[int, int]:
    m = PERIOD_RE.match(period)
    if not m:
        raise _bad("月の指定は YYYY-MM の形にしてください")
    return int(m.group(1)), int(m.group(2))


def _settings_out(db: Session, org: Organization) -> dict:
    conf = monthly_plan.resolve_settings(db, org)
    sheets = []
    for s in monthly_plan.candidate_sheets(db, org.id):
        columns = []
        for c in monthly_plan.sheet_columns(db, s.id):
            if c.type not in ("dropdown", "member"):
                continue
            item = {"id": c.id, "name": c.name, "type": c.type, "options": [],
                    "redundant_children": 0}
            if c.type == "dropdown":
                item["options"] = [
                    {
                        "value": str(o.get("value")),
                        "label": o.get("label") or "",
                        "invalid": bool(o.get("invalid")),
                    }
                    for o in (c.config or {}).get("options", [])
                    if isinstance(o, dict) and o.get("value")
                ]
                if c.id == conf["sashizu_column_id"]:
                    item["redundant_children"] = len(
                        monthly_plan.redundant_children(db, s.id, c.id)
                    )
            columns.append(item)
        sheets.append({"id": s.id, "name": s.name, "columns": columns})
    return {**conf, "sheets": sheets}


@router.get("", response_model=MonthlyPlanOut)
def get_monthly_plan(
    period: str | None = Query(None),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    org = db.get(Organization, user.org_id)
    year, month = _period(period) if period else monthly_plan.current_period(org)
    return monthly_plan.build(db, org, year, month)


def _act(action, db: Session, user: User, period: str):
    """確定・取消・🔒・解除を1回の commit で行い、新しい状態を返す。"""
    year, month = _period(period)
    try:
        action(db, user, year, month)
    except monthly_plan.Refused as e:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, detail=str(e)) from e
    db.commit()
    return monthly_plan.build(db, db.get(Organization, user.org_id), year, month)


@router.post("/{period}/confirm", response_model=MonthlyPlanOut)
def confirm(period: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return _act(monthly_plan.confirm, db, user, period)


@router.delete("/{period}/confirm", response_model=MonthlyPlanOut)
def cancel(period: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    return _act(monthly_plan.cancel, db, user, period)


@router.post("/{period}/lock", response_model=MonthlyPlanOut)
def lock(period: str, user: User = Depends(require_admin), db: Session = Depends(get_db)):
    return _act(monthly_plan.lock_month, db, user, period)


@router.delete("/{period}/lock", response_model=MonthlyPlanOut)
def unlock(period: str, user: User = Depends(require_admin), db: Session = Depends(get_db)):
    return _act(monthly_plan.unlock_month, db, user, period)


@router.get("/settings", response_model=MonthlyPlanSettingsOut)
def get_settings(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return _settings_out(db, db.get(Organization, user.org_id))


@router.put("/settings", response_model=MonthlyPlanSettingsOut)
def save_settings(
    payload: MonthlyPlanSettingsSave,
    user: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    org = db.get(Organization, user.org_id)
    if payload.sheet_id not in [s.id for s in monthly_plan.candidate_sheets(db, org.id)]:
        raise _bad("週次グリッドのあるシートを選んでください")
    cols = {c.id: c for c in monthly_plan.sheet_columns(db, payload.sheet_id)}
    sashizu = cols.get(payload.sashizu_column_id)
    if sashizu is None or sashizu.type != "dropdown":
        raise _bad("指図の列にはプルダウンの列を選んでください")
    assignee = cols.get(payload.assignee_column_id)
    if assignee is None or assignee.type != "member":
        raise _bad("担当の列にはメンバーの列を選んでください")

    meta = {o.value: o for o in payload.options}
    config = dict(sashizu.config or {})
    options = []
    for o in config.get("options", []):
        m = meta.get(str(o.get("value"))) if isinstance(o, dict) else None
        options.append(
            {**o, "label": m.label.strip(), "invalid": m.invalid} if m is not None else o
        )
    config["options"] = options
    # 子は空欄のまま親の指図に従う。コピーする引き継ぎは切る。
    config["inherit_to_child"] = False
    sashizu.config = config

    org.settings = {
        **(org.settings or {}),
        monthly_plan.SETTINGS_KEY: {
            "sheet_id": payload.sheet_id,
            "sashizu_column_id": sashizu.id,
            "assignee_column_id": assignee.id,
        },
    }
    db.commit()
    return _settings_out(db, org)


def _std_merged(org: Organization, payload: StdHoursSave) -> dict:
    if payload.formula.strip():
        try:
            std_hours.evaluate(payload.formula, 20)
        except std_hours.FormulaError as e:
            raise _bad(str(e)) from e
    return std_hours.merged(
        org.settings, payload.fiscal_start_month, payload.fiscal_year,
        payload.formula, payload.days,
    )


@router.get("/std-hours", response_model=StdHoursOut)
def get_std_hours(
    fiscal_year: int | None = Query(None, ge=2000, le=2099),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    org = db.get(Organization, user.org_id)
    return std_hours.table(org.settings, fiscal_year, monthly_plan.today_jst())


@router.post("/std-hours/preview", response_model=StdHoursOut)
def preview_std_hours(
    payload: StdHoursSave,
    user: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    """保存せずに計算だけする（式を読むのはサーバだけ）。"""
    org = db.get(Organization, user.org_id)
    settings = std_hours.merged(
        org.settings, payload.fiscal_start_month, payload.fiscal_year,
        payload.formula, payload.days,
    )
    return std_hours.table(settings, payload.fiscal_year, monthly_plan.today_jst())


@router.put("/std-hours", response_model=StdHoursOut)
def save_std_hours(
    payload: StdHoursSave,
    user: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    org = monthly_plan._serialize(db, user.org_id)
    org.settings = _std_merged(org, payload)
    db.commit()
    return std_hours.table(org.settings, payload.fiscal_year, monthly_plan.today_jst())


def _sashizu_column(db: Session, org: Organization) -> Column:
    conf = monthly_plan.resolve_settings(db, org)
    column = db.get(Column, conf["sashizu_column_id"]) if conf["sashizu_column_id"] else None
    if column is None:
        raise _bad("先に指図の列を選んで保存してください")
    return column


@router.post("/options/preview", response_model=SashizuPreviewOut)
def preview_options(
    file: UploadFile,
    sheet_name: str = Form(default=""),
    header_row: int = Form(default=0),
    code_column: int = Form(default=-1),
    name_column: int = Form(default=-1),
    invalid_column: int = Form(default=-1),
    user: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    """指図の一覧の Excel を読んで、何がどう変わるかを返す（書き込まない）。"""
    column = _sashizu_column(db, db.get(Organization, user.org_id))
    out = sashizu_import.read(
        upload_bytes(file),
        (column.config or {}).get("options", []),
        sheet_name=sheet_name,
        header_row=header_row,
        code_column=code_column,
        name_column=name_column,
        invalid_column=invalid_column,
    )
    return {**out, "column_id": column.id}


@router.post("/options/apply", response_model=MonthlyPlanSettingsOut)
def apply_options(
    payload: SashizuApply,
    user: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    """プレビューで確かめた内容を選択肢に反映する。足すか、名称と無効の印を直すだけで消さない。"""
    org = monthly_plan._serialize(db, user.org_id)
    column = _sashizu_column(db, org)
    if column.id != payload.column_id:
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail="指図の列の設定が変わりました。読み込み直してください"
        )
    wanted = {i.value.strip(): i for i in payload.items if i.value.strip()}
    options = []
    for o in (column.config or {}).get("options", []):
        item = wanted.pop(str(o.get("value")), None) if isinstance(o, dict) else None
        options.append(
            {**o, "label": item.label.strip(), "invalid": item.invalid} if item else o
        )
    for value, item in wanted.items():
        options.append({
            "id": uuid4().hex,
            "value": value,
            "color": _SWATCHES[len(options) % len(_SWATCHES)],
            "label": item.label.strip(),
            "invalid": item.invalid,
        })
    column.config = {**(column.config or {}), "options": options}
    db.commit()
    return _settings_out(db, org)


@router.post("/clear-inherited")
def clear_inherited(user: User = Depends(require_admin), db: Session = Depends(get_db)):
    """指図が親と同じ子タスクの値を空にする（以後は親に従う）。集計は変わらない。"""
    org = db.get(Organization, user.org_id)
    conf = monthly_plan.resolve_settings(db, org)
    if not (conf["sheet_id"] and conf["sashizu_column_id"]):
        raise _bad("先に指図の列を選んで保存してください")
    key = str(conf["sashizu_column_id"])
    rows = monthly_plan.redundant_children(db, conf["sheet_id"], conf["sashizu_column_id"])
    for row in rows:
        data = {k: v for k, v in (row.data or {}).items() if k != key}
        history_service.record_row_update(
            db, user=user, row=row, new_data=data, new_key=None
        )
        row.data = data
        row.version += 1
        row.updated_by = user.id
    db.commit()
    return {"cleared": len(rows)}
