import enum
from datetime import date, datetime
from sqlalchemy import BigInteger, Boolean, Date, DateTime, String, Integer, ForeignKey, Enum as SAEnum, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.core.database import Base


class StatementStatus(str, enum.Enum):
    pending = "pending"       # accumulating charges
    billed = "billed"         # statement issued, awaiting payment
    paid = "paid"             # fully paid
    partial = "partial"       # partially paid


class Card(Base):
    __tablename__ = "cards"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    liability_account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id"))
    settlement_account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id"))
    payment_day: Mapped[int] = mapped_column(Integer)  # day of month, e.g. 13
    active: Mapped[bool] = mapped_column(default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

    statements: Mapped[list["CardStatement"]] = relationship("CardStatement", back_populates="card")


class CardStatement(Base):
    __tablename__ = "card_statements"

    id: Mapped[int] = mapped_column(primary_key=True)
    card_id: Mapped[int] = mapped_column(Integer, ForeignKey("cards.id"))
    cycle_start: Mapped[date] = mapped_column(Date)
    cycle_end: Mapped[date] = mapped_column(Date)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    billed_amount: Mapped[int] = mapped_column(BigInteger, default=0)
    paid_amount: Mapped[int] = mapped_column(BigInteger, default=0)
    status: Mapped[StatementStatus] = mapped_column(SAEnum(StatementStatus), default=StatementStatus.pending)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

    # 명세서 확정 시점의 계좌 기준(0015). 카드 설정을 나중에 바꿔도 이 값은 바뀌지 않는다.
    liability_account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id"))
    settlement_account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id"))
    # True = 0015 이관 때 '당시 카드가 참조하던 현재 값'을 복사한 행. 과거 실제 계좌를 복원한 것이 아니다.
    account_basis_legacy: Mapped[bool] = mapped_column(Boolean, default=False)

    card: Mapped["Card"] = relationship("Card", back_populates="statements")
    items: Mapped[list["CardStatementItem"]] = relationship("CardStatementItem", back_populates="statement")

    @property
    def remaining_amount(self) -> int:
        return max(self.billed_amount - self.paid_amount, 0)


class CardStatementItem(Base):
    __tablename__ = "card_statement_items"
    __table_args__ = (
        UniqueConstraint("statement_id", "transaction_id", name="uq_stmt_item"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    statement_id: Mapped[int] = mapped_column(Integer, ForeignKey("card_statements.id"))
    transaction_id: Mapped[int] = mapped_column(Integer, ForeignKey("transactions.id"))
    amount: Mapped[int] = mapped_column(BigInteger)  # 환불 차감은 음수. 납부 링크는 납부 금액
    # 청구 구성 유형: lump_sum | installment_principal | installment_fee | annual_fee | refund_deduction
    # NULL = 구형 행(종전 승인·납부 규칙으로 읽는다. 추정 이관하지 않는다)
    charge_kind: Mapped[str | None] = mapped_column(String(30), nullable=True)
    # 할부수수료가 가리키는 원승인 거래
    installment_origin_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)

    statement: Mapped["CardStatement"] = relationship("CardStatement", back_populates="items")
