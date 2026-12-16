from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from app.models.ingestion import IngestionEvent, IngestionStatus
from app.models.account import Account
from app.models.transaction import Transaction, TransactionKind, TransactionStatus, LedgerEntry
from app.schemas.ingestion import NotificationIngest


# review_note 안의 ';' 구분 항목 중 이 값과 정확히 같은 항목이 있으면 내부이체 후보.
INTERNAL_TRANSFER_REVIEW_CODE = "internal_transfer_candidate"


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

    # Build sanitized payload
    sanitized = f"title={data.raw_title!r} text={data.raw_text!r} source={data.source} merchant={data.merchant} amount={data.amount}"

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
    if data.is_internal_transfer:
        # 내부이체 후보: 한쪽 계좌만 기록하지 않고 검토 대기. 기계 판별용 코드는 ';' 구분 항목 전체 일치로 확인.
        event.status = IngestionStatus.review
        reason_parts = [INTERNAL_TRANSFER_REVIEW_CODE, "내 계좌 간 이체로 보입니다. 출금·입금 계좌를 확인한 뒤 거래 관리에서 이체로 기록하세요"]
        if data.is_cancel:
            reason_parts.append("cancellation — manual matching required")
        event.review_note = "; ".join(reason_parts)
    elif data.amount and data.account_id and not data.is_cancel:
        kind = (
            TransactionKind.internal_transfer if data.is_internal_transfer
            else TransactionKind.income if data.is_income
            else TransactionKind.expense
        )
        signed = data.amount if data.is_income else -data.amount

        tx = Transaction(
            kind=kind,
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
            signed_amount=signed,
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


async def find_account_by_hint(db: AsyncSession, hint: str) -> int | None:
    """
    Return account.id where hint (lowercased) appears in account.name (lowercased).
    Returns None if 0 or 2+ matches (ambiguous).
    """
    if not hint:
        return None
    result = await db.execute(select(Account).where(Account.active == True))
    accounts = list(result.scalars().all())
    h = hint.lower()
    matches = [a for a in accounts if h in a.name.lower()]
    if len(matches) == 1:
        return matches[0].id
    return None


async def update_event_status(
    db: AsyncSession,
    event_id: int,
    status: IngestionStatus,
    review_note: str | None = None,
) -> IngestionEvent | None:
    result = await db.execute(select(IngestionEvent).where(IngestionEvent.id == event_id))
    event = result.scalar_one_or_none()
    if event is None:
        return None
    event.status = status
    if review_note is not None:
        event.review_note = review_note
    await db.commit()
    await db.refresh(event)
    return event
