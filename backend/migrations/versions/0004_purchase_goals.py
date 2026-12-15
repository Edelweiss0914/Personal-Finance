"""add purchase goals

Revision ID: 0004
Revises: 0003
Create Date: 2026-12-15
"""
from alembic import op
import sqlalchemy as sa

revision = '0004'
down_revision = '0003'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'purchase_goals',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('name', sa.String(200), nullable=False),
        sa.Column('price', sa.BigInteger(), nullable=False),
        sa.Column('priority', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('target_date', sa.Date(), nullable=True),
        sa.Column('note', sa.Text(), nullable=True),
        sa.Column('status', sa.Enum('wishlist', 'planned', 'purchased', 'cancelled', name='purchasegoalstatus'), nullable=False, server_default='wishlist'),
        sa.Column('purchased_transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table('purchase_goals')
    op.execute('DROP TYPE IF EXISTS purchasegoalstatus')
