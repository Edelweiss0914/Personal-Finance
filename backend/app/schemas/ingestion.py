from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel, Field, model_validator
from app.models.ingestion import IngestionStatus


class TransferConfirm(BaseModel):
    """내부이체 후보 확정 요청. mode=create: 새 이체 기록, mode=link: 기존 이체에 연결."""
    from_account_id: int
    to_account_id: int
    amount: int = Field(gt=0)
    occurred_on: date
    mode: Literal["create", "link"] = "create"
    existing_transaction_id: int | None = None   # mode=link 에서만 사용
    allow_duplicate: bool = False                # mode=create: 같은 조건 이체가 있어도 별개 이체로 기록

    @model_validator(mode="after")
    def check_mode(self):
        if self.mode == "link":
            if self.existing_transaction_id is None:
                raise ValueError("existing_transaction_id required for link")
        elif self.existing_transaction_id is not None:
            raise ValueError("existing_transaction_id only allowed for link")
        return self


class ManualConfirm(BaseModel):
    """검토 중인 알림을 사용자가 확인한 유형·일자·계좌·분류로 일반 수입/지출로 등록한다."""
    kind: Literal["expense", "income"]
    amount: int = Field(gt=0)
    occurred_on: date
    account_id: int
    category_id: int | None = None
    memo: str | None = None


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
