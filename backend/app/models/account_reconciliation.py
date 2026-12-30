from datetime import datetime, timezone
from sqlalchemy import (
    BigInteger, CheckConstraint, Column, DateTime, Index,
    Integer, String, UniqueConstraint, ForeignKeyConstraint, text,
)
from app.core.database import Base

_SAFEINT_MIN = -9007199254740991
_SAFEINT_MAX = 9007199254740991


class AccountReconciliation(Base):
    __tablename__ = "account_reconciliations"

    id = Column(Integer, primary_key=True)
    account_id = Column(Integer, nullable=False)
    kind = Column(String(10), nullable=False)
    observed_balance = Column(BigInteger, nullable=True)
    book_balance_before = Column(BigInteger, nullable=False)
    delta = Column(BigInteger, nullable=False)
    reason = Column(String(500), nullable=False, default="", server_default="")
    request_key = Column(String(100), nullable=False)
    reverses_id = Column(Integer, nullable=True)
    created_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        server_default=text("CURRENT_TIMESTAMP"),
    )

    __table_args__ = (
        ForeignKeyConstraint(["account_id"], ["accounts.id"], name="fk_ar_account_id", ondelete="RESTRICT"),
        ForeignKeyConstraint(["reverses_id"], ["account_reconciliations.id"], name="fk_ar_reverses_id", ondelete="RESTRICT"),
        # safeint range checks
        CheckConstraint(
            f"observed_balance IS NULL OR (observed_balance >= {_SAFEINT_MIN} AND observed_balance <= {_SAFEINT_MAX})",
            name="ck_ar_observed_safeint",
        ),
        CheckConstraint(
            f"book_balance_before >= {_SAFEINT_MIN} AND book_balance_before <= {_SAFEINT_MAX}",
            name="ck_ar_before_safeint",
        ),
        CheckConstraint(
            f"delta >= {_SAFEINT_MIN} AND delta <= {_SAFEINT_MAX}",
            name="ck_ar_delta_safeint",
        ),
        CheckConstraint(
            f"(book_balance_before + delta) >= {_SAFEINT_MIN} AND (book_balance_before + delta) <= {_SAFEINT_MAX}",
            name="ck_ar_after_safeint",
        ),
        # kind values
        CheckConstraint(
            "kind IN ('check', 'adjust', 'reverse')",
            name="ck_ar_kind_values",
        ),
        # kind-specific shape: check — observed nonnull, delta=0, reverses_id null
        CheckConstraint(
            "kind != 'check' OR (observed_balance IS NOT NULL AND delta = 0 AND reverses_id IS NULL)",
            name="ck_ar_shape_check",
        ),
        # adjust — observed nonnull, delta = observed - before, delta != 0, reverses_id null
        CheckConstraint(
            "kind != 'adjust' OR (observed_balance IS NOT NULL AND delta = observed_balance - book_balance_before AND delta != 0 AND reverses_id IS NULL)",
            name="ck_ar_shape_adjust",
        ),
        # reverse — observed null, delta != 0, reverses_id nonnull
        CheckConstraint(
            "kind != 'reverse' OR (observed_balance IS NULL AND delta != 0 AND reverses_id IS NOT NULL)",
            name="ck_ar_shape_reverse",
        ),
        # reversed id must be less than own id
        CheckConstraint(
            "reverses_id IS NULL OR reverses_id < id",
            name="ck_ar_reverses_id_lt_self",
        ),
        # reason: trimmed nonempty for adjust/reverse; length <= 500 always
        CheckConstraint(
            "kind NOT IN ('adjust', 'reverse') OR (LENGTH(TRIM(reason)) > 0)",
            name="ck_ar_reason_required",
        ),
        CheckConstraint(
            "LENGTH(reason) <= 500",
            name="ck_ar_reason_length",
        ),
        # request_key: trimmed nonempty, length <= 100
        CheckConstraint(
            "LENGTH(TRIM(request_key)) > 0 AND LENGTH(request_key) <= 100",
            name="ck_ar_request_key_nonempty",
        ),
        UniqueConstraint("account_id", "request_key", name="uq_ar_account_request_key"),
        UniqueConstraint("reverses_id", name="uq_ar_reverses_id"),
        Index("ix_ar_account_id_id", "account_id", "id"),
    )
