import enum
from datetime import date, datetime
from sqlalchemy import BigInteger, Date, DateTime, String, Integer, ForeignKey, Boolean, Text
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
