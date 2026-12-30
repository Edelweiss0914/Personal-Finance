from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import delete, func, select
from sqlalchemy.orm import selectinload
from app.models.account import Account, AccountKind
from app.models.card import Card, CardStatement, CardStatementItem, StatementStatus
from app.models.transaction import Transaction, TransactionKind, TransactionStatus
from app.schemas.card import (
    ApprovalCandidate, CardCreate, CardStatementCreate, CardStatementItemRead, CardStatementRead, CardUpdate,
    InstallmentCandidate, InstallmentOriginRead, PaymentCandidate, RefundCandidate, RefundEventRead,
    StatementCandidates, StatementItemInput, StatementPaymentCreate,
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


_PURCHASE_KINDS = {None, "lump_sum", "installment_principal"}   # 환불 차감이 가리킬 수 있는 원승인 연결 유형(None=구형)


def _won(n: int) -> str:
    return f"{n:,}원"


def _clean_name(name: str) -> str:
    name = name.strip()
    if not name or len(name) > 100:
        raise CardError(422, "카드 이름은 1~100자로 입력하세요.")
    return name


def _check_day(day: int) -> int:
    if not 1 <= day <= 31:
        raise CardError(422, "정기결제일은 1~31일 사이여야 합니다.")
    return day


async def _validate_accounts(db: AsyncSession, liability_id: int, settlement_id: int,
                             exclude_card_id: int | None, check_conflict: bool = True) -> None:
    """카드 채무 계좌(kind=card)와 출금 계좌(kind!=card)의 존재·활성·역할·서로 다름, 활성 카드와의 채무 계좌 충돌."""
    if liability_id == settlement_id:
        raise CardError(422, "채무 계좌와 출금 계좌는 서로 달라야 합니다.")
    liab = await db.get(Account, liability_id)
    sett = await db.get(Account, settlement_id)
    if liab is None or not liab.active:
        raise CardError(422, "채무 계좌가 없거나 비활성입니다.")
    if sett is None or not sett.active:
        raise CardError(422, "출금 계좌가 없거나 비활성입니다.")
    if liab.kind != AccountKind.card:
        raise CardError(422, "채무 계좌는 종류가 '카드'인 계좌여야 합니다.")
    if sett.kind == AccountKind.card:
        raise CardError(422, "출금 계좌는 카드 채무 계좌가 아니어야 합니다.")
    if check_conflict:
        q = select(Card.id).where(Card.active == True, Card.liability_account_id == liability_id)
        if exclude_card_id is not None:
            q = q.where(Card.id != exclude_card_id)
        if (await db.execute(q)).first() is not None:
            raise CardError(409, "이 채무 계좌는 이미 다른 활성 카드가 쓰고 있습니다. 다른 계좌를 고르거나 그 카드를 먼저 정리하세요.")


async def create_card(db: AsyncSession, data: CardCreate) -> Card:
    try:
        name, day = _clean_name(data.name), _check_day(data.payment_day)
        await _validate_accounts(db, data.liability_account_id, data.settlement_account_id, None)
        card = Card(
            name=name,
            liability_account_id=data.liability_account_id,
            settlement_account_id=data.settlement_account_id,
            payment_day=day,
            active=True,
            created_at=_now(),
        )
        db.add(card)
        await db.commit()
    except BaseException:
        await db.rollback()
        raise
    await db.refresh(card)
    return card


async def list_cards(db: AsyncSession, include_inactive: bool = False) -> list[Card]:
    q = select(Card).order_by(Card.id)
    if not include_inactive:
        q = q.where(Card.active == True)
    result = await db.execute(q)
    return list(result.scalars().all())


async def _locked_card(db: AsyncSession, card_id: int) -> Card:
    card = (await db.execute(
        select(Card).where(Card.id == card_id).with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if card is None:
        raise CardError(404, "카드를 찾을 수 없습니다.")
    return card


async def update_card(db: AsyncSession, card_id: int, data: CardUpdate) -> Card:
    try:
        card = await _update_card(db, card_id, data)
    except BaseException:
        await db.rollback()
        raise
    await db.refresh(card)
    return card


async def _update_card(db: AsyncSession, card_id: int, data: CardUpdate) -> Card:
    given = {k for k in data.model_fields_set if getattr(data, k) is not None}
    if not given:
        raise CardError(422, "바꿀 항목이 없습니다.")
    card = await _locked_card(db, card_id)
    liability = data.liability_account_id if data.liability_account_id is not None else card.liability_account_id
    settlement = data.settlement_account_id if data.settlement_account_id is not None else card.settlement_account_id
    final_active = card.active if data.active is None else data.active
    accounts_changed = (liability, settlement) != (card.liability_account_id, card.settlement_account_id)
    reactivating = final_active and not card.active
    if accounts_changed or reactivating:
        # 이름·일자만 바꾸는 요청은 기존 계좌 문제로 막지 않는다. 비활성 카드의 계좌 변경은 충돌 검사를 재활성화 때로 미룬다.
        await _validate_accounts(db, liability, settlement, card.id, check_conflict=final_active)
    if data.name is not None:
        card.name = _clean_name(data.name)
    if data.payment_day is not None:
        card.payment_day = _check_day(data.payment_day)
    card.liability_account_id = liability
    card.settlement_account_id = settlement
    card.active = final_active
    await db.commit()
    return card


async def delete_card(db: AsyncSession, card_id: int) -> None:
    try:
        card = await _locked_card(db, card_id)
        has = (await db.execute(select(CardStatement.id).where(CardStatement.card_id == card.id).limit(1))).first()
        if has is not None:
            raise CardError(409, "이 카드에는 명세서 이력이 있어 삭제할 수 없습니다. 대신 비활성화하면 과거 명세서는 그대로 보존됩니다.")
        await db.execute(delete(Card).where(Card.id == card.id))
        await db.commit()
    except BaseException:
        await db.rollback()
        raise


# ── helpers ───────────────────────────────────────────────────────────────────

async def _get_card(db: AsyncSession, card_id: int, lock: bool = False, require_active: bool = True) -> Card:
    if lock:
        # 같은 카드의 대조를 직렬화한다 (PostgreSQL 행 잠금. SQLite에서는 무시됨)
        card = (await db.execute(
            select(Card).where(Card.id == card_id).with_for_update().execution_options(populate_existing=True)
        )).scalar_one_or_none()
    else:
        card = await db.get(Card, card_id)
    if card is None:
        raise CardError(404, "카드를 찾을 수 없습니다.")
    if require_active and not card.active:
        raise CardError(409, "비활성 카드입니다. 새 명세서·승인 후보를 쓰려면 카드 관리에서 재활성화하세요. 과거 명세서 조회와 기존 명세서 납부는 계속 가능합니다.")
    return card


async def _mapping_error(db: AsyncSession, card: Card, liability_account_id: int | None = None) -> str | None:
    """Same liability account on several active cards: never pick one arbitrarily."""
    liability_account_id = card.liability_account_id if liability_account_id is None else liability_account_id
    result = await db.execute(
        select(Card.id).where(Card.active == True, Card.liability_account_id == liability_account_id, Card.id != card.id)
    )
    if result.first() is not None:
        return "같은 채무 계좌를 쓰는 카드가 둘 이상이라 어느 카드의 승인인지 판단할 수 없습니다. 카드 설정을 먼저 확인하세요."
    return None


async def _basis_error(db: AsyncSession, stmt: CardStatement) -> str | None:
    """명세서에 연결된 승인·납부의 원장이 명세서가 저장한 계좌와 모순이면 추가 납부를 막는다(합계로 거래를 추정하지 않는다)."""
    txs = await _load_txs(db, [i.transaction_id for i in stmt.items])
    for i in stmt.items:
        tx = txs.get(i.transaction_id)
        if tx is None:
            continue
        if tx.kind == TransactionKind.card_payment:
            if tx.status == TransactionStatus.normal and not _payment_ledger_ok(tx, stmt.settlement_account_id, stmt.liability_account_id):
                return f"연결된 납부 #{tx.id}의 원장 계좌가 명세서에 저장된 계좌와 달라 추가 납부를 막았습니다. 기록을 확인하세요."
        elif tx.original_id is None and not _approval_ledger_ok(tx, stmt.liability_account_id):
            return f"연결된 승인 #{tx.id}의 원장 계좌가 명세서에 저장된 채무 계좌와 달라 추가 납부를 막았습니다. 기록을 확인하세요."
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

    # 할부 원승인별 전체 연결 원금 (모든 명세서 합계)
    principal_ids = sorted({i.transaction_id for s in stmts for i in s.items if i.charge_kind == "installment_principal"})
    linked_principal: dict[int, int] = {}
    if principal_ids:
        res = await db.execute(
            select(CardStatementItem.transaction_id, func.sum(CardStatementItem.amount))
            .where(CardStatementItem.transaction_id.in_(principal_ids), CardStatementItem.charge_kind == "installment_principal")
            .group_by(CardStatementItem.transaction_id)
        )
        linked_principal = {tid: int(total) for tid, total in res.all()}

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
                charge_kind=i.charge_kind, installment_origin_id=i.installment_origin_id,
            )
            (payments if is_payment else approvals).append(item)
        approval_total = sum(i.amount for i in approvals)
        payment_total = sum(i.amount for i in payments if i.active)
        charge_totals: dict[str, int] = {}
        origins: list[InstallmentOriginRead] = []
        for i in approvals:
            if i.charge_kind is not None:
                charge_totals[i.charge_kind] = charge_totals.get(i.charge_kind, 0) + i.amount
            if i.charge_kind == "installment_principal":
                otx = txs.get(i.transaction_id)
                refunded = sum(r.amount for r in refunds.get(i.transaction_id, []))
                total = otx.amount if otx else 0
                linked = linked_principal.get(i.transaction_id, 0)
                origins.append(InstallmentOriginRead(
                    transaction_id=i.transaction_id, occurred_on=i.occurred_on, merchant=i.merchant,
                    amount=total, statement_principal=i.amount, linked_principal=linked,
                    unbilled_principal=None if refunded else max(total - linked, 0),
                    unconfirmed=refunded > 0, refunded_amount=refunded,
                ))
        linked_refund_ids = {i.transaction_id for i in approvals if i.charge_kind == "refund_deduction"}
        events: list[RefundEventRead] = []
        for i in approvals:
            for r in refunds.get(i.transaction_id, []):
                if r.id in linked_refund_ids:
                    continue  # 이 명세서에 차감으로 기재한 환불은 재대조 대상이 아니다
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
            liability_account_id=s.liability_account_id,
            settlement_account_id=s.settlement_account_id,
            account_basis_legacy=bool(s.account_basis_legacy),
            approval_total=approval_total, payment_link_total=payment_total,
            difference=s.billed_amount - approval_total,
            reconciled=s.status != StatementStatus.pending and bool(approvals) and s.billed_amount == approval_total,
            payment_unconfirmed=s.paid_amount != payment_total,
            payment_link_version=",".join(str(i.transaction_id) for i in payments) + f"|{s.paid_amount}",
            refund_events=events,
            refund_recheck_required=any(e.after_confirmation for e in events),
            charge_totals=charge_totals, installment_origins=origins,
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
    installments: list[InstallmentCandidate] = []
    refund_candidates: list[RefundCandidate] = []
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
        installments, refund_candidates = await _composition_candidates(db, card, cycle_start, cycle_end, on_liability)
        if cancelled:
            notes.append(f"전액 취소·환불된 승인 {len(cancelled)}건은 후보에서 제외했습니다.")
        acc = await db.get(Account, card.liability_account_id)
        if acc is not None and acc.opening_balance != 0:
            notes.append(f"초기 채무 {_won(abs(acc.opening_balance))}는 명세서 근거 없이 계좌 잔액에 그대로 남아 있으며 미대조입니다.")
    return StatementCandidates(
        card_id=card.id, liability_account_id=card.liability_account_id, settlement_account_id=card.settlement_account_id,
        mapping_error=mapping_error, approvals=approvals,
        unlinked_approval_total=sum(a.amount for a in approvals), payments=payments, notes=notes,
        installments=installments, refund_candidates=refund_candidates,
    )


async def statement_payment_candidates(db: AsyncSession, statement_id: int) -> list[PaymentCandidate]:
    """선택한 명세서가 저장한 계좌 기준으로 연결할 수 있는 기존 납부 거래. 카드가 비활성이어도 조회한다."""
    from app.models.transaction import LedgerEntry
    stmt = (await db.execute(select(CardStatement).where(CardStatement.id == statement_id))).scalar_one_or_none()
    if stmt is None:
        raise CardError(404, "명세서를 찾을 수 없습니다.")
    on_liability = select(LedgerEntry.transaction_id).where(LedgerEntry.account_id == stmt.liability_account_id)
    rows = (await db.execute(
        select(Transaction).where(
            Transaction.id.in_(on_liability), Transaction.id.not_in(select(CardStatementItem.transaction_id)),
            Transaction.original_id.is_(None), Transaction.kind == TransactionKind.card_payment,
            Transaction.status == TransactionStatus.normal,
        ).options(selectinload(Transaction.ledger_entries))
    )).scalars().all()
    out = [
        PaymentCandidate(transaction_id=t.id, occurred_on=t.occurred_on, amount=t.amount,
                         from_account_id=stmt.settlement_account_id, memo=t.memo)
        for t in rows if _payment_ledger_ok(t, stmt.settlement_account_id, stmt.liability_account_id)
    ]
    out.sort(key=lambda p: (p.occurred_on, p.transaction_id), reverse=True)
    return out


async def _composition_candidates(db, card: Card, cycle_start, cycle_end, on_liability):
    """할부 원승인(이전 기간 포함)과 환불 차감 후보. 후보 표시일 뿐 자동으로 연결하지 않는다."""
    rows = list((await db.execute(
        select(Transaction).where(
            Transaction.id.in_(on_liability), Transaction.original_id.is_(None), Transaction.kind == TransactionKind.expense,
        ).options(selectinload(Transaction.ledger_entries)).order_by(Transaction.occurred_on, Transaction.id)
    )).scalars().all())
    rows = [t for t in rows if _approval_ledger_ok(t, card.liability_account_id)]
    ids = [t.id for t in rows]
    kinds: dict[int, set[str | None]] = {}
    principal: dict[int, int] = {}
    if ids:
        for tid, kind, amount in (await db.execute(
            select(CardStatementItem.transaction_id, CardStatementItem.charge_kind, CardStatementItem.amount)
            .where(CardStatementItem.transaction_id.in_(ids))
        )).all():
            kinds.setdefault(tid, set()).add(kind)
            if kind == "installment_principal":
                principal[tid] = principal.get(tid, 0) + amount
    refunds: dict[int, list[Transaction]] = {}
    if ids:
        res = await db.execute(
            select(Transaction).where(Transaction.original_id.in_(ids))
            .options(selectinload(Transaction.ledger_entries)).order_by(Transaction.occurred_on, Transaction.id)
        )
        for r in res.scalars().all():
            refunds.setdefault(r.original_id, []).append(r)
    installments: list[InstallmentCandidate] = []
    for t in rows:
        if t.status not in (TransactionStatus.normal, TransactionStatus.partial_refund):
            continue
        if kinds.get(t.id, {"installment_principal"}) != {"installment_principal"}:
            continue  # 일시불·비용 등으로 이미 쓴 거래
        if cycle_end is not None and t.occurred_on > cycle_end:
            continue
        refunded = sum(r.amount for r in refunds.get(t.id, []))
        linked = principal.get(t.id, 0)
        if not refunded and linked >= t.amount:
            continue
        installments.append(InstallmentCandidate(
            transaction_id=t.id, occurred_on=t.occurred_on, merchant=t.merchant, amount=t.amount,
            status=t.status.value, linked_principal=linked,
            unbilled_principal=None if refunded else t.amount - linked,
            unconfirmed=refunded > 0, refunded_amount=refunded,
        ))
    used_refunds = set()
    refund_ids = [r.id for rs in refunds.values() for r in rs]
    if refund_ids:
        used_refunds = await _used_transaction_ids(db, refund_ids)
    by_id = {t.id: t for t in rows}
    refund_candidates: list[RefundCandidate] = []
    for oid, rs in refunds.items():
        orig = by_id[oid]
        if not (kinds.get(oid, set()) & _PURCHASE_KINDS) and oid not in {c.transaction_id for c in installments}:
            continue  # 명세서에 연결했거나 연결할 수 있는 구매의 환불만 후보로 보인다
        for r in rs:
            if r.id in used_refunds or not transaction_service._refund_row_matches(orig, r):
                continue
            if (cycle_start is not None and r.occurred_on < cycle_start) or (cycle_end is not None and r.occurred_on > cycle_end):
                continue
            refund_candidates.append(RefundCandidate(
                transaction_id=r.id, original_transaction_id=oid, occurred_on=r.occurred_on,
                amount=r.amount, merchant=orig.merchant,
            ))
    refund_candidates.sort(key=lambda c: (c.occurred_on, c.transaction_id))
    return installments, refund_candidates


# ── confirm a statement ───────────────────────────────────────────────────────

async def create_statement(db: AsyncSession, data: CardStatementCreate) -> CardStatementRead:
    try:
        return await _create_statement(db, data)
    except BaseException:
        await db.rollback()
        raise


async def _create_statement(db: AsyncSession, data: CardStatementCreate) -> CardStatementRead:
    card = await _get_card(db, data.card_id, lock=True)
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
    if data.items and data.transaction_ids:
        raise CardError(422, "구형 승인 선택(transaction_ids)과 청구 구성 입력(items)은 함께 보낼 수 없습니다.")
    ids = list(data.transaction_ids)
    if not ids and not data.items:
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

    if data.items:
        return await _create_composed_statement(db, card, data)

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
        liability_account_id=card.liability_account_id, settlement_account_id=card.settlement_account_id,
        account_basis_legacy=False,
    )
    db.add(stmt)
    await db.flush()
    for tid in ids:
        db.add(CardStatementItem(statement_id=stmt.id, transaction_id=tid, amount=txs[tid].amount))
    await db.commit()
    return await _read_one(db, stmt.id)


async def _create_composed_statement(db: AsyncSession, card: Card, data: CardStatementCreate) -> CardStatementRead:
    """청구 구성(일시불·할부 회차 원금·수수료·연회비·환불 차감) 검증과 확정을 한 번에 저장한다.

    모든 연결은 이미 장부에 있는 거래를 직접 고른 것만 허용한다. 새 거래·환불·소비는 만들지 않는다.
    """
    items: list[StatementItemInput] = list(data.items)
    ids = [i.transaction_id for i in items]
    if len(set(ids)) != len(ids):
        raise CardError(422, "같은 거래를 두 번 선택할 수 없습니다. 일시불과 할부를 함께 고르거나 같은 원승인을 중복 선택할 수 없습니다.")
    kind_of = {i.transaction_id: i.charge_kind for i in items}
    for i in items:
        if i.charge_kind == "installment_fee" and i.installment_origin_id is None:
            raise CardError(422, f"할부수수료 거래 #{i.transaction_id}에는 원승인을 함께 선택해야 합니다.")
        if i.charge_kind != "installment_fee" and i.installment_origin_id is not None:
            raise CardError(422, f"거래 #{i.transaction_id}은(는) 원승인을 지정할 수 없는 유형입니다.")
        if i.charge_kind == "installment_principal" and (i.amount is None or i.amount <= 0):
            raise CardError(422, f"할부 원승인 #{i.transaction_id}은(는) 명세서에 적힌 이번 회차 원금(1원 이상)을 입력해야 합니다.")

    txs = await _load_txs(db, ids)
    extra = [t.original_id for t in txs.values() if t.original_id is not None]
    extra += [i.installment_origin_id for i in items if i.installment_origin_id is not None]
    txs.update(await _load_txs(db, [x for x in extra if x not in txs]))
    existing: dict[int, list[tuple[str | None, int]]] = {}
    for tid, kind, amount in (await db.execute(
        select(CardStatementItem.transaction_id, CardStatementItem.charge_kind, CardStatementItem.amount)
        .where(CardStatementItem.transaction_id.in_(sorted(set(ids) | set(extra))))
    )).all():
        existing.setdefault(tid, []).append((kind, amount))

    rows: list[tuple[StatementItemInput, int]] = []
    for i in items:
        tid, kind = i.transaction_id, i.charge_kind
        tx = txs.get(tid)
        if tx is None:
            raise CardError(404, f"거래 #{tid}을(를) 찾을 수 없습니다.")
        used = existing.get(tid, [])
        if kind == "refund_deduction":
            orig = txs.get(tx.original_id) if tx.original_id is not None else None
            if tx.kind != TransactionKind.expense or orig is None:
                raise CardError(409, f"거래 #{tid}은(는) 기존 카드 승인의 환불 내역이 아닙니다.")
            if not _approval_ledger_ok(orig, card.liability_account_id) or not transaction_service._refund_row_matches(orig, tx):
                raise CardError(409, f"환불 #{tid}의 계좌·금액이 이 카드의 원승인과 일치하지 않습니다.")
            if not (data.cycle_start <= tx.occurred_on <= data.cycle_end):
                raise CardError(409, f"환불 #{tid}({tx.occurred_on.isoformat()})은(는) 명세서 기간 밖입니다.")
            if i.amount is not None and i.amount != tx.amount:
                raise CardError(409, f"환불 #{tid}의 차감 금액이 환불 거래 금액({_won(tx.amount)})과 다릅니다.")
            if used:
                raise CardError(409, f"환불 #{tid}은(는) 이미 명세서에 연결되어 다시 쓸 수 없습니다.")
            if kind_of.get(orig.id) not in ("lump_sum", "installment_principal") and \
                    not ({k for k, _ in existing.get(orig.id, [])} & _PURCHASE_KINDS):
                raise CardError(409, f"환불 #{tid}의 원승인 #{orig.id}이(가) 명세서 구성에 연결되어 있지 않습니다.")
            rows.append((i, -tx.amount))
            continue

        if tx.kind != TransactionKind.expense or tx.original_id is not None:
            raise CardError(409, f"거래 #{tid}은(는) 카드 승인(지출) 원거래가 아닙니다. 환불·납부 행은 선택할 수 없습니다.")
        if tx.status not in (TransactionStatus.normal, TransactionStatus.partial_refund):
            raise CardError(409, f"거래 #{tid}은(는) 이미 전액 취소·환불되어 선택할 수 없습니다.")
        if not _approval_ledger_ok(tx, card.liability_account_id):
            raise CardError(409, f"거래 #{tid}은(는) 이 카드의 채무 계좌 승인이 아니거나 원장 금액이 일치하지 않습니다.")
        if kind == "installment_principal":
            if tx.occurred_on > data.cycle_end:
                raise CardError(409, f"할부 원승인 #{tid}({tx.occurred_on.isoformat()})이(가) 명세서 마감일 뒤입니다.")
            if any(k != "installment_principal" for k, _ in used):
                raise CardError(409, f"거래 #{tid}은(는) 일시불·비용 등으로 이미 다른 명세서에 사용했습니다.")
            assert i.amount is not None
            prior = sum(a for _, a in used)
            if prior + i.amount > tx.amount:
                raise CardError(
                    409, f"할부 원승인 #{tid}의 누적 회차 원금 {_won(prior + i.amount)}이(가) 원승인 {_won(tx.amount)}을(를) 넘습니다.")
            rows.append((i, i.amount))
            continue
        if not (data.cycle_start <= tx.occurred_on <= data.cycle_end):
            raise CardError(409, f"거래 #{tid}({tx.occurred_on.isoformat()})은(는) 명세서 기간 밖입니다.")
        if i.amount is not None and i.amount != tx.amount:
            raise CardError(409, f"거래 #{tid}의 금액 {_won(i.amount)}이(가) 장부 금액 {_won(tx.amount)}과 다릅니다.")
        if used:
            raise CardError(409, f"이미 다른 명세서에 사용한 거래입니다: [{tid}]")
        if kind == "installment_fee" and kind_of.get(i.installment_origin_id) != "installment_principal":
            raise CardError(409, f"할부수수료 #{tid}의 원승인 #{i.installment_origin_id}을(를) 이 명세서의 할부 원승인으로 함께 선택해야 합니다.")
        rows.append((i, tx.amount))

    total = sum(a for _, a in rows)
    if total != data.billed_amount:
        diff = data.billed_amount - total
        raise CardError(
            409,
            f"청구 구성 합계 {_won(total)}와 실제 청구액 {_won(data.billed_amount)}이(가) 달라 "
            f"{'+' if diff > 0 else '-'}{_won(abs(diff))} 차액이 있습니다. 차액 사유를 확인할 때까지 확정을 보류했습니다.",
        )

    stmt = CardStatement(
        card_id=card.id, cycle_start=data.cycle_start, cycle_end=data.cycle_end, due_date=data.due_date,
        billed_amount=data.billed_amount, paid_amount=0, status=StatementStatus.billed, created_at=_now(),
        liability_account_id=card.liability_account_id, settlement_account_id=card.settlement_account_id,
        account_basis_legacy=False,
    )
    db.add(stmt)
    await db.flush()
    for i, amount in rows:
        db.add(CardStatementItem(
            statement_id=stmt.id, transaction_id=i.transaction_id, amount=amount,
            charge_kind=i.charge_kind, installment_origin_id=i.installment_origin_id,
        ))
    await db.commit()
    return await _read_one(db, stmt.id)


async def add_statement_item(db: AsyncSession, statement_id: int, transaction_id: int, amount: int):
    """Closed: adding items one by one would overwrite the billed amount and bypass reconciliation."""
    raise CardError(409, "명세서 항목은 확정할 때 승인 거래를 선택해 함께 저장합니다. 별도로 추가해 청구액을 바꿀 수 없습니다.")


# ── payments ──────────────────────────────────────────────────────────────────

async def record_payment(db: AsyncSession, statement_id: int, data: StatementPaymentCreate) -> CardStatementRead:
    try:
        await transaction_service.acquire_financial_lock(db)
        return await _record_payment(db, statement_id, data)
    except BaseException:
        await db.rollback()
        raise


async def _record_payment(db: AsyncSession, statement_id: int, data: StatementPaymentCreate) -> CardStatementRead:
    found = await db.execute(select(CardStatement.id).where(CardStatement.id == statement_id))
    if found.first() is None:
        raise CardError(404, "명세서를 찾을 수 없습니다.")
    stmt = await _load_statement(db, statement_id)
    card = await _get_card(db, stmt.card_id, require_active=False)   # 비활성 카드의 기존 명세서 납부는 허용
    view = (await _to_read(db, [stmt]))[0]
    if stmt.status == StatementStatus.pending or not view.reconciled:
        raise CardError(409, "승인 거래와 대조되지 않은 명세서라 납부를 기록하거나 연결할 수 없습니다.")
    if view.payment_unconfirmed:
        raise CardError(409, "납부 연결 미확인 명세서입니다. 이미 합계로 반영된 납부에 같은 납부를 다시 더하거나 추정해 복원하지 않습니다.")
    # 현재 Card 의 중복 채무 계좌 검사(_mapping_error)는 신규 후보·새 명세서에만 쓴다. 이미 확정된 명세서의 납부는
    # 명세서가 저장한 계좌 기준과 연결된 승인·납부 원장의 일치(_basis_error)로 검증한다.
    if err := await _basis_error(db, stmt):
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
    if not _payment_ledger_ok(tx, stmt.settlement_account_id, stmt.liability_account_id):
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
    if data.from_account_id != stmt.settlement_account_id:
        raise CardError(422, "출금 계좌가 이 명세서에 저장된 출금 계좌와 다릅니다.")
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
            from_account_id=stmt.settlement_account_id, card_account_id=stmt.liability_account_id,
            memo=f"카드대금 납부 — {card.name}",
        ),
        commit=False,
    )
    db.add(CardStatementItem(statement_id=stmt.id, transaction_id=tx.id, amount=data.amount))
    stmt.paid_amount += data.amount
    _apply_status(stmt)
    await db.commit()
    return await _read_one(db, stmt.id)
