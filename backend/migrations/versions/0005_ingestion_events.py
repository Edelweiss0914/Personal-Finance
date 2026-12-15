"""add ingestion events

Revision ID: 0005
Revises: 0004
Create Date: 2026-12-15
"""
from alembic import op
import sqlalchemy as sa

revision = '0005'
down_revision = '0004'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'ingestion_events',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('source', sa.String(100), nullable=False),
        sa.Column('external_key', sa.String(200), nullable=False, unique=True),
        sa.Column('merchant', sa.String(200), nullable=True),
        sa.Column('amount', sa.Integer(), nullable=True),
        sa.Column('approved_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('is_cancel', sa.Boolean(), nullable=False, server_default='false'),
        sa.Column('raw_payload', sa.Text(), nullable=True),
        sa.Column('status', sa.Enum('pending', 'processed', 'review', 'failed', 'duplicate', name='ingestionstatus'), nullable=False, server_default='pending'),
        sa.Column('created_transaction_id', sa.Integer(), sa.ForeignKey('transactions.id'), nullable=True),
        sa.Column('review_note', sa.Text(), nullable=True),
        sa.Column('received_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('external_key', name='uq_ingestion_external_key'),
    )


def downgrade() -> None:
    op.drop_table('ingestion_events')
    op.execute('DROP TYPE IF EXISTS ingestionstatus')
