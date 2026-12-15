from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from app.models.ingestion import IngestionEvent, IngestionStatus
from app.models.transaction import Transaction, TransactionKind, TransactionStatus, LedgerEntry
from app.schemas.ingestion import NotificationIngest


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def ingest_notification(db: AsyncSession, data: NotificationIngest) -> tuple[IngestionEvent, bool]:
    """
    Returns (event, is_new).
    If external_key already exists, returns existing event with is_new=False (dedup).
    If parseable (amount + account_id), creates a transaction automatically.
    Otherwise sets status=review.
    """
    # Check duplicate
    result = await db.execute(
        select(IngestionEvent).where(IngestionEvent.external_key == data.external_key)
    )
    existing = result.scalar_one_or_none()
    if existing is not None:
        return existing, False

    # Build sanitized payload (no raw card numbers — only structured fields)
    sanitized = f"source={data.source} merchant={data.merchant} amount={data.amount} key={data.external_key}"

    event = IngestionEvent(
        source=data.source,
        external_key=data.external_key,
        merchant=data.merchant,
        amount=data.amount,
        approved_at=data.approved_at,
        is_cancel=data.is_cancel,
        raw_payload=sanitized,
        status=IngestionStatus.pending,
        received_at=_now(),
    )
    db.add(event)
    await db.flush()

    # Auto-process if parseable
    if data.amount and data.account_id and not data.is_cancel:
        tx = Transaction(
            kind=TransactionKind.expense,
            amount=data.amount,
            occurred_on=(data.approved_at or _now()).date(),
            merchant=data.merchant,
            status=TransactionStatus.normal,
            created_at=_now(),
        )
        db.add(tx)
        await db.flush()

        entry = LedgerEntry(
            transaction_id=tx.id,
            account_id=data.account_id,
            signed_amount=-data.amount,
        )
        db.add(entry)

        event.created_transaction_id = tx.id
        event.status = IngestionStatus.processed
    else:
        event.status = IngestionStatus.review
        reason_parts = []
        if not data.amount:
            reason_parts.append("amount missing")
        if not data.account_id:
            reason_parts.append("account_id missing — manual review required")
        if data.is_cancel:
            reason_parts.append("cancellation — manual matching required")
        event.review_note = "; ".join(reason_parts)

    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        # Race condition: another request inserted same key
        result2 = await db.execute(
            select(IngestionEvent).where(IngestionEvent.external_key == data.external_key)
        )
        existing2 = result2.scalar_one()
        return existing2, False

    await db.refresh(event)
    return event, True


async def list_events(db: AsyncSession, status: IngestionStatus | None = None) -> list[IngestionEvent]:
    q = select(IngestionEvent).order_by(IngestionEvent.received_at.desc())
    if status:
        q = q.where(IngestionEvent.status == status)
    result = await db.execute(q)
    return list(result.scalars().all())
