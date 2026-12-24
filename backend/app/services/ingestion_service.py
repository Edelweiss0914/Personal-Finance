from datetime import datetime, timedelta, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update
from sqlalchemy.orm import selectinload
from sqlalchemy.exc import IntegrityError
from app.models.ingestion import IngestionEvent, IngestionStatus
from app.models.account import Account
from app.models.transaction import Transaction, TransactionKind, TransactionStatus, LedgerEntry
from app.schemas.ingestion import NotificationIngest, TransferConfirm, ManualConfirm
from app.schemas.transaction import TransferCreate, TransactionCreate
from app.models.category import Category
from app.services import transaction_service


# review_note 안의 ';' 구분 항목 중 이 값과 정확히 같은 항목이 있으면 내부이체 후보.
INTERNAL_TRANSFER_REVIEW_CODE = "internal_transfer_candidate"


# 같은 금액의 은행 출금·입금 알림이 이 시간 안에 서로 다른 내 계좌에서 오면 이체 후보 짝으로 본다.
PAIR_WINDOW = timedelta(minutes=5)
PAIR_SOURCES = {"kb_bank", "toss_bank"}
PAIRED_EVENT_PREFIX = "paired_event="
# 알림이 스스로 기록한 거래에만 붙는 표식(raw_payload 끝). 수동 확정·수정된 거래는 이 표식이 없거나
# 기록값이 달라, 짝 알림이 와도 원장에서 되돌리지 않는다.
AUTO_RECORDED_MARK = " auto_recorded=1"


def _is_untouched_auto_record(ev: IngestionEvent, tx: Transaction) -> bool:
    """이 이벤트가 만든 거래가 자동 기록 그대로(수동확정·수정 흔적 없음)인지 확인한다."""
    payload = ev.raw_payload or ""
    if not payload.endswith(AUTO_RECORDED_MARK) or ev.approved_at is None:
        return False
    return (
        tx.amount == ev.amount and tx.occurred_on == ev.approved_at.date()
        and tx.merchant == ev.merchant and tx.category_id is None and not tx.memo
        and tx.original_id is None
    )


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
    # 날짜가 없는 알림은 어떤 기존 거래와도 짝으로 보지 않는다(검토에서 날짜를 입력해 확정).
    if (data.source not in PAIR_SOURCES or not data.amount or not data.account_id
            or data.is_cancel or data.is_internal_transfer or data.approved_at is None):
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
        and _is_untouched_auto_record(ev, tx)
    ]
    return found[0] if len(found) == 1 else None


async def _release_pair(db: AsyncSession, pair: tuple[int, int], new_event_id: int) -> bool:
    """짝 알림이 자동 기록한 거래를 되돌리고 두 알림을 이체 후보로 검토 대기에 둔다. 되돌릴 수 없으면 False."""
    partner_id, tx_id = pair
    try:
        # No commit here: deleting the partner's auto-recorded transaction and turning both events
        # into transfer candidates are ONE unit, committed (or rolled back) by the caller.
        await transaction_service.delete_transaction(db, tx_id, commit=False)
    except transaction_service.RefundError:
        return False       # rejected before anything was changed
    try:
        for eid, other in ((partner_id, new_event_id), (new_event_id, partner_id)):
            await db.execute(
                update(IngestionEvent).where(IngestionEvent.id == eid).values(
                    status=IngestionStatus.review, created_transaction_id=None, review_note=_pair_note(other),
                )
            )
    except BaseException:
        await db.rollback()      # the partner's transaction removal and the new event go back together
        raise
    return True


async def ingest_notification(db: AsyncSession, data: NotificationIngest) -> tuple[IngestionEvent, bool]:
    """
    Returns (event, is_new).
    If external_key already exists, returns existing event with is_new=False (dedup).
    If parseable (amount + account_id), creates a transaction automatically.
    Otherwise sets status=review.
    """
    # Shared lock before the first read: the pair search, the partner's transaction removal and
    # the new event are one serialised unit (PostgreSQL; no-op on SQLite).
    await transaction_service.acquire_financial_lock(db)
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
    elif data.amount and data.account_id and not data.is_cancel and data.approved_at is not None:
        kind = (
            TransactionKind.internal_transfer if data.is_internal_transfer
            else TransactionKind.income if data.is_income
            else TransactionKind.expense
        )
        signed = data.amount if data.is_income else -data.amount

        tx = Transaction(
            kind=kind,
            amount=data.amount,
            occurred_on=data.approved_at.date(),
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
        event.raw_payload = (event.raw_payload or "") + AUTO_RECORDED_MARK
    else:
        event.status = IngestionStatus.review
        reason_parts = []
        if not data.amount:
            reason_parts.append("amount missing")
        if not data.account_id:
            reason_parts.append("account_id missing — manual review required")
        if data.approved_at is None:
            reason_parts.append("approved_at missing — 사용자가 거래 일자를 입력해야 합니다")
        if data.is_cancel:
            reason_parts.append("cancellation — manual matching required; 원거래 환불 확인이 필요하며 새 지출로 등록하지 않았습니다")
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
    # Shared lock BEFORE the first read, so two confirmations of the same pair serialise and the
    # second one sees the first one's result (PostgreSQL; no-op on SQLite).
    await transaction_service.acquire_financial_lock(db)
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


async def confirm_manual(db: AsyncSession, event_id: int, data: ManualConfirm) -> IngestionEvent:
    """검토 알림을 사용자가 확인한 유형·일자·계좌·분류로 등록한다. 이벤트 닫기와 새 거래는 한 번에 저장/되돌림."""
    # Shared lock BEFORE the first read: repeated / concurrent confirmations serialise, so exactly
    # one transaction survives (PostgreSQL; no-op on SQLite).
    await transaction_service.acquire_financial_lock(db)
    event = (await db.execute(select(IngestionEvent).where(IngestionEvent.id == event_id))).scalar_one_or_none()
    if event is None:
        raise TransferConfirmError(404, "Event not found")
    if event.status != IngestionStatus.review or event.created_transaction_id is not None:
        raise TransferConfirmError(409, "이미 처리된 항목입니다. 추가로 기록하지 않았습니다")
    if is_transfer_candidate_note(event.review_note):
        raise TransferConfirmError(422, "내부이체 후보는 이체 확정으로만 처리할 수 있습니다")
    if event.is_cancel:
        raise TransferConfirmError(422, "취소 알림은 새 거래로 등록할 수 없습니다. 원거래의 환불 확인이 필요합니다")
    acct = (await db.execute(select(Account.id).where(Account.id == data.account_id, Account.active == True))).scalar_one_or_none()  # noqa: E712
    if acct is None:
        raise TransferConfirmError(422, "존재하며 사용 중인 계좌만 선택할 수 있습니다")
    if data.category_id is not None:
        cat = await db.get(Category, data.category_id)
        if cat is None or not cat.active or str(getattr(cat.kind, "value", cat.kind)) != data.kind:
            raise TransferConfirmError(422, "선택한 분류를 사용할 수 없습니다")
    try:
        tx = await transaction_service.create_transaction(
            db,
            TransactionCreate(
                kind=data.kind, amount=data.amount, occurred_on=data.occurred_on,
                account_id=data.account_id, category_id=data.category_id,
                merchant=event.merchant, memo=data.memo,
            ),
            commit=False,
        )
        event.created_transaction_id = tx.id
        event.status = IngestionStatus.processed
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
    # Same shared lock as confirm_manual/confirm_transfer, BEFORE the first read: ignore and confirm of
    # one event serialise and the loser re-reads the winner's state (PostgreSQL; no-op on SQLite).
    await transaction_service.acquire_financial_lock(db)
    result = await db.execute(
        select(IngestionEvent).where(IngestionEvent.id == event_id).execution_options(populate_existing=True)
    )
    event = result.scalar_one_or_none()
    if event is None:
        await db.rollback()
        return None
    if (
        status == IngestionStatus.failed
        and event.status == IngestionStatus.processed
        and event.created_transaction_id is not None
    ):
        transfer = is_transfer_candidate_note(event.review_note)    # read BEFORE the rollback expires the row
        await db.rollback()
        if transfer:
            raise TransferConfirmError(409, "이미 이체로 처리된 항목은 무시할 수 없습니다")
        raise TransferConfirmError(409, "이미 거래로 처리된 항목은 무시할 수 없습니다. 거래 관리에서 거래를 확인하세요")
    event.status = status
    if review_note is not None:
        event.review_note = review_note
    await db.commit()
    await db.refresh(event)
    return event
