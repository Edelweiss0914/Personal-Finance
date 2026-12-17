import enum
from datetime import date, datetime
from sqlalchemy import BigInteger, Date, DateTime, String, Integer, ForeignKey, Enum as SAEnum, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.core.database import Base


class BudgetPeriodStatus(str, enum.Enum):
    open = "open"
    closed = "closed"
    pending = "pending"


class ProtectionPolicy(str, enum.Enum):
    spendable = "spendable"    # normal budget, can be spent
    protected = "protected"   # savings/emergency — not counted as expense
    carryover = "carryover"   # unused amount rolls to next period


class BudgetMovementKind(str, enum.Enum):
    allocation = "allocation"   # initial period allocation
    carry_in = "carry_in"       # carried from previous period
    usage = "usage"             # linked to a transaction; negative only for a linked expense refund row
    adjustment = "adjustment"   # manual correction
    carry_out = "carry_out"     # carried to next period (recorded on close)


class BudgetPeriod(Base):
    __tablename__ = "budget_periods"
    __table_args__ = (
        UniqueConstraint("rollover_source_id", name="uq_budget_period_rollover_source"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    start_date: Mapped[date] = mapped_column(Date, nullable=False)
    end_date: Mapped[date] = mapped_column(Date, nullable=False)
    status: Mapped[BudgetPeriodStatus] = mapped_column(
        SAEnum(BudgetPeriodStatus), default=BudgetPeriodStatus.open
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # M3: set only on a period created by the confirmed close-and-roll-over flow; points at the
    # period it was rolled over from. NULL for every older/manual period (nothing is inferred).
    # Unique: one source period can have at most one confirmed next period.
    rollover_source_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("budget_periods.id", name="fk_budget_period_rollover_source"),
        nullable=True,
    )

    allocations: Mapped[list["BudgetAllocation"]] = relationship(
        "BudgetAllocation", back_populates="period"
    )


class BudgetAllocation(Base):
    __tablename__ = "budget_allocations"
    __table_args__ = (
        UniqueConstraint("period_id", "category_id", name="uq_alloc_period_category"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    period_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_periods.id"), nullable=False)
    category_id: Mapped[int] = mapped_column(Integer, ForeignKey("categories.id"), nullable=False)
    allocated: Mapped[int] = mapped_column(BigInteger, default=0)   # planned amount for period
    carry_in: Mapped[int] = mapped_column(BigInteger, default=0)    # carried in from previous period
    protection_policy: Mapped[ProtectionPolicy] = mapped_column(
        SAEnum(ProtectionPolicy), default=ProtectionPolicy.spendable
    )
    # D027: signed sum of the corrections actually reflected in this (open) allocation, kept equal to
    # the sum of its budget_correction_entries. The original carry_in and carry-in movements are never
    # rewritten; this is the only place the effective budget differs from allocated + carry_in.
    correction_total: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0", nullable=False)

    period: Mapped["BudgetPeriod"] = relationship("BudgetPeriod", back_populates="allocations")
    movements: Mapped[list["BudgetMovement"]] = relationship(
        "BudgetMovement", back_populates="allocation"
    )

    @property
    def total_budget(self) -> int:
        """Effective budget A + C + J (J = reflected D027 corrections, 0 when none)."""
        return self.allocated + self.carry_in + (self.correction_total or 0)

    @property
    def effective_carry_in(self) -> int:
        return self.carry_in + (self.correction_total or 0)

    @property
    def recognized_expense(self) -> int:
        """Net usage: positive spending plus negative linked refunds. May be below 0."""
        return sum(
            m.amount for m in self.movements
            if m.kind == BudgetMovementKind.usage
        )

    @property
    def balance(self) -> int:
        """Signed balance S = A + C + J - U."""
        return self.total_budget - self.recognized_expense

    @property
    def remaining(self) -> int:
        return max(self.balance, 0)

    @property
    def overrun(self) -> int:
        return max(-self.balance, 0)


class BudgetMovement(Base):
    __tablename__ = "budget_movements"

    id: Mapped[int] = mapped_column(primary_key=True)
    allocation_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_allocations.id"), nullable=False)
    transaction_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)
    kind: Mapped[BudgetMovementKind] = mapped_column(SAEnum(BudgetMovementKind))
    # Signed integer. Positive normally; a usage row linked to a refund row (original_id set) is
    # negative (money received back in that period). Sums keep the sign, never clamped to 0.
    amount: Mapped[int] = mapped_column(BigInteger)
    note: Mapped[str | None] = mapped_column(String(200), nullable=True)

    allocation: Mapped["BudgetAllocation"] = relationship(
        "BudgetAllocation", back_populates="movements"
    )


# ── D027: close snapshots and correction history (append-only evidence) ──────────────────────

class BudgetCloseSnapshot(Base):
    """Facts of one allocation when its period was closed (source='close'), or the verified state
    recorded just before the first correction of an older, already closed period (source='baseline').
    A baseline is never presented as a close-time snapshot."""
    __tablename__ = "budget_close_snapshots"
    __table_args__ = (
        UniqueConstraint("allocation_id", name="uq_close_snapshot_allocation"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    allocation_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_allocations.id"), nullable=False)
    period_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_periods.id"), nullable=False)
    category_id: Mapped[int] = mapped_column(Integer, ForeignKey("categories.id"), nullable=False)
    allocated: Mapped[int] = mapped_column(BigInteger, nullable=False)
    carry_in: Mapped[int] = mapped_column(BigInteger, nullable=False)
    correction_total: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    usage: Mapped[int] = mapped_column(BigInteger, nullable=False)      # net usage U at that time
    balance: Mapped[int] = mapped_column(BigInteger, nullable=False)    # signed S = A + C + J - U
    protection_policy: Mapped[str] = mapped_column(String(20), nullable=False)
    carry_out: Mapped[int] = mapped_column(BigInteger, nullable=False)  # amount actually sent on
    source: Mapped[str] = mapped_column(String(16), nullable=False)     # 'close' | 'baseline'
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class BudgetCorrectionOperation(Base):
    """One saved transaction/usage operation. request_key (when sent) is unique and bound to the
    operation kind, target and input fingerprint, so a resend returns the first result."""
    __tablename__ = "budget_correction_operations"
    __table_args__ = (
        UniqueConstraint("request_key", name="uq_correction_operation_request_key"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    request_key: Mapped[str | None] = mapped_column(String(100), nullable=True)
    operation: Mapped[str] = mapped_column(String(16), nullable=False)   # create|update|delete|usage
    transaction_id: Mapped[int | None] = mapped_column(Integer, nullable=True)   # no FK: survives deletion
    fingerprint: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class BudgetCorrectionEvent(Base):
    """Per-category effect of one operation on a closed period's usage, and what was done with it."""
    __tablename__ = "budget_correction_events"

    id: Mapped[int] = mapped_column(primary_key=True)
    operation_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_correction_operations.id"), nullable=False)
    transaction_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    period_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_periods.id"), nullable=False)
    allocation_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_allocations.id"), nullable=False)
    category_id: Mapped[int] = mapped_column(Integer, ForeignKey("categories.id"), nullable=False)
    usage_before: Mapped[int] = mapped_column(BigInteger, nullable=False)
    usage_after: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False)      # applied|no_carry_effect|held
    hold_reason: Mapped[str | None] = mapped_column(String(40), nullable=True)
    message: Mapped[str | None] = mapped_column(String(300), nullable=True)
    balance_at_close: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    carry_out_at_close: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    corrected_balance: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    corrected_carry_out: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    target_period_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("budget_periods.id"), nullable=True)
    target_allocation_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("budget_allocations.id"), nullable=True)
    applied_amount: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    resolved_by_event_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class BudgetCorrectionEntry(Base):
    """A reflected (signed) correction added to an open allocation. Rows are only appended; a
    reversal is a new opposite row, never an edit or delete."""
    __tablename__ = "budget_correction_entries"

    id: Mapped[int] = mapped_column(primary_key=True)
    event_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_correction_events.id"), nullable=False)
    allocation_id: Mapped[int] = mapped_column(Integer, ForeignKey("budget_allocations.id"), nullable=False)
    amount: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
