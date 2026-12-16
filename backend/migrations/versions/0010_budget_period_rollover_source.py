"""budget period rollover source link (budget_periods.rollover_source_id)

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-16

One nullable, unique, self-referencing FK on budget_periods. Existing rows stay NULL: older
periods and manually typed carry-in amounts are never converted or inferred as confirmed
links. Downgrade is refused while any period carries a confirmed link, because dropping the
column would silently turn a confirmed roll-over into an unrelated manual carry-in.
"""
from alembic import op
import sqlalchemy as sa

revision = '0010'
down_revision = '0009'
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table('budget_periods') as batch:
        batch.add_column(sa.Column('rollover_source_id', sa.Integer(), nullable=True))
        batch.create_foreign_key(
            'fk_budget_period_rollover_source', 'budget_periods', ['rollover_source_id'], ['id'],
        )
        batch.create_unique_constraint('uq_budget_period_rollover_source', ['rollover_source_id'])


def downgrade() -> None:
    used = op.get_bind().execute(sa.text(
        "SELECT COUNT(*) FROM budget_periods WHERE rollover_source_id IS NOT NULL"
    )).scalar() or 0
    if used:
        raise RuntimeError(
            f"새로 확정한 이월 연결 {used}건이 남아 있어 다운그레이드를 중단합니다. "
            "연결을 지우거나 수동 이월로 바꾸는 자동 되돌림은 하지 않습니다."
        )
    with op.batch_alter_table('budget_periods') as batch:
        batch.drop_constraint('uq_budget_period_rollover_source', type_='unique')
        batch.drop_constraint('fk_budget_period_rollover_source', type_='foreignkey')
        batch.drop_column('rollover_source_id')
