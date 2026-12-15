from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.models.ingestion import IngestionStatus
from app.schemas.ingestion import NotificationIngest, IngestionEventRead
from app.services import ingestion_service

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
