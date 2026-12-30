"""account_reconciliations table

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-30
"""
from alembic import op
import sqlalchemy as sa

revision = "0016"
down_revision = "0015"
branch_labels = None
depends_on = None

_SAFEINT_MIN = -9007199254740991
_SAFEINT_MAX = 9007199254740991


def upgrade():
    op.create_table(
        "account_reconciliations",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("account_id", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(10), nullable=False),
        sa.Column("observed_balance", sa.BigInteger(), nullable=True),
        sa.Column("book_balance_before", sa.BigInteger(), nullable=False),
        sa.Column("delta", sa.BigInteger(), nullable=False),
        sa.Column("reason", sa.String(500), nullable=False, server_default=""),
        sa.Column("request_key", sa.String(100), nullable=False),
        sa.Column("reverses_id", sa.Integer(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.ForeignKeyConstraint(
            ["account_id"], ["accounts.id"],
            name="fk_ar_account_id",
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["reverses_id"], ["account_reconciliations.id"],
            name="fk_ar_reverses_id",
            ondelete="RESTRICT",
        ),
        sa.CheckConstraint(
            f"observed_balance IS NULL OR (observed_balance >= {_SAFEINT_MIN} AND observed_balance <= {_SAFEINT_MAX})",
            name="ck_ar_observed_safeint",
        ),
        sa.CheckConstraint(
            f"book_balance_before >= {_SAFEINT_MIN} AND book_balance_before <= {_SAFEINT_MAX}",
            name="ck_ar_before_safeint",
        ),
        sa.CheckConstraint(
            f"delta >= {_SAFEINT_MIN} AND delta <= {_SAFEINT_MAX}",
            name="ck_ar_delta_safeint",
        ),
        sa.CheckConstraint(
            f"(book_balance_before + delta) >= {_SAFEINT_MIN} AND (book_balance_before + delta) <= {_SAFEINT_MAX}",
            name="ck_ar_after_safeint",
        ),
        sa.CheckConstraint(
            "kind IN ('check', 'adjust', 'reverse')",
            name="ck_ar_kind_values",
        ),
        sa.CheckConstraint(
            "kind != 'check' OR (observed_balance IS NOT NULL AND delta = 0 AND reverses_id IS NULL)",
            name="ck_ar_shape_check",
        ),
        sa.CheckConstraint(
            "kind != 'adjust' OR (observed_balance IS NOT NULL AND delta = observed_balance - book_balance_before AND delta != 0 AND reverses_id IS NULL)",
            name="ck_ar_shape_adjust",
        ),
        sa.CheckConstraint(
            "kind != 'reverse' OR (observed_balance IS NULL AND delta != 0 AND reverses_id IS NOT NULL)",
            name="ck_ar_shape_reverse",
        ),
        sa.CheckConstraint(
            "reverses_id IS NULL OR reverses_id < id",
            name="ck_ar_reverses_id_lt_self",
        ),
        sa.CheckConstraint(
            "kind NOT IN ('adjust', 'reverse') OR (LENGTH(TRIM(reason)) > 0)",
            name="ck_ar_reason_required",
        ),
        sa.CheckConstraint(
            "LENGTH(reason) <= 500",
            name="ck_ar_reason_length",
        ),
        sa.CheckConstraint(
            "LENGTH(TRIM(request_key)) > 0 AND LENGTH(request_key) <= 100",
            name="ck_ar_request_key_nonempty",
        ),
        sa.UniqueConstraint("account_id", "request_key", name="uq_ar_account_request_key"),
        sa.UniqueConstraint("reverses_id", name="uq_ar_reverses_id"),
    )
    op.create_index(
        "ix_ar_account_id_id",
        "account_reconciliations",
        ["account_id", "id"],
    )


def downgrade():
    conn = op.get_bind()
    if conn.dialect.name == "postgresql":
        conn.execute(sa.text("SET LOCAL lock_timeout = '5s'"))
        conn.execute(sa.text("LOCK TABLE account_reconciliations IN ACCESS EXCLUSIVE MODE"))
    row = conn.execute(
        sa.text("SELECT 1 FROM account_reconciliations LIMIT 1")
    ).fetchone()
    if row is not None:
        raise RuntimeError(
            "downgrade refused: account_reconciliations table is not empty"
        )
    op.drop_index("ix_ar_account_id_id", table_name="account_reconciliations")
    op.drop_table("account_reconciliations")
