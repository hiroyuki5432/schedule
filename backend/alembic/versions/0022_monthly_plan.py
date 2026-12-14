"""月次計画の確定と🔒（monthly_confirmations / monthly_plan_items / monthly_locks）

通知トリガの SQL は app/db_triggers.py と同じもの（この時点の定義）。

Revision ID: 0022_monthly_plan
Revises: 0021_analysis_actions
Create Date: 2026-12-13
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0022_monthly_plan'
down_revision: Union[str, None] = '0021_analysis_actions'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

NEW_NOTIFY_TABLES = ('monthly_confirmations', 'monthly_locks')

NOTIFY_FUNCTION = """
CREATE OR REPLACE FUNCTION app_notify_change() RETURNS trigger AS $$
DECLARE
  rec record;
  sid integer;
  oid integer;
BEGIN
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_TABLE_NAME = 'sheets' THEN
    sid := rec.id;
    oid := rec.org_id;
  ELSIF TG_TABLE_NAME IN ('rows', 'columns', 'cell_notes') THEN
    sid := rec.sheet_id;
  ELSIF TG_TABLE_NAME = 'deleted_rows' THEN
    sid := rec.sheet_id;
    oid := rec.org_id;
  ELSIF TG_TABLE_NAME IN ('effort_entries', 'row_milestones') THEN
    SELECT r.sheet_id INTO sid FROM rows r WHERE r.id = rec.row_id;
  ELSIF TG_TABLE_NAME IN ('work_logs', 'monthly_confirmations', 'monthly_locks') THEN
    oid := rec.org_id;
  END IF;
  IF oid IS NULL AND sid IS NOT NULL THEN
    SELECT s.org_id INTO oid FROM sheets s WHERE s.id = sid;
  END IF;
  -- 親ごと消えた（シートや行の削除に巻き込まれた）ものは、親の側の通知に任せる。
  IF oid IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_notify('app_change', json_build_object(
    'o', oid,
    's', sid,
    't', TG_TABLE_NAME,
    'u', NULLIF(current_setting('app.user_id', true), ''),
    'c', NULLIF(current_setting('app.client_id', true), '')
  )::text);
  RETURN NULL;
END
$$ LANGUAGE plpgsql
"""


def _ts(name: str) -> sa.Column:
    return sa.Column(name, sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False)


def upgrade() -> None:
    op.create_table(
        'monthly_confirmations',
        sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
        sa.Column('org_id', sa.Integer(), nullable=False),
        sa.Column('period', sa.Date(), nullable=False),
        sa.Column('user_id', sa.Integer(), nullable=False),
        sa.Column('user_name', sa.String(length=255), nullable=False, server_default=''),
        _ts('confirmed_at'),
        sa.ForeignKeyConstraint(['org_id'], ['organizations.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('org_id', 'period', 'user_id', name='uq_monthly_confirmation'),
    )
    op.create_table(
        'monthly_plan_items',
        sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
        sa.Column('confirmation_id', sa.Integer(), nullable=False),
        sa.Column('row_id', sa.Integer(), nullable=False),
        sa.Column('name', sa.Text(), nullable=False, server_default=''),
        sa.Column('parent_name', sa.Text(), nullable=True),
        sa.Column('has_children', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('code', sa.Text(), nullable=True),
        sa.Column('hours', sa.Numeric(10, 2), nullable=False),
        sa.ForeignKeyConstraint(['confirmation_id'], ['monthly_confirmations.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index(
        'ix_monthly_plan_items_confirmation_id', 'monthly_plan_items', ['confirmation_id']
    )
    op.create_table(
        'monthly_locks',
        sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
        sa.Column('org_id', sa.Integer(), nullable=False),
        sa.Column('period', sa.Date(), nullable=False),
        sa.Column('locked_by', sa.Integer(), nullable=True),
        sa.Column('locked_by_name', sa.String(length=255), nullable=False, server_default=''),
        _ts('locked_at'),
        sa.Column('data', postgresql.JSONB(astext_type=sa.Text()), nullable=False,
                  server_default=sa.text("'{}'::jsonb")),
        sa.ForeignKeyConstraint(['org_id'], ['organizations.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('org_id', 'period', name='uq_monthly_lock'),
    )
    op.execute(NOTIFY_FUNCTION)
    for t in NEW_NOTIFY_TABLES:
        op.execute(
            f"CREATE TRIGGER {t}_notify_change AFTER INSERT OR UPDATE OR DELETE ON {t} "
            f"FOR EACH ROW EXECUTE FUNCTION app_notify_change()"
        )


def downgrade() -> None:
    # 通知の関数は置いたままでよい（消えたテーブルの分岐は使われない）。
    op.drop_table('monthly_locks')
    op.drop_index('ix_monthly_plan_items_confirmation_id', table_name='monthly_plan_items')
    op.drop_table('monthly_plan_items')
    op.drop_table('monthly_confirmations')
