from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from app.models.account import Account
from app.models.card import Card, CardStatement, CardStatementItem, StatementStatus
from app.models.transaction import Transaction, TransactionKind, TransactionStatus
from app.schemas.card import (
    ApprovalCandidate, CardCreate, CardStatementCreate, CardStatementItemRead, CardStatementRead,
    PaymentCandidate, RefundEventRead, StatementCandidates, StatementPaymentCreate,
)
from app.schemas.transaction import TransactionCreate
from app.services import transaction_service


class CardError(Exception):
    """Request rejected; nothing was saved. Carries the HTTP status and a user-facing reason."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _won(n: int) -> str:
    return f"{n:,}원"


async def create_card(db: AsyncSession, data: CardCreate) -> Card:
    card = Card(
        name=data.name,
        liability_account_id=data.liability_account_id,
        settlement_account_id=data.settlement_account_id,
        payment_day=data.payment_day,
        active=True,
        created_at=_now(),
    )
    db.add(card)
    await db.commit()
    await db.refresh(card)
    return card


async def list_cards(db: AsyncSession) -> list[Card]:
    result = await db.execute(select(Card).where(Card.active == True))
    return list(result.scalars().all())


# ── helpers ───────────────────────────────────────────────────────────────────

async def _get_card(db: AsyncSession, card_id: int) -> Card:
    card = await db.get(Card, card_id)
    if card is None or not card.active:
        raise CardError(404, "카드를 찾을 수 없습니다.")
    return card


async def _mapping_error(db: AsyncSession, card: Card) -> str | None:
    """Same liability account on several active cards: never pick one arbitrarily."""
    result = await db.execute(
        select(Card.id).where(Card.active == True, Card.liability_account_id == card.liability_account_id, Card.id != card.id)
    )
    if result.first() is not None:
        return "같은 채무 계좌를 쓰는 카드가 둘 이상이라 어느 카드의 승인인지 판단할 수 없습니다. 카드 설정을 먼저 확인하세요."
    return None


async def _load_statement(db: AsyncSession, stmt_id: int) -> CardStatement:
    result = await db.execute(
        select(CardStatement)
        .where(CardStatement.id == stmt_id)
        .options(selectinload(CardStatement.items))
        .execution_options(populate_existing=True)
    )
    return result.scalar_one()


async def _load_txs(db: AsyncSession, ids: list[int]) -> dict[int, Transaction]:
    ids = sorted(set(ids))
    if not ids:
        return {}
    result = await db.execute(
        select(Transaction).where(Transaction.id.in_(ids))
        .options(selectinload(Transaction.ledger_entries))
        .execution_options(populate_existing=True)
    )
    return {t.id: t for t in result.scalars().all()}


def _approval_ledger_ok(tx: Transaction, liability_id: int) -> bool:
    return (
        tx.kind == TransactionKind.expense
        and len(tx.ledger_entries) == 1
        and tx.ledger_entries[0].account_id == liability_id
        and tx.ledger_entries[0].signed_amount == -tx.amount
    )


def _payment_ledger_ok(tx: Transaction, settlement_id: int, liability_id: int) -> bool:
    if tx.kind != TransactionKind.card_payment or len(tx.ledger_entries) != 2 or settlement_id == liability_id:
        return False
    return {e.account_id: e.signed_amount for e in tx.ledger_entries} == {settlement_id: -tx.amount, liability_id: tx.amount}


def _apply_status(stmt: CardStatement) -> None:
    if stmt.billed_amount > 0 and stmt.paid_amount >= stmt.billed_amount:
        stmt.status = StatementStatus.paid
    elif stmt.paid_amount > 0:
        stmt.status = StatementStatus.partial
    else:
        stmt.status = StatementStatus.billed


async def _used_transaction_ids(db: AsyncSession, ids: list[int]) -> set[int]:
    if not ids:
        return set()
    result = await db.execute(select(CardStatementItem.transaction_id).where(CardStatementItem.transaction_id.in_(ids)))
    return {r[0] for r in result.all()}


# ── read model ────────────────────────────────────────────────────────────────

async def _to_read(db: AsyncSession, stmts: list[CardStatement]) -> list[CardStatementRead]:
    if not stmts:
        return []
    card_ids = {s.card_id for s in stmts}
    cards = {c.id: c for c in (await db.execute(select(Card).where(Card.id.in_(card_ids)))).scalars().all()}
    txs = await _load_txs(db, [i.transaction_id for s in stmts for i in s.items])
    approval_ids = [t.id for t in txs.values() if t.kind != TransactionKind.card_payment]
    refunds: dict[int, list[Transaction]] = {}
    if approval_ids:
        result = await db.execute(
            select(Transaction).where(Transaction.original_id.in_(approval_ids)).order_by(Transaction.occurred_on, Transaction.id)
        )
        for r in result.scalars().all():
            refunds.setdefault(r.original_id, []).append(r)

    def naive(d: datetime) -> datetime:
        return d.replace(tzinfo=None) if d.tzinfo else d

    out: list[CardStatementRead] = []
    for s in stmts:
        card = cards.get(s.card_id)
        approvals: list[CardStatementItemRead] = []
        payments: list[CardStatementItemRead] = []
        for i in sorted(s.items, key=lambda x: x.id):
            tx = txs.get(i.transaction_id)
            is_payment = tx is not None and tx.kind == TransactionKind.card_payment
            item = CardStatementItemRead(
                id=i.id, transaction_id=i.transaction_id, amount=i.amount,
                kind=tx.kind.value if tx else None,
                occurred_on=tx.occurred_on if tx else None,
                merchant=tx.merchant if tx else None,
                active=(tx.status == TransactionStatus.normal) if (tx and is_payment) else True,
            )
            (payments if is_payment else approvals).append(item)
        approval_total = sum(i.amount for i in approvals)
        payment_total = sum(i.amount for i in payments if i.active)
        events: list[RefundEventRead] = []
        for i in approvals:
            for r in refunds.get(i.transaction_id, []):
                events.append(RefundEventRead(
                    original_transaction_id=i.transaction_id, refund_transaction_id=r.id,
                    occurred_on=r.occurred_on, amount=r.amount,
                    after_confirmation=naive(r.created_at) > naive(s.created_at),
                ))
        events.sort(key=lambda e: (e.occurred_on, e.refund_transaction_id))
        out.append(CardStatementRead(
            id=s.id, card_id=s.card_id, cycle_start=s.cycle_start, cycle_end=s.cycle_end, due_date=s.due_date,
            billed_amount=s.billed_amount, paid_amount=s.paid_amount, remaining_amount=s.remaining_amount,
            status=s.status, created_at=s.created_at,
            items=approvals + payments, approval_items=approvals, payment_items=payments,
            liability_account_id=card.liability_account_id if card else None,
            settlement_account_id=card.settlement_account_id if card else None,
            approval_total=approval_total, payment_link_total=payment_total,
            difference=s.billed_amount - approval_total,
            reconciled=s.status != StatementStatus.pending and bool(approvals) and s.billed_amount == approval_total,
            payment_unconfirmed=s.paid_amount != payment_total,
            payment_link_version=",".join(str(i.transaction_id) for i in payments) + f"|{s.paid_amount}",
            refund_events=events,
            refund_recheck_required=any(e.after_confirmation for e in events),
        ))
    return out


async def _read_one(db: AsyncSession, stmt_id: int) -> CardStatementRead:
    return (await _to_read(db, [await _load_statement(db, stmt_id)]))[0]


async def list_statements(db: AsyncSession, card_id: int | None = None) -> list[CardStatementRead]:
    q = select(CardStatement).options(selectinload(CardStatement.items))
    if card_id:
        q = q.where(CardStatement.card_id == card_id)
    result = await db.execute(q.order_by(CardStatement.due_date.desc(), CardStatement.id.desc()))
    return await _to_read(db, list(result.scalars().all()))


# ── candidates ────────────────────────────────────────────────────────────────

async def statement_candidates(db: AsyncSession, card_id: int, cycle_start=None, cycle_end=None) -> StatementCandidates:
    card = await _get_card(db, card_id)
    mapping_error = await _mapping_error(db, card)
    approvals: list[ApprovalCandidate] = []
    payments: list[PaymentCandidate] = []
    notes: list[str] = []
    if mapping_error is None:
        from app.models.transaction import LedgerEntry
        on_liability = select(LedgerEntry.transaction_id).where(LedgerEntry.account_id == card.liability_account_id)
        used = select(CardStatementItem.transaction_id)
        q = select(Transaction).where(
            Transaction.id.in_(on_liability), Transaction.id.not_in(used), Transaction.original_id.is_(None),
        ).options(selectinload(Transaction.ledger_entries)).order_by(Transaction.occurred_on, Transaction.id)
        rows = list((await db.execute(q)).scalars().all())
        exp = [t for t in rows if t.kind == TransactionKind.expense and _approval_ledger_ok(t, card.liability_account_id)]
        cancelled = [t for t in exp if t.status == TransactionStatus.cancelled]
        usable = [t for t in exp if t.status in (TransactionStatus.normal, TransactionStatus.partial_refund)]
        if cycle_start is not None:
            usable = [t for t in usable if t.occurred_on >= cycle_start]
        if cycle_end is not None:
            usable = [t for t in usable if t.occurred_on <= cycle_end]
        refunds: dict[int, list[Transaction]] = {}
        if usable:
            res = await db.execute(select(Transaction).where(Transaction.original_id.in_([t.id for t in usable])).order_by(Transaction.occurred_on, Transaction.id))
            for r in res.scalars().all():
                refunds.setdefault(r.original_id, []).append(r)
        for t in usable:
            rs = refunds.get(t.id, [])
            approvals.append(ApprovalCandidate(
                transaction_id=t.id, occurred_on=t.occurred_on, merchant=t.merchant, category_id=t.category_id,
                amount=t.amount, status=t.status.value, refunded_amount=sum(r.amount for r in rs),
                refunds=[{"transaction_id": r.id, "occurred_on": r.occurred_on.isoformat(), "amount": r.amount} for r in rs],
            ))
        for t in rows:
            if t.kind == TransactionKind.card_payment and t.status == TransactionStatus.normal \
                    and _payment_ledger_ok(t, card.settlement_account_id, card.liability_account_id):
                payments.append(PaymentCandidate(
                    transaction_id=t.id, occurred_on=t.occurred_on, amount=t.amount,
                    from_account_id=card.settlement_account_id, memo=t.memo,
                ))
        payments.sort(key=lambda p: (p.occurred_on, p.transaction_id), reverse=True)
        if cancelled:
            notes.append(f"전액 취소·환불된 승인 {len(cancelled)}건은 후보에서 제외했습니다.")
        acc = await db.get(Account, card.liability_account_id)
        if acc is not None and acc.opening_balance != 0:
            notes.append(f"초기 채무 {_won(abs(acc.opening_balance))}는 명세서 근거 없이 계좌 잔액에 그대로 남아 있으며 미대조입니다.")
    return StatementCandidates(
        card_id=card.id, liability_account_id=card.liability_account_id, settlement_account_id=card.settlement_account_id,
        mapping_error=mapping_error, approvals=approvals,
        unlinked_approval_total=sum(a.amount for a in approvals), payments=payments, notes=notes,
    )


# ── confirm a statement ───────────────────────────────────────────────────────

async def create_statement(db: AsyncSession, data: CardStatementCreate) -> CardStatementRead:
    try:
        return await _create_statement(db, data)
    except BaseException:
        await db.rollback()
        raise


async def _create_statement(db: AsyncSession, data: CardStatementCreate) -> CardStatementRead:
    card = await _get_card(db, data.card_id)
    if err := await _mapping_error(db, card):
        raise CardError(409, err)
    if data.cycle_start > data.cycle_end:
        raise CardError(422, "명세서 시작일이 마감일보다 늦을 수 없습니다.")
    if data.due_date is None:
        raise CardError(422, "실제 결제일을 입력하세요.")
    if data.due_date < data.cycle_end:
        raise CardError(422, "결제일은 명세서 마감일보다 빠를 수 없습니다.")
    if data.billed_amount <= 0:
        raise CardError(422, "실제 청구액은 1원 이상이어야 합니다.")
    ids = list(data.transaction_ids)
    if not ids:
        raise CardError(422, "대조할 승인 거래를 직접 선택하세요.")
    if len(set(ids)) != len(ids):
        raise CardError(422, "같은 승인 거래를 두 번 선택할 수 없습니다.")

    overlap = await db.execute(
        select(CardStatement.id).where(
            CardStatement.card_id == card.id,
            CardStatement.status != StatementStatus.pending,
            CardStatement.cycle_start <= data.cycle_end,
            CardStatement.cycle_end >= data.cycle_start,
        )
    )
    if overlap.first() is not None:
        raise CardError(409, "같은 카드에 기간이 겹치는 확정 명세서가 이미 있습니다.")

    txs = await _load_txs(db, ids)
    for tid in ids:
        tx = txs.get(tid)
        if tx is None:
            raise CardError(404, f"거래 #{tid}을(를) 찾을 수 없습니다.")
        if tx.kind != TransactionKind.expense or tx.original_id is not None:
            raise CardError(409, f"거래 #{tid}은(는) 카드 승인(지출) 원거래가 아닙니다. 환불·납부 행은 선택할 수 없습니다.")
        if tx.status not in (TransactionStatus.normal, TransactionStatus.partial_refund):
            raise CardError(409, f"거래 #{tid}은(는) 이미 전액 취소·환불되어 선택할 수 없습니다.")
        if not _approval_ledger_ok(tx, card.liability_account_id):
            raise CardError(409, f"거래 #{tid}은(는) 이 카드의 채무 계좌 승인이 아니거나 원장 금액이 일치하지 않습니다.")
        if not (data.cycle_start <= tx.occurred_on <= data.cycle_end):
            raise CardError(409, f"거래 #{tid}({tx.occurred_on.isoformat()})은(는) 명세서 기간 밖입니다.")
    if used := await _used_transaction_ids(db, ids):
        raise CardError(409, f"이미 다른 명세서에 사용한 거래입니다: {sorted(used)}")

    total = sum(txs[t].amount for t in ids)
    if total != data.billed_amount:
        diff = data.billed_amount - total
        raise CardError(
            409,
            f"선택한 승인 합계 {_won(total)}와 실제 청구액 {_won(data.billed_amount)}이(가) 달라 "
            f"{'+' if diff > 0 else '-'}{_won(abs(diff))} 차액이 있습니다. 차액 사유를 확인할 때까지 확정을 보류했습니다.",
        )

    stmt = CardStatement(
        card_id=card.id, cycle_start=data.cycle_start, cycle_end=data.cycle_end, due_date=data.due_date,
        billed_amount=data.billed_amount, paid_amount=0, status=StatementStatus.billed, created_at=_now(),
    )
    db.add(stmt)
    await db.flush()
    for tid in ids:
        db.add(CardStatementItem(statement_id=stmt.id, transaction_id=tid, amount=txs[tid].amount))
    await db.commit()
    return await _read_one(db, stmt.id)


async def add_statement_item(db: AsyncSession, statement_id: int, transaction_id: int, amount: int):
    """Closed: adding items one by one would overwrite the billed amount and bypass reconciliation."""
    raise CardError(409, "명세서 항목은 확정할 때 승인 거래를 선택해 함께 저장합니다. 별도로 추가해 청구액을 바꿀 수 없습니다.")


# ── payments ──────────────────────────────────────────────────────────────────

async def record_payment(db: AsyncSession, statement_id: int, data: StatementPaymentCreate) -> CardStatementRead:
    try:
        return await _record_payment(db, statement_id, data)
    except BaseException:
        await db.rollback()
        raise


async def _record_payment(db: AsyncSession, statement_id: int, data: StatementPaymentCreate) -> CardStatementRead:
    found = await db.execute(select(CardStatement.id).where(CardStatement.id == statement_id))
    if found.first() is None:
        raise CardError(404, "명세서를 찾을 수 없습니다.")
    stmt = await _load_statement(db, statement_id)
    card = await _get_card(db, stmt.card_id)
    view = (await _to_read(db, [stmt]))[0]
    if stmt.status == StatementStatus.pending or not view.reconciled:
        raise CardError(409, "승인 거래와 대조되지 않은 명세서라 납부를 기록하거나 연결할 수 없습니다.")
    if view.payment_unconfirmed:
        raise CardError(409, "납부 연결 미확인 명세서입니다. 이미 합계로 반영된 납부에 같은 납부를 다시 더하거나 추정해 복원하지 않습니다.")
    if err := await _mapping_error(db, card):
        raise CardError(409, err)

    mode = data.mode or ("link" if data.payment_transaction_id is not None else None)
    if mode == "link":
        return await _link_payment(db, stmt, card, view, data)
    if mode == "create":
        return await _create_payment(db, stmt, card, view, data)
    raise CardError(422, "납부 방식(새 납부 기록 또는 기존 납부 연결)을 지정하세요.")


async def _link_payment(db, stmt: CardStatement, card: Card, view: CardStatementRead, data: StatementPaymentCreate) -> CardStatementRead:
    if data.payment_transaction_id is None:
        raise CardError(422, "연결할 납부 거래를 선택하세요.")
    tid = data.payment_transaction_id
    tx = (await _load_txs(db, [tid])).get(tid)
    if tx is None:
        raise CardError(404, "납부 거래를 찾을 수 없습니다.")
    existing = (await db.execute(select(CardStatementItem).where(CardStatementItem.transaction_id == tid))).scalars().all()
    if any(i.statement_id != stmt.id for i in existing):
        raise CardError(409, "이미 다른 명세서에 연결된 납부 거래입니다.")
    if existing:
        if tx.status == TransactionStatus.normal:
            return view  # 같은 명세서에 이미 연결: 납부액 불변
        raise CardError(409, "취소된 납부 거래는 다시 연결할 수 없습니다.")
    if tx.kind != TransactionKind.card_payment or tx.original_id is not None:
        raise CardError(409, "카드대금 납부 거래가 아닙니다.")
    if tx.status != TransactionStatus.normal:
        raise CardError(409, "취소·환불된 납부 거래는 연결할 수 없습니다.")
    if not _payment_ledger_ok(tx, card.settlement_account_id, card.liability_account_id):
        raise CardError(409, "납부 거래의 출금 계좌·카드 채무 계좌나 원장 부호·금액이 이 카드와 일치하지 않습니다.")
    if data.amount is not None and data.amount != tx.amount:
        raise CardError(422, f"납부 금액이 거래 금액({_won(tx.amount)})과 다릅니다.")
    if tx.amount > stmt.remaining_amount:
        raise CardError(409, f"납부 금액 {_won(tx.amount)}이(가) 미납 {_won(stmt.remaining_amount)}을(를) 넘습니다.")
    db.add(CardStatementItem(statement_id=stmt.id, transaction_id=tid, amount=tx.amount))
    stmt.paid_amount += tx.amount
    _apply_status(stmt)
    await db.commit()
    return await _read_one(db, stmt.id)


async def _create_payment(db, stmt: CardStatement, card: Card, view: CardStatementRead, data: StatementPaymentCreate) -> CardStatementRead:
    if data.paid_on is None:
        raise CardError(422, "실제 납부일을 입력하세요.")
    if data.amount is None or data.amount <= 0:
        raise CardError(422, "납부 금액은 1원 이상의 정수여야 합니다.")
    if data.from_account_id != card.settlement_account_id:
        raise CardError(422, "출금 계좌가 카드에 지정된 출금 계좌와 다릅니다.")
    if data.expected_remaining is None or data.expected_payment_version is None:
        raise CardError(422, "화면에서 확인한 미납액과 납부 이력 버전이 필요합니다. 새로 조회한 뒤 다시 시도하세요.")
    if data.expected_remaining != stmt.remaining_amount or data.expected_payment_version != view.payment_link_version:
        raise CardError(409, "확인한 미납액 또는 납부 이력이 현재와 달라 저장하지 않았습니다. 새로 조회한 뒤 다시 확인하세요.")
    if data.amount > stmt.remaining_amount:
        raise CardError(409, f"납부 금액 {_won(data.amount)}이(가) 미납 {_won(stmt.remaining_amount)}을(를) 넘습니다.")
    tx = await transaction_service.create_transaction(
        db,
        TransactionCreate(
            kind=TransactionKind.card_payment, amount=data.amount, occurred_on=data.paid_on,
            from_account_id=card.settlement_account_id, card_account_id=card.liability_account_id,
            memo=f"카드대금 납부 — {card.name}",
        ),
        commit=False,
    )
    db.add(CardStatementItem(statement_id=stmt.id, transaction_id=tx.id, amount=data.amount))
    stmt.paid_amount += data.amount
    _apply_status(stmt)
    await db.commit()
    return await _read_one(db, stmt.id)
