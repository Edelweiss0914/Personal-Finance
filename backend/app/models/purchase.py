import enum
from datetime import date, datetime
from sqlalchemy import BigInteger, Date, DateTime, String, Integer, ForeignKey, Text, Enum as SAEnum
from sqlalchemy.orm import Mapped, mapped_column
from app.core.database import Base


class PurchaseGoalStatus(str, enum.Enum):
    wishlist = "wishlist"
    planned = "planned"
    purchased = "purchased"
    cancelled = "cancelled"


class PurchaseGoal(Base):
    __tablename__ = "purchase_goals"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    price: Mapped[int] = mapped_column(BigInteger)
    priority: Mapped[int] = mapped_column(Integer, default=0)  # lower = higher priority
    target_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[PurchaseGoalStatus] = mapped_column(SAEnum(PurchaseGoalStatus), default=PurchaseGoalStatus.wishlist)
    purchased_transaction_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
