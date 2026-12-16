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

    period: Mapped["BudgetPeriod"] = relationship("BudgetPeriod", back_populates="allocations")
    movements: Mapped[list["BudgetMovement"]] = relationship(
        "BudgetMovement", back_populates="allocation"
    )

    @property
    def total_budget(self) -> int:
        return self.allocated + self.carry_in

    @property
    def recognized_expense(self) -> int:
        """Net usage: positive spending plus negative linked refunds. May be below 0."""
        return sum(
            m.amount for m in self.movements
            if m.kind == BudgetMovementKind.usage
        )

    @property
    def remaining(self) -> int:
        return max(self.total_budget - self.recognized_expense, 0)

    @property
    def overrun(self) -> int:
        return max(self.recognized_expense - self.total_budget, 0)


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
