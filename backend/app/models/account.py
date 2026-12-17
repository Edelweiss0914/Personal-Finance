from sqlalchemy import String, BigInteger, Date, DateTime, Boolean, Text, Enum as SAEnum
from sqlalchemy.orm import Mapped, mapped_column
from datetime import date, datetime
import enum
from app.core.database import Base


class AccountKind(str, enum.Enum):
    checking = "checking"
    savings = "savings"
    card = "card"
    other = "other"


class Account(Base):
    __tablename__ = "accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    kind: Mapped[AccountKind] = mapped_column(SAEnum(AccountKind))
    opening_balance: Mapped[int] = mapped_column(BigInteger, default=0)  # KRW integer
    opening_date: Mapped[date] = mapped_column(Date)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    include_in_spendable: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
