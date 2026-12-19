"""owner e-mail authentication state (D032, backup/restore browser access)

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-19

Adds three tables that hold only authentication state: owner_auth_contexts (browser context / server session),
owner_auth_challenges (e-mailed one-time codes) and owner_auth_limits (DB-shared rate-limit counters). They have no
foreign key to, and are not referenced from, any ledger table, and they are never part of the CSV backup (ZIP format 1 /
ledger schema 0013 are unchanged; this revision is a DB-only revision).

Downgrade is refused while any authentication state exists, so a session, a pending code or a rate-limit counter is
never silently dropped; with all three tables empty it is lossless. Production downgrade is out of scope.
"""
from alembic import op
import sqlalchemy as sa

revision = '0014'
down_revision = '0013'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'owner_auth_contexts',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('token_hash', sa.String(64), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('authenticated_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('revoked_at', sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint('token_hash', name='uq_owner_auth_contexts_token_hash'),
    )
    op.create_index('ix_owner_auth_contexts_expires_at', 'owner_auth_contexts', ['expires_at'])
    op.create_table(
        'owner_auth_challenges',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('context_id', sa.Integer(), sa.ForeignKey('owner_auth_contexts.id', ondelete='CASCADE'), nullable=False),
        sa.Column('code_salt', sa.String(32), nullable=False),
        sa.Column('code_hash', sa.String(64), nullable=False),
        sa.Column('status', sa.String(16), nullable=False),
        sa.Column('attempts', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('sent_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('consumed_at', sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("status IN ('pending_send','sent','unknown','failed','consumed','locked','revoked')",
                           name='ck_owner_auth_challenge_status'),
        sa.CheckConstraint('attempts >= 0', name='ck_owner_auth_challenge_attempts'),
    )
    op.create_index('ix_owner_auth_challenges_context_id', 'owner_auth_challenges', ['context_id'])
    op.create_table(
        'owner_auth_limits',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('key', sa.String(64), nullable=False),
        sa.Column('stamps', sa.Text(), nullable=False, server_default='[]'),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('key', name='uq_owner_auth_limits_key'),
    )


def downgrade() -> None:
    bind = op.get_bind()
    held = {}
    for table in ('owner_auth_contexts', 'owner_auth_challenges', 'owner_auth_limits'):
        held[table] = bind.execute(sa.text(f"SELECT COUNT(*) FROM {table}")).scalar() or 0
    if any(held.values()):
        raise RuntimeError(
            "소유자 인증 상태가 남아 있어 다운그레이드를 중단합니다 (context %d건, 인증번호 %d건, 제한 카운터 %d건). "
            "세션·인증번호·제한 기록을 자동으로 지우지 않습니다." % (
                held['owner_auth_contexts'], held['owner_auth_challenges'], held['owner_auth_limits'])
        )
    op.drop_index('ix_owner_auth_challenges_context_id', table_name='owner_auth_challenges')
    op.drop_table('owner_auth_challenges')
    op.drop_index('ix_owner_auth_contexts_expires_at', table_name='owner_auth_contexts')
    op.drop_table('owner_auth_contexts')
    op.drop_table('owner_auth_limits')
