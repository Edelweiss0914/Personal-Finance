"""initial schema

Revision ID: 0001
Revises:
Create Date: 2026-12-15
"""
from alembic import op
import sqlalchemy as sa

revision = '0001'
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'accounts',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('name', sa.String(100), nullable=False),
        sa.Column('kind', sa.Enum('checking', 'savings', 'card', 'other', name='accountkind'), nullable=False),
        sa.Column('opening_balance', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('opening_date', sa.Date(), nullable=False),
        sa.Column('active', sa.Boolean(), nullable=False, server_default='true'),
        sa.Column('note', sa.Text(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        'categories',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('name', sa.String(100), nullable=False, unique=True),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('active', sa.Boolean(), nullable=False, server_default='true'),
    )
    op.create_table(
        'transactions',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('kind', sa.Enum('income', 'expense', 'internal_transfer', 'card_payment', name='transactionkind'), nullable=False),
        sa.Column('amount', sa.BigInteger(), nullable=False),
        sa.Column('occurred_on', sa.Date(), nullable=False),
        sa.Column('category_id', sa.Integer(), sa.ForeignKey('categories.id'), nullable=True),
        sa.Column('merchant', sa.String(200), nullable=True),
        sa.Column('memo', sa.Text(), nullable=True),
        sa.Column('status', sa.Enum('normal', 'cancelled', 'partial_refund', name='transactionstatus'), nullable=False, server_default='normal'),
        sa.Column('original_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        'ledger_entries',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=False),
        sa.Column('account_id', sa.Integer(), sa.ForeignKey('accounts.id'), nullable=False),
        sa.Column('signed_amount', sa.BigInteger(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table('ledger_entries')
    op.drop_table('transactions')
    op.drop_table('categories')
    op.drop_table('accounts')
    op.execute('DROP TYPE IF EXISTS accountkind')
    op.execute('DROP TYPE IF EXISTS transactionkind')
    op.execute('DROP TYPE IF EXISTS transactionstatus')
