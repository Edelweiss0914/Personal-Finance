import enum
from datetime import date, datetime
from sqlalchemy import BigInteger, Date, DateTime, String, Integer, ForeignKey, Enum as SAEnum, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.core.database import Base


class TransactionKind(str, enum.Enum):
    income = "income"
    expense = "expense"
    internal_transfer = "internal_transfer"
    card_payment = "card_payment"


class TransactionStatus(str, enum.Enum):
    normal = "normal"
    cancelled = "cancelled"
    partial_refund = "partial_refund"


class Transaction(Base):
    __tablename__ = "transactions"

    id: Mapped[int] = mapped_column(primary_key=True)
    kind: Mapped[TransactionKind] = mapped_column(SAEnum(TransactionKind))
    amount: Mapped[int] = mapped_column(BigInteger)  # KRW positive integer
    occurred_on: Mapped[date] = mapped_column(Date)
    category_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("categories.id"), nullable=True)
    merchant: Mapped[str | None] = mapped_column(String(200), nullable=True)
    memo: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[TransactionStatus] = mapped_column(SAEnum(TransactionStatus), default=TransactionStatus.normal)
    original_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

    ledger_entries: Mapped[list["LedgerEntry"]] = relationship("LedgerEntry", back_populates="transaction")


class LedgerEntry(Base):
    __tablename__ = "ledger_entries"

    id: Mapped[int] = mapped_column(primary_key=True)
    transaction_id: Mapped[int] = mapped_column(Integer, ForeignKey("transactions.id"))
    account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id"))
    signed_amount: Mapped[int] = mapped_column(BigInteger)  # negative = debit, positive = credit

    transaction: Mapped["Transaction"] = relationship("Transaction", back_populates="ledger_entries")
