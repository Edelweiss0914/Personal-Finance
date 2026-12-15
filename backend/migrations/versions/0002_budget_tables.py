"""add budget tables

Revision ID: 0002
Revises: 0001
Create Date: 2026-12-15
"""
from alembic import op
import sqlalchemy as sa

revision = '0002'
down_revision = '0001'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'budget_periods',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('start_date', sa.Date(), nullable=False),
        sa.Column('end_date', sa.Date(), nullable=False),
        sa.Column('status', sa.Enum('open', 'closed', name='budgetperiodstatus'), nullable=False, server_default='open'),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        'budget_allocations',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('period_id', sa.Integer(), sa.ForeignKey('budget_periods.id'), nullable=False),
        sa.Column('category_id', sa.Integer(), sa.ForeignKey('categories.id'), nullable=False),
        sa.Column('allocated', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('carry_in', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('protection_policy', sa.Enum('spendable', 'protected', 'carryover', name='protectionpolicy'), nullable=False, server_default='spendable'),
        sa.UniqueConstraint('period_id', 'category_id', name='uq_alloc_period_category'),
    )
    op.create_table(
        'budget_movements',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('allocation_id', sa.Integer(), sa.ForeignKey('budget_allocations.id'), nullable=False),
        sa.Column('transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=True),
        sa.Column('kind', sa.Enum('allocation', 'carry_in', 'usage', 'adjustment', 'carry_out', name='budgetmovementkind'), nullable=False),
        sa.Column('amount', sa.BigInteger(), nullable=False),
        sa.Column('note', sa.String(200), nullable=True),
    )


def downgrade() -> None:
    op.drop_table('budget_movements')
    op.drop_table('budget_allocations')
    op.drop_table('budget_periods')
    op.execute('DROP TYPE IF EXISTS budgetmovementkind')
    op.execute('DROP TYPE IF EXISTS protectionpolicy')
    op.execute('DROP TYPE IF EXISTS budgetperiodstatus')
