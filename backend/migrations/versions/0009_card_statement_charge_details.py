"""card statement item charge details (charge_kind, installment_origin_id)

Revision ID: 0009
Revises: 0008
Create Date: 2026-12-16

Both columns are nullable and existing rows stay NULL (legacy rows are read with the old
approval/payment rules; nothing is inferred). Downgrade is refused while any row uses the
new format, because dropping the columns would silently turn installment principal,
fees and refund deductions into plain approvals.
"""
from alembic import op
import sqlalchemy as sa

revision = '0009'
down_revision = '0008'
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table('card_statement_items') as batch:
        batch.add_column(sa.Column('charge_kind', sa.String(30), nullable=True))
        batch.add_column(sa.Column('installment_origin_id', sa.Integer(), nullable=True))
        batch.create_foreign_key(
            'fk_stmt_item_installment_origin', 'transactions', ['installment_origin_id'], ['id'],
        )


def downgrade() -> None:
    used = op.get_bind().execute(sa.text(
        "SELECT COUNT(*) FROM card_statement_items "
        "WHERE charge_kind IS NOT NULL OR installment_origin_id IS NOT NULL"
    )).scalar() or 0
    if used:
        raise RuntimeError(
            f"새 형식(청구 구성) 명세서 항목 {used}건이 남아 있어 다운그레이드를 중단합니다. "
            "유형을 지우거나 회차 원금을 일시불로 바꾸는 자동 되돌림은 하지 않습니다."
        )
    with op.batch_alter_table('card_statement_items') as batch:
        batch.drop_constraint('fk_stmt_item_installment_origin', type_='foreignkey')
        batch.drop_column('installment_origin_id')
        batch.drop_column('charge_kind')
