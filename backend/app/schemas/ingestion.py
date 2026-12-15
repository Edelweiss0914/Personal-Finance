from datetime import datetime
from pydantic import BaseModel
from app.models.ingestion import IngestionStatus


class NotificationIngest(BaseModel):
    source: str                    # "samsung_card" / "kakao" etc.
    external_key: str              # unique approval identifier
    merchant: str | None = None
    amount: int | None = None      # KRW positive integer
    approved_at: datetime | None = None
    is_cancel: bool = False
    is_income: bool = False
    is_internal_transfer: bool = False
    account_id: int | None = None
    raw_title: str | None = None   # original notification title (for debugging)
    raw_text: str | None = None    # original notification text (for debugging)


class IngestionEventRead(BaseModel):
    id: int
    source: str
    external_key: str
    merchant: str | None
    amount: int | None
    approved_at: datetime | None
    is_cancel: bool
    status: IngestionStatus
    created_transaction_id: int | None
    review_note: str | None
    raw_payload: str | None
    received_at: datetime
    model_config = {"from_attributes": True}
