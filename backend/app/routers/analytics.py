"""分析（自由分析）— 日報の集計元データと、保存した「見方」（ビュー）.

集計そのもの（軸で束ねる・掘り下げる・絞り込む）は画面側（``lib/analytics.ts``）で
行う。シートの列の値（ステータス・参照・数式）は画面の関数でしか正しく求まらない
ので、ダッシュボードと同じく「サーバは素の数字を返す、意味づけは画面」にそろえる
（CLAUDE.md §4 原則3: 判定ロジックを2か所に持たない）。

サーバは日報を (人, 日, タスク, 分類) まで先にまとめて返す。日単位にしているのは、
月の切り方（締め日）が週とずれるため（週でまとめると月の境目の週を割れない）。

見える範囲: 日報は「みんなの入力一覧」で組織の全員が読めるので、ここも組織の全員の
日報を返す。個人の数字を本人と管理者だけに絞ると決めたら、ここで絞る（ビューを
共有しても、データを見る権限は渡らない）。
"""
from __future__ import annotations

import json
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.db import get_db
from app.deps import get_sheet_for_user
from app.models import (
    AnalysisAction,
    AnalysisView,
    Column,
    Row,
    RowEvent,
    SheetSnapshot,
    User,
    WorkLog,
)
from app.routers.worklog import _labels_for_rows, category_levels
from app.schemas import (
    ActionOut,
    ActionSave,
    OutcomeData,
    OutcomeEvent,
    OutcomeRow,
    OutcomeSnapshot,
    AnalysisViewOut,
    AnalysisViewSave,
    AnalyticsTask,
    WorklogFact,
    WorklogFacts,
)
from app.security import current_user

router = APIRouter(prefix="/api/analytics", tags=["analytics"])

#: 一度に取れる期間の上限（日）。3年分。これを超える分析は Excel 出力で。
MAX_RANGE_DAYS = 366 * 3
#: ビューの設定の大きさの上限（JSON の文字数）。画面の設定は数KB に収まる。
MAX_CONFIG_CHARS = 64_000


@router.get("/worklog", response_model=WorklogFacts, response_model_by_alias=True)
def worklog_facts(
    from_: date = Query(alias="from"),
    to: date = Query(...),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> WorklogFacts:
    if from_ > to:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="期間の始まりが終わりより後になっています")
    if (to - from_).days > MAX_RANGE_DAYS:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail="一度に分析できる期間は3年までです。期間を短くしてください",
        )

    hours = func.sum(WorkLog.hours)
    stmt = (
        select(
            WorkLog.user_id,
            WorkLog.work_date,
            WorkLog.row_id,
            WorkLog.cat1,
            WorkLog.cat2,
            WorkLog.cat3,
            hours,
            func.count(WorkLog.id),
        )
        .where(WorkLog.org_id == user.org_id, WorkLog.work_date >= from_, WorkLog.work_date <= to)
        .group_by(
            WorkLog.user_id, WorkLog.work_date, WorkLog.row_id, WorkLog.cat1, WorkLog.cat2, WorkLog.cat3
        )
        .order_by(WorkLog.work_date, WorkLog.user_id, WorkLog.row_id)
    )
    facts = [
        WorklogFact(
            user_id=uid, work_date=d, row_id=rid, cat1=c1, cat2=c2, cat3=c3,
            hours=float(h or 0), count=int(n),
        )
        for uid, d, rid, c1, c2, c3, h, n in db.execute(stmt).all()
    ]

    row_ids = {f.row_id for f in facts if f.row_id is not None}
    rows = list(db.execute(select(Row).where(Row.id.in_(row_ids))).scalars()) if row_ids else []
    labels = _labels_for_rows(db, user.org_id, rows)
    # 親タスクも名前で出したいので、日報が直接付いていない親も一緒に返す。
    parent_ids = {r.parent_row_id for r in rows if r.parent_row_id is not None} - row_ids
    parents = (
        list(db.execute(select(Row).where(Row.id.in_(parent_ids))).scalars()) if parent_ids else []
    )
    labels.update(_labels_for_rows(db, user.org_id, parents))
    tasks = [
        AnalyticsTask(
            id=r.id,
            sheet_id=r.sheet_id,
            parent_row_id=r.parent_row_id,
            key_value=r.key_value,
            label=labels.get(r.id) or (r.key_value or f"#{r.id}"),
        )
        for r in [*rows, *parents]
    ]
    return WorklogFacts(
        **{"from": from_},
        to=to,
        category_levels=category_levels(db, user.org_id),
        facts=facts,
        tasks=tasks,
    )


# --------------------------------------------------------------------------- #
# ビュー（見方の保存）
# --------------------------------------------------------------------------- #
def _can_edit(v: AnalysisView, user: User) -> bool:
    return v.owner_id == user.id or user.role == "admin"


def _out(v: AnalysisView, user: User, names: dict[int, str]) -> AnalysisViewOut:
    return AnalysisViewOut(
        id=v.id,
        name=v.name,
        shared=v.shared,
        owner_id=v.owner_id,
        owner_name=names.get(v.owner_id, "") if v.owner_id else "（削除されたメンバー）",
        can_edit=_can_edit(v, user),
        config=v.config or {},
        updated_at=v.updated_at,
    )


def _names(db: Session, org_id: int) -> dict[int, str]:
    return {u.id: u.name for u in db.execute(select(User).where(User.org_id == org_id)).scalars()}


def _visible(db: Session, user: User, view_id: int) -> AnalysisView:
    v = db.get(AnalysisView, view_id)
    if v is None or v.org_id != user.org_id or not (v.shared or v.owner_id == user.id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="ビューが見つかりません")
    return v


def _validate(body: AnalysisViewSave) -> str:
    name = body.name.strip()
    if not name:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="ビューの名前を入れてください")
    if len(name) > 255:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="ビューの名前は255文字までです")
    if len(json.dumps(body.config, ensure_ascii=False)) > MAX_CONFIG_CHARS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="ビューの設定が大きすぎます")
    return name


@router.get("/views", response_model=list[AnalysisViewOut])
def list_views(
    user: User = Depends(current_user), db: Session = Depends(get_db)
) -> list[AnalysisViewOut]:
    """自分のビューと、組織に共有されたビュー。名前順（同名は作った順）。"""
    views = db.execute(
        select(AnalysisView)
        .where(
            AnalysisView.org_id == user.org_id,
            or_(AnalysisView.shared.is_(True), AnalysisView.owner_id == user.id),
        )
        .order_by(AnalysisView.name, AnalysisView.id)
    ).scalars()
    names = _names(db, user.org_id)
    return [_out(v, user, names) for v in views]


@router.post("/views", response_model=AnalysisViewOut, status_code=status.HTTP_201_CREATED)
def create_view(
    body: AnalysisViewSave,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> AnalysisViewOut:
    name = _validate(body)
    v = AnalysisView(org_id=user.org_id, owner_id=user.id, name=name, shared=body.shared, config=body.config)
    db.add(v)
    db.commit()
    db.refresh(v)
    return _out(v, user, _names(db, user.org_id))


@router.put("/views/{view_id}", response_model=AnalysisViewOut)
def update_view(
    view_id: int,
    body: AnalysisViewSave,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> AnalysisViewOut:
    v = _visible(db, user, view_id)
    if not _can_edit(v, user):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            detail="他の人が作ったビューは上書きできません。名前を付けて保存してください",
        )
    v.name = _validate(body)
    v.shared = body.shared
    v.config = body.config
    db.commit()
    db.refresh(v)
    return _out(v, user, _names(db, user.org_id))


@router.delete("/views/{view_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_view(
    view_id: int,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> Response:
    v = _visible(db, user, view_id)
    if not _can_edit(v, user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail="他の人が作ったビューは削除できません")
    db.delete(v)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --------------------------------------------------------------------------- #
# 成果（完了・予実・納期）の元データ
# --------------------------------------------------------------------------- #
#: 見る週次の記録の数の上限（2年分）。
MAX_SNAPSHOTS = 104


@router.get("/sheets/{sheet_id}/outcomes", response_model=OutcomeData)
def outcome_data(
    sheet_id: int,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> OutcomeData:
    """週次の記録と、状態・期限・予定の変更履歴を返す（読むだけ。何も書かない）。

    完了の判定はここではしない。ステータスのルールやマイルストンから決まるので、
    画面と同じ関数（lib/status.ts）を通す。
    """
    sheet = get_sheet_for_user(db, sheet_id, user)
    snaps = list(
        db.execute(
            select(SheetSnapshot)
            .where(SheetSnapshot.sheet_id == sheet.id)
            .order_by(SheetSnapshot.for_week.desc())
            .limit(MAX_SNAPSHOTS)
        ).scalars()
    )
    out_snaps: list[OutcomeSnapshot] = []
    for s in reversed(snaps):
        rows: list[OutcomeRow] = []
        for r in (s.state or {}).get("rows", {}).values():
            effort = r.get("effort") or []
            planned_weeks = [e["week_start"] for e in effort if e.get("planned_hours")]
            rows.append(
                OutcomeRow(
                    id=r["id"],
                    data=r.get("data") or {},
                    planned=sum(float(e.get("planned_hours") or 0) for e in effort),
                    actual=sum(float(e.get("actual_hours") or 0) for e in effort),
                    last_planned_week=max(planned_weeks) if planned_weeks else None,
                    milestones=r.get("milestones") or [],
                )
            )
        out_snaps.append(OutcomeSnapshot(for_week=s.for_week, rows=rows))

    cols = list(db.execute(select(Column).where(Column.sheet_id == sheet.id)).scalars())
    done_col = str(((sheet.settings or {}).get("done_filter") or {}).get("column_id") or "")
    labels = [
        c.name
        for c in cols
        if c.type == "status" or (c.config or {}).get("sched_role") == "end" or str(c.id) == done_col
    ]
    events = db.execute(
        select(RowEvent)
        .where(
            RowEvent.sheet_id == sheet.id,
            RowEvent.row_id.is_not(None),
            or_(
                RowEvent.field_label.in_(labels),
                RowEvent.field_label.like("予定工数 %"),
            ),
        )
        .order_by(RowEvent.created_at, RowEvent.id)
    ).scalars()
    return OutcomeData(
        snapshots=out_snaps,
        events=[
            OutcomeEvent(
                row_id=e.row_id,
                kind=e.kind,
                field_label=e.field_label,
                old_value=e.old_value,
                new_value=e.new_value,
                created_at=e.created_at,
            )
            for e in events
        ],
    )


# --------------------------------------------------------------------------- #
# 打ち手の記録（施策メモ）
# --------------------------------------------------------------------------- #
def _action_out(a: AnalysisAction, user: User, names: dict[int, str]) -> ActionOut:
    return ActionOut(
        id=a.id,
        started_on=a.started_on,
        title=a.title,
        note=a.note or "",
        metric=a.metric or {},
        owner_name=names.get(a.created_by, "") if a.created_by else "",
        can_edit=a.created_by == user.id or user.role == "admin",
    )


def _own_action(db: Session, user: User, action_id: int) -> AnalysisAction:
    a = db.get(AnalysisAction, action_id)
    if a is None or a.org_id != user.org_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="記録が見つかりません")
    if a.created_by != user.id and user.role != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail="他の人の記録は消せません")
    return a


@router.get("/actions", response_model=list[ActionOut])
def list_actions(user: User = Depends(current_user), db: Session = Depends(get_db)) -> list[ActionOut]:
    """組織の全員が見える。開始日の新しい順。"""
    rows = db.execute(
        select(AnalysisAction)
        .where(AnalysisAction.org_id == user.org_id)
        .order_by(AnalysisAction.started_on.desc(), AnalysisAction.id.desc())
    ).scalars()
    names = _names(db, user.org_id)
    return [_action_out(a, user, names) for a in rows]


@router.post("/actions", response_model=ActionOut, status_code=status.HTTP_201_CREATED)
def create_action(
    body: ActionSave,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> ActionOut:
    title = body.title.strip()
    if not title or len(title) > 255:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="施策の内容を255文字以内で入れてください")
    if len(json.dumps(body.metric, ensure_ascii=False)) > 2000 or len(body.note) > 4000:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="内容が長すぎます")
    a = AnalysisAction(
        org_id=user.org_id,
        created_by=user.id,
        started_on=body.started_on,
        title=title,
        note=body.note.strip(),
        metric=body.metric,
    )
    db.add(a)
    db.commit()
    db.refresh(a)
    return _action_out(a, user, _names(db, user.org_id))


@router.delete("/actions/{action_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_action(
    action_id: int,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> Response:
    db.delete(_own_action(db, user, action_id))
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
