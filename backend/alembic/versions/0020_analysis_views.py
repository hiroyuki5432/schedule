"""分析のビュー（analysis_views）

Revision ID: 0020_analysis_views
Revises: 0019_parent_estimate
Create Date: 2026-12-12

自由分析の「見方」（軸・掘り下げの順・絞り込み・期間）を名前を付けて保存する。
バックアップの対象（app.backup_service.TABLE_ORDER）にも入れてある。
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = '0020_analysis_views'
down_revision: Union[str, None] = '0019_parent_estimate'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'analysis_views',
        sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
        sa.Column('org_id', sa.Integer(), nullable=False),
        sa.Column('owner_id', sa.Integer(), nullable=True),
        sa.Column('name', sa.String(length=255), nullable=False),
        sa.Column('shared', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('config', postgresql.JSONB(astext_type=sa.Text()), nullable=False,
                  server_default=sa.text("'{}'::jsonb")),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.ForeignKeyConstraint(['org_id'], ['organizations.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['owner_id'], ['users.id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_analysis_views_org', 'analysis_views', ['org_id'])


def downgrade() -> None:
    op.drop_index('ix_analysis_views_org', table_name='analysis_views')
    op.drop_table('analysis_views')
