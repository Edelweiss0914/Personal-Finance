"""budget close snapshots and correction history (D027)

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-17

Adds empty structures only: one NOT NULL column with default 0 on budget_allocations
(correction_total, the reflected correction sum) and four new empty tables for close snapshots,
operation receipts (unique request key), per-category correction events and appended correction
entries. No existing row, carry-out/carry-in amount or link is modified, converted or inferred, and
no past close or history is invented. Downgrade is refused while any snapshot, receipt, event, entry
or non-zero correction_total exists, because dropping them would silently lose the evidence behind the
effective budget.
"""
from alembic import op
import sqlalchemy as sa

revision = '0012'
down_revision = '0011'
branch_labels = None
depends_on = None

_NEW_TABLES = (
    'budget_correction_entries', 'budget_correction_events',
    'budget_correction_operations', 'budget_close_snapshots',
)


def upgrade() -> None:
    with op.batch_alter_table('budget_allocations') as batch:
        batch.add_column(sa.Column('correction_total', sa.BigInteger(), nullable=False, server_default='0'))

    op.create_table(
        'budget_close_snapshots',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('allocation_id', sa.Integer(), sa.ForeignKey('budget_allocations.id'), nullable=False),
        sa.Column('period_id', sa.Integer(), sa.ForeignKey('budget_periods.id'), nullable=False),
        sa.Column('category_id', sa.Integer(), sa.ForeignKey('categories.id'), nullable=False),
        sa.Column('allocated', sa.BigInteger(), nullable=False),
        sa.Column('carry_in', sa.BigInteger(), nullable=False),
        sa.Column('correction_total', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('usage', sa.BigInteger(), nullable=False),
        sa.Column('balance', sa.BigInteger(), nullable=False),
        sa.Column('protection_policy', sa.String(20), nullable=False),
        sa.Column('carry_out', sa.BigInteger(), nullable=False),
        sa.Column('source', sa.String(16), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('allocation_id', name='uq_close_snapshot_allocation'),
        sa.CheckConstraint("source IN ('close', 'baseline')", name='ck_close_snapshot_source'),
    )
    op.create_table(
        'budget_correction_operations',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('request_key', sa.String(100), nullable=True),
        sa.Column('operation', sa.String(16), nullable=False),
        sa.Column('transaction_id', sa.Integer(), nullable=True),   # deliberately no FK: survives deletion
        sa.Column('fingerprint', sa.String(64), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('request_key', name='uq_correction_operation_request_key'),
    )
    op.create_table(
        'budget_correction_events',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('operation_id', sa.Integer(), sa.ForeignKey('budget_correction_operations.id'), nullable=False),
        sa.Column('transaction_id', sa.Integer(), nullable=True),
        sa.Column('period_id', sa.Integer(), sa.ForeignKey('budget_periods.id'), nullable=False),
        sa.Column('allocation_id', sa.Integer(), sa.ForeignKey('budget_allocations.id'), nullable=False),
        sa.Column('category_id', sa.Integer(), sa.ForeignKey('categories.id'), nullable=False),
        sa.Column('usage_before', sa.BigInteger(), nullable=False),
        sa.Column('usage_after', sa.BigInteger(), nullable=False),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('hold_reason', sa.String(40), nullable=True),
        sa.Column('message', sa.String(300), nullable=True),
        sa.Column('balance_at_close', sa.BigInteger(), nullable=True),
        sa.Column('carry_out_at_close', sa.BigInteger(), nullable=True),
        sa.Column('corrected_balance', sa.BigInteger(), nullable=True),
        sa.Column('corrected_carry_out', sa.BigInteger(), nullable=True),
        sa.Column('target_period_id', sa.Integer(), sa.ForeignKey('budget_periods.id'), nullable=True),
        sa.Column('target_allocation_id', sa.Integer(), sa.ForeignKey('budget_allocations.id'), nullable=True),
        sa.Column('applied_amount', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('resolved_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('resolved_by_event_id', sa.Integer(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("status IN ('applied', 'no_carry_effect', 'held')", name='ck_correction_event_status'),
    )
    op.create_table(
        'budget_correction_entries',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('event_id', sa.Integer(), sa.ForeignKey('budget_correction_events.id'), nullable=False),
        sa.Column('allocation_id', sa.Integer(), sa.ForeignKey('budget_allocations.id'), nullable=False),
        sa.Column('amount', sa.BigInteger(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint('amount <> 0', name='ck_correction_entry_nonzero'),
    )
    op.create_index('ix_correction_events_transaction', 'budget_correction_events', ['transaction_id'])
    op.create_index('ix_correction_events_allocation', 'budget_correction_events', ['allocation_id'])
    op.create_index('ix_correction_entries_allocation', 'budget_correction_entries', ['allocation_id'])


def downgrade() -> None:
    bind = op.get_bind()
    counts = {t: bind.execute(sa.text(f"SELECT COUNT(*) FROM {t}")).scalar() or 0 for t in _NEW_TABLES}
    reflected = bind.execute(sa.text("SELECT COUNT(*) FROM budget_allocations WHERE correction_total <> 0")).scalar() or 0
    if reflected or any(counts.values()):
        raise RuntimeError(
            "마감 후 정정 근거(마감 스냅샷 %d건, 요청 %d건, 정정 사건 %d건, 반영 %d건, 반영 합계가 있는 배정 %d건)가 남아 있어 "
            "다운그레이드를 중단합니다. 정정 이력과 유효 예산을 자동으로 지우거나 되돌리지 않습니다." % (
                counts['budget_close_snapshots'], counts['budget_correction_operations'],
                counts['budget_correction_events'], counts['budget_correction_entries'], reflected)
        )
    op.drop_index('ix_correction_entries_allocation', table_name='budget_correction_entries')
    op.drop_index('ix_correction_events_allocation', table_name='budget_correction_events')
    op.drop_index('ix_correction_events_transaction', table_name='budget_correction_events')
    for t in _NEW_TABLES:
        op.drop_table(t)
    with op.batch_alter_table('budget_allocations') as batch:
        batch.drop_column('correction_total')
