import os
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.models.ingestion import IngestionStatus
from app.schemas.ingestion import NotificationIngest, IngestionEventRead, TransferConfirm
from app.services import ingestion_service
from app.services.notification_parser import parse_notification

router = APIRouter(prefix="/ingestion", tags=["ingestion"])


@router.post("/notifications", response_model=IngestionEventRead)
async def ingest_notification(data: NotificationIngest, db: AsyncSession = Depends(get_db)):
    """
    Receive a parsed card notification.
    Idempotent: same external_key returns existing record (HTTP 200).
    No raw card numbers or PII stored beyond merchant name + amount.
    """
    event, _ = await ingestion_service.ingest_notification(db, data)
    return event


@router.get("/notifications", response_model=list[IngestionEventRead])
async def list_notifications(
    status: IngestionStatus | None = None,
    db: AsyncSession = Depends(get_db),
):
    return await ingestion_service.list_events(db, status)


class RawNotification(BaseModel):
    title: str
    text: str
    app_package: str = ""
    token: str = ""


@router.post("/raw", response_model=IngestionEventRead)
async def ingest_raw_notification(body: RawNotification, db: AsyncSession = Depends(get_db)):
    """
    Accept raw Android notification text, parse it, auto-map account, and ingest.
    If WEBHOOK_TOKEN env var is set, token must match. Empty WEBHOOK_TOKEN = dev mode (skip auth).
    """
    webhook_token = os.getenv("WEBHOOK_TOKEN", "")
    if webhook_token and body.token != webhook_token:
        raise HTTPException(status_code=401, detail="Invalid webhook token")

    result = parse_notification(body.title, body.text, body.app_package)

    account_id = await ingestion_service.find_account_by_hint(db, result.account_hint)
    merchant_account_id = await ingestion_service.find_account_by_hint(db, result.merchant or "")
    is_internal = bool(merchant_account_id and merchant_account_id != account_id)

    data = NotificationIngest(
        source=result.source,
        external_key=result.external_key,
        merchant=result.merchant,
        amount=result.amount,
        approved_at=result.approved_at,
        is_cancel=result.is_cancel,
        is_income=result.is_income,
        is_internal_transfer=is_internal,
        account_id=account_id,
        raw_title=body.title,
        raw_text=body.text,
    )

    event, _ = await ingestion_service.ingest_notification(db, data)
    return event


@router.patch("/notifications/{event_id}/ignore", response_model=IngestionEventRead)
async def ignore_notification(event_id: int, db: AsyncSession = Depends(get_db)):
    """Mark an ingestion event as ignored (status=failed, review_note set)."""
    try:
        event = await ingestion_service.update_event_status(
            db, event_id, ingestion_service.IngestionStatus.failed, "ignored by user"
        )
    except ingestion_service.TransferConfirmError as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail)
    if event is None:
        raise HTTPException(status_code=404, detail="Event not found")
    return event


@router.post("/notifications/{event_id}/confirm-transfer", response_model=IngestionEventRead)
async def confirm_transfer(event_id: int, data: TransferConfirm, db: AsyncSession = Depends(get_db)):
    """내부이체 후보를 새 이체로 기록하거나 기존 이체에 연결하고 처리 완료로 바꾼다."""
    try:
        return await ingestion_service.confirm_transfer(db, event_id, data)
    except ingestion_service.TransferConfirmError as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail)
