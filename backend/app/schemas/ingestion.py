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
    # raw_payload intentionally NOT accepted from client — server constructs it
    # account_id: if provided, auto-create transaction on this account
    account_id: int | None = None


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
    received_at: datetime
    model_config = {"from_attributes": True}
