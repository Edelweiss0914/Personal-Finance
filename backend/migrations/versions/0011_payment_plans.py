"""payment plans table (payment_plans)

Revision ID: 0011
Revises: 0010
Create Date: 2026-12-16

One new table for per-cycle payment plans (display only). Existing subscriptions and their
single linked_transaction_id are left untouched and never converted or inferred into plans.
A transaction can be linked to at most one plan (unique), and the same subscription cannot have
two plans on the same confirmed date. Downgrade is refused while any plan row exists, because
dropping the table would silently lose user-entered plans and links.
"""
from alembic import op
import sqlalchemy as sa

revision = '0011'
down_revision = '0010'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'payment_plans',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('name', sa.String(200), nullable=False),
        sa.Column('expected_amount', sa.BigInteger(), nullable=False),
        sa.Column('due_date', sa.Date(), nullable=True),
        sa.Column('subscription_id', sa.Integer(), sa.ForeignKey('subscriptions.id'), nullable=True),
        sa.Column('transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('transaction_id', name='uq_payment_plan_transaction'),
        sa.UniqueConstraint('subscription_id', 'due_date', name='uq_payment_plan_sub_due'),
    )


def downgrade() -> None:
    used = op.get_bind().execute(sa.text("SELECT COUNT(*) FROM payment_plans")).scalar() or 0
    if used:
        raise RuntimeError(
            f"새로 등록한 납부 예정 {used}건이 남아 있어 다운그레이드를 중단합니다. "
            "예정과 거래 연결을 자동으로 지우지 않습니다."
        )
    op.drop_table('payment_plans')
