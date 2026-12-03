"""親タスクの見積（estimate_hours）と内訳確定月（breakdown_until）

Revision ID: 0019_parent_estimate
Revises: 0018_order_notes_trash_rt
Create Date: 2026-12-04

親の予定の意味を「親自身の分」から「子の合計 ＋ 未割当（見積 − 子の合計、月単位）」へ
変える（app.effort_rollup）。

既存データの読み替え: 子を持つ親で、ある月に「親自身の分」が入っていたら、その月の
全週について 見積 = 親自身の分 ＋ 子の予定 とする。親自身の分が無い月には見積を
入れない（＝積み上げのまま）。こうすると新しい計算で出る未割当は、各週ちょうど
今の「親自身の分」になり、**移行の前後で画面の数字は1つも変わらない**
（tests/test_effort_rollup.py の移行テストで確かめている）。親の planned_hours は
書き換えない。

月の切り方は組織の締め日設定に従う必要があるので、app.periods を import している
（他のマイグレーションは「その時点の定義」を写しているが、ここで使うのは既存データの
読み替えだけで、空の DB では何もしない）。
"""
from collections import defaultdict
from decimal import Decimal
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = '0019_parent_estimate'
down_revision: Union[str, None] = '0018_order_notes_trash_rt'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('effort_entries', sa.Column('estimate_hours', sa.Numeric(8, 2), nullable=True))
    op.add_column('rows', sa.Column('breakdown_until', sa.Date(), nullable=True))
    convert_existing(op.get_bind())


def convert_existing(conn) -> int:
    """既存の親の「親自身の分」を見積へ読み替える。読み替えた親の数を返す。"""
    from app.periods import Closing

    settings_by_sheet = {
        sid: (settings or {})
        for sid, settings in conn.execute(
            sa.text(
                "SELECT s.id, o.settings FROM sheets s JOIN organizations o ON o.id = s.org_id"
            )
        ).all()
    }
    parents = conn.execute(
        sa.text(
            "SELECT DISTINCT p.id, p.sheet_id FROM rows p "
            "JOIN rows c ON c.parent_row_id = p.id"
        )
    ).all()
    converted = 0
    mismatched = 0
    for pid, sheet_id in parents:
        closing = Closing.from_settings(settings_by_sheet.get(sheet_id))
        own = {
            w: Decimal(str(h))
            for w, h in conn.execute(
                sa.text(
                    "SELECT week_start, planned_hours FROM effort_entries "
                    "WHERE row_id = :r AND planned_hours IS NOT NULL AND planned_hours <> 0"
                ),
                {"r": pid},
            ).all()
        }
        if not own:
            continue
        kids = {
            w: Decimal(str(h))
            for w, h in conn.execute(
                sa.text(
                    "SELECT e.week_start, SUM(e.planned_hours) FROM effort_entries e "
                    "JOIN rows c ON c.id = e.row_id WHERE c.parent_row_id = :r "
                    "AND e.planned_hours IS NOT NULL GROUP BY e.week_start"
                ),
                {"r": pid},
            ).all()
        }
        months_with_own = {closing.period_of(w) for w in own}
        estimate: dict = defaultdict(Decimal)
        for w in set(own) | set(kids):
            if closing.period_of(w) in months_with_own:
                estimate[w] = own.get(w, Decimal(0)) + kids.get(w, Decimal(0))
        for w, v in estimate.items():
            if v == 0:
                continue
            res = conn.execute(
                sa.text(
                    "UPDATE effort_entries SET estimate_hours = :v "
                    "WHERE row_id = :r AND week_start = :w"
                ),
                {"v": v, "r": pid, "w": w},
            )
            if res.rowcount == 0:
                conn.execute(
                    sa.text(
                        "INSERT INTO effort_entries (row_id, week_start, estimate_hours, version) "
                        "VALUES (:r, :w, :v, 1)"
                    ),
                    {"v": v, "r": pid, "w": w},
                )
        converted += 1
        mismatched += _verify(closing, pid, own, kids, dict(estimate), settings_by_sheet.get(sheet_id))
    print(
        f"[0019] 親タスク {len(parents)} 件のうち {converted} 件の「親自身の分」を見積へ読み替えました。"
        f" 新しい計算で表示が変わる親: {mismatched} 件"
    )
    return converted


def _verify(closing, pid, own, kids, estimate, settings) -> int:
    """読み替えた親について、新しい計算（今週以降）が元の「親自身の分」と一致するか。
    一致しなければ 1（ログに出すだけ。データは変えない）。"""
    from app.effort_rollup import unallocated_targets
    from app.weeks import current_week_start

    try:
        wsd = int((settings or {}).get("week_start_weekday", 1))
    except (TypeError, ValueError):
        wsd = 1
    cur = current_week_start(wsd)
    targets = unallocated_targets(
        estimate={w: v for w, v in estimate.items() if v},
        own_planned=own,
        child_planned=kids,
        closing=closing,
        cur_week=cur,
        breakdown_until=None,
    )
    for w, v in targets.items():
        if (v or Decimal(0)) != own.get(w, Decimal(0)):
            print(f"[0019] 親 row_id={pid} の {w} が {own.get(w)} → {v} に変わります")
            return 1
    return 0


def downgrade() -> None:
    op.drop_column('rows', 'breakdown_until')
    op.drop_column('effort_entries', 'estimate_hours')
