"""add cards and subscriptions

Revision ID: 0003
Revises: 0002
Create Date: 2026-12-15
"""
from alembic import op
import sqlalchemy as sa

revision = '0003'
down_revision = '0002'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'cards',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('name', sa.String(100), nullable=False),
        sa.Column('liability_account_id', sa.Integer(), sa.ForeignKey('accounts.id'), nullable=False),
        sa.Column('settlement_account_id', sa.Integer(), sa.ForeignKey('accounts.id'), nullable=False),
        sa.Column('payment_day', sa.Integer(), nullable=False),
        sa.Column('active', sa.Boolean(), nullable=False, server_default='true'),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        'card_statements',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('card_id', sa.Integer(), sa.ForeignKey('cards.id'), nullable=False),
        sa.Column('cycle_start', sa.Date(), nullable=False),
        sa.Column('cycle_end', sa.Date(), nullable=False),
        sa.Column('due_date', sa.Date(), nullable=True),
        sa.Column('billed_amount', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('paid_amount', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('status', sa.Enum('pending', 'billed', 'paid', 'partial', name='statementstatus'), nullable=False, server_default='pending'),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        'card_statement_items',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('statement_id', sa.Integer(), sa.ForeignKey('card_statements.id'), nullable=False),
        sa.Column('transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=False),
        sa.Column('amount', sa.BigInteger(), nullable=False),
        sa.UniqueConstraint('statement_id', 'transaction_id', name='uq_stmt_item'),
    )
    op.create_table(
        'subscriptions',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('name', sa.String(200), nullable=False),
        sa.Column('expected_amount', sa.BigInteger(), nullable=False),
        sa.Column('recurrence', sa.String(20), nullable=False, server_default='monthly'),
        sa.Column('next_due', sa.Date(), nullable=True),
        sa.Column('payment_day', sa.Integer(), nullable=True),
        sa.Column('account_id', sa.Integer(), sa.ForeignKey('accounts.id'), nullable=True),
        sa.Column('linked_transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=True),
        sa.Column('active', sa.Boolean(), nullable=False, server_default='true'),
        sa.Column('note', sa.Text(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table('subscriptions')
    op.drop_table('card_statement_items')
    op.drop_table('card_statements')
    op.drop_table('cards')
    op.execute('DROP TYPE IF EXISTS statementstatus')
