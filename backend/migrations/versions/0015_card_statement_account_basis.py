"""card statement account basis

Revision ID: 0015
Revises: 0014
Create Date: 2026-12-23

Adds liability_account_id / settlement_account_id / account_basis_legacy to card_statements so that a statement keeps the
accounts it was confirmed with after the card's settings are edited. Existing rows are filled with the *current* values of
their card (what the app referenced until now) and flagged account_basis_legacy = true: this is a reference-preserving
copy, not a reconstruction of the accounts actually used in the past, and no ledger row is touched.

Downgrade is refused while any statement exists (it would silently drop the stored basis). Production downgrade is out of scope.
"""
from alembic import op
import sqlalchemy as sa

revision = '0015'
down_revision = '0014'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('card_statements', sa.Column('liability_account_id', sa.Integer(), nullable=True))
    op.add_column('card_statements', sa.Column('settlement_account_id', sa.Integer(), nullable=True))
    op.add_column('card_statements', sa.Column('account_basis_legacy', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.execute(
        "UPDATE card_statements SET "
        "liability_account_id = (SELECT c.liability_account_id FROM cards c WHERE c.id = card_statements.card_id), "
        "settlement_account_id = (SELECT c.settlement_account_id FROM cards c WHERE c.id = card_statements.card_id), "
        "account_basis_legacy = true"
    )
    op.alter_column('card_statements', 'liability_account_id', existing_type=sa.Integer(), nullable=False)
    op.alter_column('card_statements', 'settlement_account_id', existing_type=sa.Integer(), nullable=False)
    op.alter_column('card_statements', 'account_basis_legacy', existing_type=sa.Boolean(), server_default=None)
    op.create_foreign_key('fk_card_statements_liability_account', 'card_statements', 'accounts', ['liability_account_id'], ['id'])
    op.create_foreign_key('fk_card_statements_settlement_account', 'card_statements', 'accounts', ['settlement_account_id'], ['id'])


def downgrade() -> None:
    bind = op.get_bind()
    if bind.execute(sa.text("SELECT 1 FROM card_statements LIMIT 1")).first() is not None:
        raise RuntimeError("0015 downgrade refused: card_statements has rows whose stored account basis would be lost")
    op.drop_constraint('fk_card_statements_settlement_account', 'card_statements', type_='foreignkey')
    op.drop_constraint('fk_card_statements_liability_account', 'card_statements', type_='foreignkey')
    op.drop_column('card_statements', 'account_basis_legacy')
    op.drop_column('card_statements', 'settlement_account_id')
    op.drop_column('card_statements', 'liability_account_id')
