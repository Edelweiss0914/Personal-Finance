import enum
from datetime import date, datetime
from sqlalchemy import BigInteger, Date, DateTime, String, Integer, ForeignKey, Boolean, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column
from app.core.database import Base


class Subscription(Base):
    __tablename__ = "subscriptions"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    expected_amount: Mapped[int] = mapped_column(BigInteger)
    recurrence: Mapped[str] = mapped_column(String(20), default="monthly")  # monthly/yearly
    next_due: Mapped[date | None] = mapped_column(Date, nullable=True)
    payment_day: Mapped[int | None] = mapped_column(Integer, nullable=True)  # day of month
    account_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("accounts.id"), nullable=True)
    # linked_transaction_id: set when actual charge is recorded (prevents double-reservation)
    linked_transaction_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class PaymentPlan(Base):
    """회차별 납부 예정. 표시 전용이며 소비·채무·원장·예산·의무 합계에 들어가지 않는다."""
    __tablename__ = "payment_plans"
    __table_args__ = (
        UniqueConstraint("transaction_id", name="uq_payment_plan_transaction"),
        UniqueConstraint("subscription_id", "due_date", name="uq_payment_plan_sub_due"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    expected_amount: Mapped[int] = mapped_column(BigInteger)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    subscription_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("subscriptions.id"), nullable=True)
    transaction_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
