"""spendable-account and essential-category checkboxes (D031)

Revision ID: 0013
Revises: 0012
Create Date: 2026-12-17

Adds two NOT NULL boolean columns with server default false: accounts.include_in_spendable and
categories.is_essential. Existing rows are not inferred or converted; they all become false. Downgrade
is refused while any true value exists, because dropping the columns would silently lose the user's
choices; with every value false it is lossless and can be re-upgraded.
"""
from alembic import op
import sqlalchemy as sa

revision = '0013'
down_revision = '0012'
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table('accounts') as batch:
        batch.add_column(sa.Column('include_in_spendable', sa.Boolean(), nullable=False, server_default=sa.false()))
    with op.batch_alter_table('categories') as batch:
        batch.add_column(sa.Column('is_essential', sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    bind = op.get_bind()
    accounts = bind.execute(sa.text("SELECT COUNT(*) FROM accounts WHERE include_in_spendable")).scalar() or 0
    categories = bind.execute(sa.text("SELECT COUNT(*) FROM categories WHERE is_essential")).scalar() or 0
    if accounts or categories:
        raise RuntimeError(
            "자유 사용 가능액 설정이 남아 있어 다운그레이드를 중단합니다 (포함 계좌 %d건, 필수예산 카테고리 %d건). "
            "사용자 선택을 자동으로 지우지 않습니다." % (accounts, categories)
        )
    with op.batch_alter_table('categories') as batch:
        batch.drop_column('is_essential')
    with op.batch_alter_table('accounts') as batch:
        batch.drop_column('include_in_spendable')
