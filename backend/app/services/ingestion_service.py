from datetime import datetime, timedelta, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update
from sqlalchemy.orm import selectinload
from sqlalchemy.exc import IntegrityError
from app.models.ingestion import IngestionEvent, IngestionStatus
from app.models.account import Account
from app.models.transaction import Transaction, TransactionKind, TransactionStatus, LedgerEntry
from app.schemas.ingestion import NotificationIngest, TransferConfirm
from app.schemas.transaction import TransferCreate
from app.services import transaction_service


# review_note 안의 ';' 구분 항목 중 이 값과 정확히 같은 항목이 있으면 내부이체 후보.
INTERNAL_TRANSFER_REVIEW_CODE = "internal_transfer_candidate"


# 같은 금액의 은행 출금·입금 알림이 이 시간 안에 서로 다른 내 계좌에서 오면 이체 후보 짝으로 본다.
PAIR_WINDOW = timedelta(minutes=5)
PAIR_SOURCES = {"kb_bank", "toss_bank"}
PAIRED_EVENT_PREFIX = "paired_event="


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _pair_note(other_event_id: int) -> str:
    return "; ".join([
        INTERNAL_TRANSFER_REVIEW_CODE,
        f"{PAIRED_EVENT_PREFIX}{other_event_id}",
        "같은 금액의 출금·입금 알림이 짝으로 보입니다. 내 계좌 간 이체라면 출금·입금 계좌를 확인한 뒤 거래 관리에서 이체로 확정하세요",
    ])


def _paired_event_id(note: str | None) -> int | None:
    for part in (note or "").split(";"):
        part = part.strip()
        if part.startswith(PAIRED_EVENT_PREFIX):
            try:
                return int(part[len(PAIRED_EVENT_PREFIX):])
            except ValueError:
                return None
    return None


async def _find_pair(db: AsyncSession, data: NotificationIngest) -> tuple[int, int] | None:
    """반대 방향·같은 금액·다른 계좌의 최근 자동 기록 알림이 정확히 1건일 때 (event_id, transaction_id)."""
    if (data.source not in PAIR_SOURCES or not data.amount or not data.account_id
            or data.is_cancel or data.is_internal_transfer):
        return None
    want = TransactionKind.expense if data.is_income else TransactionKind.income
    rows = (await db.execute(
        select(IngestionEvent, Transaction)
        .join(Transaction, Transaction.id == IngestionEvent.created_transaction_id)
        .where(
            IngestionEvent.status == IngestionStatus.processed,
            IngestionEvent.source.in_(PAIR_SOURCES),
            IngestionEvent.amount == data.amount,
            IngestionEvent.is_cancel == False,  # noqa: E712
            IngestionEvent.received_at >= _now() - PAIR_WINDOW,
            Transaction.kind == want,
            Transaction.status == TransactionStatus.normal,
        )
        .options(selectinload(Transaction.ledger_entries))
    )).all()
    found = [
        (ev.id, tx.id) for ev, tx in rows
        if len(tx.ledger_entries) == 1 and tx.ledger_entries[0].account_id != data.account_id
    ]
    return found[0] if len(found) == 1 else None


async def _release_pair(db: AsyncSession, pair: tuple[int, int], new_event_id: int) -> bool:
    """짝 알림이 자동 기록한 거래를 되돌리고 두 알림을 이체 후보로 검토 대기에 둔다. 되돌릴 수 없으면 False."""
    partner_id, tx_id = pair
    try:
        await transaction_service.delete_transaction(db, tx_id)
    except transaction_service.RefundError:
        return False
    for eid, other in ((partner_id, new_event_id), (new_event_id, partner_id)):
        await db.execute(
            update(IngestionEvent).where(IngestionEvent.id == eid).values(
                status=IngestionStatus.review, created_transaction_id=None, review_note=_pair_note(other),
            )
        )
    await db.commit()
    return True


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

    pair = None if data.is_internal_transfer else await _find_pair(db, data)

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
    elif pair is not None and await _release_pair(db, pair, event.id):
        # 짝 알림과 함께 이체 후보로 전환됨(자동 기록 없음). 최신 상태를 다시 읽는다.
        await db.refresh(event)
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


class TransferConfirmError(Exception):
    """확정 요청 거절. detail 은 문자열 또는 구조화된 dict(기존 이체 후보 등)."""

    def __init__(self, status_code: int, detail):
        super().__init__(str(detail))
        self.status_code = status_code
        self.detail = detail


def is_transfer_candidate_note(note: str | None) -> bool:
    return INTERNAL_TRANSFER_REVIEW_CODE in [p.strip() for p in (note or "").split(";")]


def _candidate_info(tx: Transaction, from_id: int, to_id: int) -> dict:
    return {
        "id": tx.id, "amount": tx.amount, "occurred_on": tx.occurred_on.isoformat(),
        "from_account_id": from_id, "to_account_id": to_id,
        "merchant": tx.merchant, "memo": tx.memo,
    }


async def confirm_transfer(db: AsyncSession, event_id: int, data: TransferConfirm) -> IngestionEvent:
    """검토 중인 내부이체 후보를 새 이체 기록 또는 기존 이체 연결로 확정한다. 한 번에 저장/되돌림."""
    event = (await db.execute(select(IngestionEvent).where(IngestionEvent.id == event_id))).scalar_one_or_none()
    if event is None:
        raise TransferConfirmError(404, "Event not found")
    if event.status != IngestionStatus.review or event.created_transaction_id is not None:
        raise TransferConfirmError(409, "이미 처리된 항목입니다. 추가로 기록하지 않았습니다")
    if not is_transfer_candidate_note(event.review_note):
        raise TransferConfirmError(422, "내부이체 후보가 아닌 항목은 이체로 확정할 수 없습니다")
    if event.is_cancel:
        raise TransferConfirmError(422, "취소 표시가 있는 항목은 이체로 확정할 수 없습니다")
    if data.from_account_id == data.to_account_id:
        raise TransferConfirmError(422, "출금계좌와 입금계좌는 서로 달라야 합니다")
    ids = {data.from_account_id, data.to_account_id}
    active = (await db.execute(select(Account.id).where(Account.id.in_(ids), Account.active == True))).scalars().all()  # noqa: E712
    if set(active) != ids:
        raise TransferConfirmError(422, "존재하며 사용 중인 계좌만 선택할 수 있습니다")

    f, t = data.from_account_id, data.to_account_id
    if data.mode == "link":
        tx = await transaction_service.get_transaction(db, data.existing_transaction_id)
        if tx is None:
            raise TransferConfirmError(404, "연결할 거래를 찾을 수 없습니다")
        if not transaction_service.is_transfer_match(tx, f, t, data.amount, data.occurred_on):
            raise TransferConfirmError(422, "선택한 거래가 출금·입금 계좌, 금액, 발생일이 같은 정상 이체가 아닙니다")
        tx_id = tx.id
    else:
        if not data.allow_duplicate:
            matches = await transaction_service.find_matching_transfers(db, f, t, data.amount, data.occurred_on)
            if matches:
                raise TransferConfirmError(409, {
                    "code": "existing_transfer",
                    "message": "같은 계좌 방향·금액·발생일의 기존 이체가 있습니다. 기존 이체에 연결하거나 별개 이체임을 확인하세요",
                    "candidates": [_candidate_info(m, f, t) for m in matches],
                })
        try:
            tx = await transaction_service.create_transfer(
                db,
                TransferCreate(amount=data.amount, occurred_on=data.occurred_on, from_account_id=f, to_account_id=t),
                commit=False,
            )
            tx_id = tx.id
        except Exception:
            await db.rollback()
            raise

    try:
        event.created_transaction_id = tx_id
        event.status = IngestionStatus.processed
        pid = _paired_event_id(event.review_note)
        if pid is not None:
            partner = (await db.execute(select(IngestionEvent).where(IngestionEvent.id == pid))).scalar_one_or_none()
            if (partner is not None and partner.status == IngestionStatus.review
                    and partner.created_transaction_id is None and is_transfer_candidate_note(partner.review_note)):
                partner.created_transaction_id = tx_id
                partner.status = IngestionStatus.processed
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    await db.refresh(event)
    return event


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
    if (
        status == IngestionStatus.failed
        and event.status == IngestionStatus.processed
        and event.created_transaction_id is not None
        and is_transfer_candidate_note(event.review_note)
    ):
        raise TransferConfirmError(409, "이미 이체로 처리된 항목은 무시할 수 없습니다")
    event.status = status
    if review_note is not None:
        event.review_note = review_note
    await db.commit()
    await db.refresh(event)
    return event
