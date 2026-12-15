import enum
from datetime import datetime
from sqlalchemy import DateTime, String, Integer, ForeignKey, Text, Enum as SAEnum, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column
from app.core.database import Base


class IngestionStatus(str, enum.Enum):
    pending = "pending"       # received, not yet processed
    processed = "processed"   # transaction created
    review = "review"         # could not auto-parse, needs manual review
    failed = "failed"         # processing error
    duplicate = "duplicate"   # deduplicated — already exists


class IngestionEvent(Base):
    __tablename__ = "ingestion_events"
    __table_args__ = (
        UniqueConstraint("external_key", name="uq_ingestion_external_key"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    source: Mapped[str] = mapped_column(String(100))          # e.g. "samsung_card", "kakao"
    external_key: Mapped[str] = mapped_column(String(200))    # dedup key (approval ID)
    merchant: Mapped[str | None] = mapped_column(String(200), nullable=True)
    amount: Mapped[int | None] = mapped_column(Integer, nullable=True)   # KRW
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    is_cancel: Mapped[bool] = mapped_column(default=False)
    raw_payload: Mapped[str | None] = mapped_column(Text, nullable=True)  # sanitized, no card numbers
    status: Mapped[IngestionStatus] = mapped_column(SAEnum(IngestionStatus), default=IngestionStatus.pending)
    created_transaction_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("transactions.id"), nullable=True)
    review_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
