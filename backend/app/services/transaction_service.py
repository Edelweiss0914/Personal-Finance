from datetime import date, datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update, delete, func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import selectinload
from app.models.transaction import Transaction, LedgerEntry, TransactionKind, TransactionStatus
from app.models.ingestion import IngestionEvent
from app.models.subscription import PaymentPlan
from app.models.card import CardStatement, CardStatementItem, StatementStatus
from app.models.budget import BudgetPeriod, BudgetAllocation, BudgetMovement, BudgetMovementKind, BudgetPeriodStatus
from app.schemas.transaction import TransactionCreate, TransactionUpdate, TransferCreate
from app.services.budget_service import BudgetConflict, _compute_status
from app.services import budget_correction_service as corr
from app.services.financial_lock_service import acquire_financial_lock


async def _replayed_tx(db: AsyncSession, op) -> Transaction:
    """The original result of an already processed request key (nothing is applied again)."""
    tx = await _load_tx(db, op.transaction_id) if op.transaction_id is not None else None
    if tx is None:
        raise BudgetConflict("이 요청 키로 저장한 거래가 이미 삭제되었거나 없어 같은 결과를 돌려줄 수 없습니다. 목록을 새로 확인하세요.")
    tx.budget_correction = await corr.op_dict(db, op, replayed=True)
    return tx


async def _link_budget_movement(db: AsyncSession, tx: Transaction) -> None:
    """Create a budget usage movement only for a normal expense.

    card_payment (settlement of debt already recognized at approval), income and
    internal_transfer never create usage, whether or not they carry a category.
    """
    if tx.kind != TransactionKind.expense or tx.status != TransactionStatus.normal:
        return
    if tx.category_id is None:
        return
    existing = await db.execute(
        select(BudgetMovement.id).where(
            BudgetMovement.transaction_id == tx.id,
            BudgetMovement.kind == BudgetMovementKind.usage,
        )
    )
    if existing.first() is not None:
        return
    result = await db.execute(
        select(BudgetPeriod).where(
            BudgetPeriod.start_date <= tx.occurred_on,
            BudgetPeriod.end_date >= tx.occurred_on,
        )
    )
    # Eligibility is re-evaluated from the REAL dates at write time: a period stored as pending
    # whose start date has passed counts like an open one; a period that has not started yet does
    # not. Overlapping periods are never resolved by picking one.
    periods = [
        p for p in result.scalars().all()
        if _compute_status(p.start_date, p.end_date) != BudgetPeriodStatus.pending
        or p.status in (BudgetPeriodStatus.open, BudgetPeriodStatus.closed)
    ]
    if len(periods) != 1:
        # No period, or overlapping periods: do not pick one arbitrarily.
        return
    period = periods[0]
    result = await db.execute(
        select(BudgetAllocation).where(
            BudgetAllocation.period_id == period.id,
            BudgetAllocation.category_id == tx.category_id,
        )
    )
    allocs = list(result.scalars().all())
    if not allocs:
        return
    if len(allocs) > 1:
        # Ambiguous budget: never pick one. Discard every pending change of this
        # request (transaction, ledger entries, unlinked usage) and reject.
        await db.rollback()
        raise BudgetConflict("Multiple allocations exist for this period and category")
    alloc = allocs[0]
    db.add(BudgetMovement(
        allocation_id=alloc.id,
        transaction_id=tx.id,
        kind=BudgetMovementKind.usage,
        amount=tx.amount,
    ))


async def _unlink_budget_movement(db: AsyncSession, tx_id: int) -> None:
    await db.execute(
        delete(BudgetMovement)
        .where(BudgetMovement.transaction_id == tx_id)
        .where(BudgetMovement.kind == BudgetMovementKind.usage)
    )


async def _load_tx(db: AsyncSession, tx_id: int) -> Transaction | None:
    result = await db.execute(
        select(Transaction)
        .where(Transaction.id == tx_id)
        .options(selectinload(Transaction.ledger_entries))
    )
    tx = result.scalar_one_or_none()
    if tx is not None:
        await annotate_refunds(db, [tx])
    return tx


class RefundError(Exception):
    """Refund/cancel request rejected; nothing was saved. Carries the HTTP status and a user-facing reason."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


async def _refund_sums(db: AsyncSession, ids: list[int]) -> dict[int, tuple[int, int]]:
    """original_id -> (sum of linked refund amounts, number of linked rows), over ALL linked rows."""
    if not ids:
        return {}
    out: dict[int, tuple[int, int]] = {}
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        result = await db.execute(
            select(Transaction.original_id, func.coalesce(func.sum(Transaction.amount), 0), func.count())
            .where(Transaction.original_id.in_(chunk))
            .group_by(Transaction.original_id)
        )
        for oid, total, cnt in result.all():
            out[oid] = (int(total), int(cnt))
    return out


def classify_refund_state(tx: Transaction, refunded: int, count: int) -> tuple[int, int, bool]:
    """(net_amount, remaining_refundable, unconfirmed). Refund rows count as 0 and are never spending/income.

    A cancelled row that cannot be tied to linked refunds (old cancellations had no link) is
    unconfirmed: it is excluded from confirmed totals, never treated as a confirmed 0 won.
    """
    if tx.original_id is not None:
        return 0, 0, False
    if tx.status == TransactionStatus.normal:
        if count:
            return 0, 0, True
        return tx.amount, tx.amount, False
    if tx.status == TransactionStatus.partial_refund:
        if 0 < refunded < tx.amount:
            return tx.amount - refunded, tx.amount - refunded, False
        return 0, 0, True
    # cancelled
    if count and refunded == tx.amount:
        return 0, 0, False
    return 0, 0, True


async def _original_states(db: AsyncSession, ids: list[int]) -> dict[int, tuple[Transaction, bool]]:
    """original id -> (original row, unconfirmed?) using ALL linked refund rows of each original."""
    ids = sorted(set(ids))
    if not ids:
        return {}
    rows: list[Transaction] = []
    for i in range(0, len(ids), 500):
        result = await db.execute(select(Transaction).where(Transaction.id.in_(ids[i:i + 500])))
        rows.extend(result.scalars().all())
    sums = await _refund_sums(db, [t.id for t in rows if t.original_id is None])
    out: dict[int, tuple[Transaction, bool]] = {}
    for t in rows:
        refunded, count = sums.get(t.id, (0, 0))
        out[t.id] = (t, classify_refund_state(t, refunded, count)[2])
    return out


def period_contribution(tx: Transaction, net: int, unconfirmed: bool, orig: tuple[Transaction, bool] | None = None) -> int:
    """Signed amount this row adds to a calendar-month / pay-period total on ITS OWN date.

    Expense: the original adds its principal on its date; each linked refund row adds a negative
    amount on the refund date (so a refund belongs to the period it was received in, and the
    original period is never rewritten). Income keeps the earlier behaviour (net on the original
    date). Transfers, card payments and unconfirmed (unlinked old) cancellations add 0.
    """
    if tx.original_id is not None:
        if orig is None or orig[1] or tx.kind != TransactionKind.expense or orig[0].kind != TransactionKind.expense:
            return 0
        return -tx.amount
    if unconfirmed:
        return 0
    if tx.kind == TransactionKind.income:
        return net
    if tx.kind == TransactionKind.expense:
        return tx.amount
    return 0


async def annotate_refunds(db: AsyncSession, txs: list[Transaction]) -> None:
    sums = await _refund_sums(db, [t.id for t in txs if t.original_id is None])
    origs = await _original_states(db, [t.original_id for t in txs if t.original_id is not None])
    for t in txs:
        refunded, count = sums.get(t.id, (0, 0))
        net, remaining, unconfirmed = classify_refund_state(t, refunded, count)
        t.refunded_amount = refunded
        t.refund_count = count
        t.net_amount = net
        t.remaining_refundable = remaining
        t.unconfirmed_cancel = unconfirmed
        t.period_amount = period_contribution(t, net, unconfirmed, origs.get(t.original_id))


async def net_totals(db: AsyncSession, start: date, end: date) -> tuple[int, int, int]:
    """(income, expense, unconfirmed_count) for [start, end].

    Expense = original principal on the original date + linked refunds as negative amounts on the
    REFUND date, each counted once. A refund inside the range counts even when its original lies
    outside it. Income keeps net-on-original-date. Unconfirmed (unlinked old) cancellations are
    excluded and counted. The overall net_amount of an original is never used here.
    """
    result = await db.execute(
        select(Transaction).where(
            Transaction.kind.in_([TransactionKind.income, TransactionKind.expense]),
            Transaction.original_id.is_(None),
            Transaction.occurred_on >= start,
            Transaction.occurred_on <= end,
        )
    )
    rows = list(result.scalars().all())
    refund_result = await db.execute(
        select(Transaction).where(
            Transaction.kind == TransactionKind.expense,
            Transaction.original_id.is_not(None),
            Transaction.occurred_on >= start,
            Transaction.occurred_on <= end,
        )
    )
    refund_rows = list(refund_result.scalars().all())
    sums = await _refund_sums(db, [t.id for t in rows])
    origs = await _original_states(db, [r.original_id for r in refund_rows])
    income = expense = 0
    unconfirmed_ids: set[int] = set()
    for t in rows:
        refunded, count = sums.get(t.id, (0, 0))
        net, _, bad = classify_refund_state(t, refunded, count)
        if bad:
            unconfirmed_ids.add(t.id)
        elif t.kind == TransactionKind.income:
            income += net
        else:
            expense += period_contribution(t, net, False)
    for r in refund_rows:
        state = origs.get(r.original_id)
        if state is not None and state[1]:
            unconfirmed_ids.add(r.original_id)
        expense += period_contribution(r, 0, False, state)
    return income, expense, len(unconfirmed_ids)


async def list_refunds(db: AsyncSession, tx_id: int) -> list[Transaction]:
    result = await db.execute(
        select(Transaction)
        .where(Transaction.original_id == tx_id)
        .options(selectinload(Transaction.ledger_entries))
        .order_by(Transaction.occurred_on, Transaction.id)
    )
    rows = list(result.scalars().all())
    await annotate_refunds(db, rows)
    return rows


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_transaction(db: AsyncSession, data: TransactionCreate, commit: bool = True) -> Transaction:
    """commit=False: flush only, so the caller can save other rows (e.g. an ingestion
    event link) in the same unit and commit/rollback once.

    D027: a new expense dated inside an already closed budget period is a correction of that
    closed period (original close untouched; effect reflected once in the current period or
    explicitly held). It is recorded in the same unit as the transaction and ledger rows."""
    key = data.request_key
    fp = corr.fingerprint(op="create", **data.model_dump(mode="json", exclude={"request_key"})) if key else ""
    # Same lock as period/allocation creation and recovery: the budget link is decided from the
    # state read AFTER the lock, so an entry racing a new period can never be missed (PostgreSQL).
    await acquire_financial_lock(db)
    replay = await corr.find_replay(db, key, "create", fp)
    if replay is not None:
        return await _replayed_tx(db, replay)
    try:
        tx, result = await _create_transaction_rows(db, data, key, fp)
        if commit:
            await db.commit()
        else:
            await db.flush()
    except IntegrityError:
        if not commit:
            raise
        await db.rollback()
        replay = await corr.find_replay(db, key, "create", fp) if key else None
        if replay is None:
            raise
        return await _replayed_tx(db, replay)       # a concurrent twin with the same key won
    except BaseException:
        if commit:
            await db.rollback()
        raise
    tx = await _load_tx(db, tx.id)
    tx.budget_correction = result
    return tx


async def _create_transaction_rows(db: AsyncSession, data: TransactionCreate, key: str | None, fp: str):
    tx = Transaction(
        kind=data.kind,
        amount=data.amount,
        occurred_on=data.occurred_on,
        category_id=data.category_id,
        merchant=data.merchant,
        memo=data.memo,
        status=TransactionStatus.normal,
        created_at=_now(),
    )
    db.add(tx)
    await db.flush()  # get tx.id

    entries: list[LedgerEntry] = []

    if data.kind == TransactionKind.income:
        # Cash account increases
        entries.append(LedgerEntry(transaction_id=tx.id, account_id=data.account_id, signed_amount=data.amount))

    elif data.kind == TransactionKind.expense:
        # Cash account decreases (or card liability increases — same sign here, caller decides account)
        entries.append(LedgerEntry(transaction_id=tx.id, account_id=data.account_id, signed_amount=-data.amount))

    elif data.kind == TransactionKind.internal_transfer:
        # From account decreases, to account increases
        entries.append(LedgerEntry(transaction_id=tx.id, account_id=data.from_account_id, signed_amount=-data.amount))
        entries.append(LedgerEntry(transaction_id=tx.id, account_id=data.to_account_id, signed_amount=data.amount))

    elif data.kind == TransactionKind.card_payment:
        # Cash account decreases, card liability account decreases (debt paid off)
        entries.append(LedgerEntry(transaction_id=tx.id, account_id=data.from_account_id, signed_amount=-data.amount))
        entries.append(LedgerEntry(transaction_id=tx.id, account_id=data.card_account_id, signed_amount=data.amount))

    for e in entries:
        db.add(e)

    await _link_budget_movement(db, tx)
    result = await corr.finish(db, {}, "create", tx.id, key, fp)
    return tx, result


async def find_matching_transfers(
    db: AsyncSession, from_account_id: int, to_account_id: int, amount: int, occurred_on
) -> list[Transaction]:
    """Normal internal transfers with the same direction, amount and date (both ledger entries verified)."""
    result = await db.execute(
        select(Transaction)
        .where(
            Transaction.kind == TransactionKind.internal_transfer,
            Transaction.status == TransactionStatus.normal,
            Transaction.amount == amount,
            Transaction.occurred_on == occurred_on,
        )
        .options(selectinload(Transaction.ledger_entries))
        .order_by(Transaction.id)
    )
    return [t for t in result.scalars().all() if is_transfer_match(t, from_account_id, to_account_id, amount, occurred_on)]


def is_transfer_match(tx: Transaction, from_account_id: int, to_account_id: int, amount: int, occurred_on) -> bool:
    if (
        tx.kind != TransactionKind.internal_transfer
        or tx.status != TransactionStatus.normal
        or tx.amount != amount
        or tx.occurred_on != occurred_on
        or len(tx.ledger_entries) != 2
    ):
        return False
    entries = {e.account_id: e.signed_amount for e in tx.ledger_entries}
    return entries == {from_account_id: -amount, to_account_id: amount}


async def create_transfer(db: AsyncSession, data: TransferCreate, commit: bool = True) -> Transaction:
    tc = TransactionCreate(
        kind=TransactionKind.internal_transfer,
        amount=data.amount,
        occurred_on=data.occurred_on,
        from_account_id=data.from_account_id,
        to_account_id=data.to_account_id,
        memo=data.memo,
    )
    return await create_transaction(db, tc, commit=commit)


async def list_transactions(db: AsyncSession, limit: int = 100, offset: int = 0) -> list[Transaction]:
    result = await db.execute(
        select(Transaction)
        .options(selectinload(Transaction.ledger_entries))
        .order_by(Transaction.occurred_on.desc(), Transaction.id.desc())
        .limit(limit).offset(offset)
    )
    rows = list(result.scalars().all())
    await annotate_refunds(db, rows)
    return rows


async def get_transaction(db: AsyncSession, tx_id: int) -> Transaction | None:
    return await _load_tx(db, tx_id)


async def _assert_not_refund_linked(db: AsyncSession, tx: Transaction) -> None:
    """A refund row or an original with linked refunds must not be edited/deleted on its own."""
    linked = tx.original_id is not None
    if not linked:
        count = (await db.execute(
            select(func.count()).select_from(Transaction).where(Transaction.original_id == tx.id)
        )).scalar() or 0
        linked = count > 0
    if linked:
        raise RefundError(409, "환불 내역에 연결된 거래는 단독으로 편집하거나 삭제할 수 없습니다.")


async def update_transaction(db: AsyncSession, tx: Transaction, data: TransactionUpdate) -> Transaction:
    """Edit merchant/memo/category. D027: when the usage of a closed budget period changes, the
    closed original stays untouched and the effect is reflected once or explicitly held, in the
    same commit. A resent request key returns the first result without applying anything again."""
    key = data.request_key
    tx_id = tx.id
    # Shared lock BEFORE the first state read; the row is re-read after it (the caller's copy may
    # be stale) so a concurrent delete/refund/recategorise is seen (PostgreSQL; no-op on SQLite).
    await acquire_financial_lock(db)
    # Omitted field = unchanged. merchant/memo: null is also "unchanged" (as before). category_id:
    # an explicit null means "uncategorised"; an omitted key means "do not touch the category".
    fields: dict = {f: getattr(data, f) for f in ("merchant", "memo") if getattr(data, f) is not None}
    if "category_id" in data.model_fields_set:
        fields["category_id"] = data.category_id
    expected_given = "expected_category_id" in data.model_fields_set
    fp = corr.fingerprint(
        op="update", tx=tx_id, fields=fields, expected=data.expected_category_id if expected_given else "-"
    ) if key else ""
    replay = await corr.find_replay(db, key, "update", fp)
    if replay is not None:
        return await _replayed_tx(db, replay)
    db.expire_all()
    tx = await _load_tx(db, tx_id)
    if tx is None:
        raise RefundError(404, "거래를 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.")
    await _assert_not_refund_linked(db, tx)
    if expected_given and data.expected_category_id != tx.category_id:
        raise BudgetConflict(
            "화면에서 확인한 분류가 현재 저장된 분류와 달라 변경하지 않았습니다. 목록을 새로 확인한 뒤 다시 시도하세요."
        )
    # Only a REAL category change touches the usage record. A memo/merchant edit (or the same
    # category sent again) leaves the usage row, its id, amount and any D027 correction untouched.
    relink = "category_id" in fields and fields["category_id"] != tx.category_id
    try:
        before = await corr.capture(db, tx_id)
        for field, value in fields.items():
            setattr(tx, field, value)
        if relink:
            await _unlink_budget_movement(db, tx_id)
            await _link_budget_movement(db, tx)
        result = await corr.finish(db, before, "update", tx_id, key, fp)
        await db.commit()
    except IntegrityError:
        await db.rollback()
        replay = await corr.find_replay(db, key, "update", fp) if key else None
        if replay is None:
            raise
        return await _replayed_tx(db, replay)
    except BaseException:
        await db.rollback()
        raise
    tx = await _load_tx(db, tx_id)
    tx.budget_correction = result
    return tx


def _sign(n: int) -> int:
    return 1 if n > 0 else -1


def _ledger_matches(orig: Transaction) -> bool:
    entries = sorted(e.signed_amount for e in orig.ledger_entries)
    a = orig.amount
    if orig.kind == TransactionKind.expense:
        return entries == [-a]
    if orig.kind == TransactionKind.income:
        return entries == [a]
    return len(orig.ledger_entries) == 2 and entries == [-a, a]


def _refund_row_matches(orig: Transaction, row: Transaction) -> bool:
    """A linked refund must be the exact opposite of the original on the same accounts."""
    expected: dict[int, int] = {}
    for e in orig.ledger_entries:
        expected[e.account_id] = expected.get(e.account_id, 0) - _sign(e.signed_amount) * row.amount
    actual: dict[int, int] = {}
    for e in row.ledger_entries:
        actual[e.account_id] = actual.get(e.account_id, 0) + e.signed_amount
    return actual == expected and len(row.ledger_entries) == len(orig.ledger_entries)


async def _resolve_refund_budget(
    db: AsyncSession, orig: Transaction, refund_on: date
) -> tuple[BudgetAllocation | None, str | None]:
    """Decide where an expense refund lands in the budget; (allocation, why-not) when none.

    The refund belongs to the single in-progress period that contains the REFUND date. Overlapping
    periods or duplicate allocations are rejected (nothing is picked arbitrarily); a refund date
    inside a closed or not-yet-started period is rejected. No period / no allocation is not an
    error: the ledger, history and spending are saved and the budget simply is not touched.
    """
    periods = list((await db.execute(select(BudgetPeriod))).scalars().all())
    orig_p = [p for p in periods if p.start_date <= orig.occurred_on <= p.end_date]
    refund_p = [p for p in periods if p.start_date <= refund_on <= p.end_date]
    if len(orig_p) > 1 or len(refund_p) > 1:
        raise RefundError(409, "예산 기간이 겹쳐 어느 기간에 속하는지 판단할 수 없어 환불을 기록할 수 없습니다.")
    if not refund_p:
        return None, f"환불일({refund_on.isoformat()})에 해당하는 예산 기간이 없어 예산에는 반영되지 않았습니다. 원장·환불 이력·소비는 정상 기록되었습니다."
    period = refund_p[0]
    computed = _compute_status(period.start_date, period.end_date)
    if period.status == BudgetPeriodStatus.closed or computed == BudgetPeriodStatus.closed:
        raise RefundError(409, "환불일이 이미 마감된 예산 기간에 속해 환불을 기록할 수 없습니다. 마감된 기간은 변경하지 않습니다.")
    if computed != BudgetPeriodStatus.open:
        raise RefundError(409, "환불일이 아직 진행 중이 아닌 예산 기간에 속해 환불을 기록할 수 없습니다.")
    if orig.category_id is None:
        return None, "분류가 없는 지출이라 예산에는 반영되지 않았습니다. 원장·환불 이력·소비는 정상 기록되었습니다."
    allocs = list((await db.execute(
        select(BudgetAllocation).where(
            BudgetAllocation.period_id == period.id,
            BudgetAllocation.category_id == orig.category_id,
        )
    )).scalars().all())
    if not allocs:
        return None, "환불 기간에 이 분류의 예산 배정이 없어 예산에는 반영되지 않았습니다. 원장·환불 이력·소비는 정상 기록되었습니다."
    if len(allocs) > 1:
        raise RefundError(409, "환불 기간에 같은 분류의 예산 배정이 중복되어 어느 배정에 반영할지 판단할 수 없습니다.")
    if orig_p and orig_p[0].id == period.id:
        has_usage = (await db.execute(
            select(BudgetMovement.id).where(
                BudgetMovement.transaction_id == orig.id,
                BudgetMovement.kind == BudgetMovementKind.usage,
            )
        )).first() is not None
        if not has_usage:
            # The original was never counted in this budget; do not credit something never charged.
            return None, "원거래가 이 예산에 사용액으로 기록되지 않아 예산에는 반영되지 않았습니다. 원장·환불 이력·소비는 정상 기록되었습니다."
    return allocs[0], None


async def _apply_refund_budget(db: AsyncSession, orig: Transaction, rev: Transaction, alloc: BudgetAllocation | None) -> None:
    """Link a negative usage to the refund row. The original's usage row is never changed or deleted.

    Older (M1-3) same-period refunds already shrank the original's usage; they are not re-read or
    deducted again. Only a clearly inconsistent original usage (more than one row) is rejected.
    """
    if orig.kind != TransactionKind.expense:
        return
    moves = list((await db.execute(
        select(BudgetMovement).where(
            BudgetMovement.transaction_id == orig.id,
            BudgetMovement.kind == BudgetMovementKind.usage,
        )
    )).scalars().all())
    if len(moves) > 1:
        raise RefundError(409, "예산 사용 내역이 원거래와 일치하지 않아 환불을 기록할 수 없습니다.")
    if alloc is None:
        return
    db.add(BudgetMovement(
        allocation_id=alloc.id,
        transaction_id=rev.id,
        kind=BudgetMovementKind.usage,
        amount=-rev.amount,
    ))


async def _revert_statement_payment(db: AsyncSession, orig: Transaction, rev: Transaction) -> None:
    """A fully cancelled card_payment linked to a statement gives back its paid amount and status in
    the same save as the opposite ledger rows. The link row stays as history."""
    if orig.kind != TransactionKind.card_payment:
        return
    item = (await db.execute(
        select(CardStatementItem).where(CardStatementItem.transaction_id == orig.id)
    )).scalars().first()
    if item is None:
        return
    stmt = await db.get(CardStatement, item.statement_id)
    if stmt is None:
        return
    stmt.paid_amount = max(stmt.paid_amount - item.amount, 0)
    if stmt.billed_amount > 0 and stmt.paid_amount >= stmt.billed_amount:
        stmt.status = StatementStatus.paid
    elif stmt.paid_amount > 0:
        stmt.status = StatementStatus.partial
    else:
        stmt.status = StatementStatus.billed


async def reverse_transaction(
    db: AsyncSession,
    tx_id: int,
    occurred_on: date,
    memo: str | None = None,
    amount: int | None = None,
    expected_remaining: int | None = None,
) -> Transaction:
    """Record a refund/cancel row linked to the original (original_id), with opposite ledger entries.

    Expense: partial or full refund of the remaining amount. Income/transfer/card payment: full only.
    Original principal, date, ledger and budget usage stay; the refund row, its opposite ledger,
    status, link and negative budget usage are saved in one
    transaction and rolled back together on any failure.
    """
    try:
        return await _reverse(db, tx_id, occurred_on, memo, amount, expected_remaining)
    except BaseException:
        await db.rollback()
        raise


async def _reverse(db, tx_id, occurred_on, memo, amount, expected_remaining) -> Transaction:
    # Same shared lock as every budget-link writer, BEFORE the first read: two concurrent refunds
    # of one original are serialised, so the second sees the first and cannot exceed the remaining
    # amount (PostgreSQL; SQLite success is not concurrency evidence).
    await acquire_financial_lock(db)
    orig = await _load_tx(db, tx_id)
    if not orig:
        raise RefundError(404, "거래를 찾을 수 없습니다.")
    if orig.original_id is not None:
        raise RefundError(409, "환불 내역은 다시 취소할 수 없습니다.")

    rows = list((await db.execute(
        select(Transaction).where(Transaction.original_id == orig.id).options(selectinload(Transaction.ledger_entries))
    )).scalars().all())
    refunded = sum(r.amount for r in rows)

    if orig.status == TransactionStatus.cancelled:
        if rows and refunded == orig.amount:
            raise RefundError(409, "이미 전액 취소/환불이 완료된 거래입니다.")
        raise RefundError(409, "원거래와 연결되지 않은 옛 취소 내역이라 자동으로 처리하거나 정정하지 않습니다.")

    if not _ledger_matches(orig):
        raise RefundError(409, "원거래의 계좌 기록이 금액과 일치하지 않아 환불을 기록할 수 없습니다.")
    if orig.status == TransactionStatus.normal and rows:
        raise RefundError(409, "거래 상태와 연결된 환불 내역이 일치하지 않습니다.")
    if orig.status == TransactionStatus.partial_refund and not (rows and 0 < refunded < orig.amount):
        raise RefundError(409, "거래 상태와 연결된 환불 내역이 일치하지 않습니다.")
    if any(not _refund_row_matches(orig, r) for r in rows):
        raise RefundError(409, "연결된 환불 내역의 계좌 기록이 원거래와 일치하지 않습니다.")

    remaining = orig.amount - refunded
    if remaining <= 0:
        raise RefundError(409, "환불할 수 있는 남은 금액이 없습니다.")
    if occurred_on < orig.occurred_on:
        raise RefundError(422, "환불일이 원거래 날짜보다 빠를 수 없습니다.")
    if expected_remaining is not None and expected_remaining != remaining:
        raise RefundError(409, f"확인한 남은 환불 가능액({expected_remaining:,}원)이 현재 값({remaining:,}원)과 달라 처리하지 않았습니다. 목록을 새로 조회한 뒤 다시 확인하세요.")
    if orig.status == TransactionStatus.partial_refund and expected_remaining is None:
        raise RefundError(422, "이미 일부 환불된 거래입니다. 현재 남은 환불 가능액을 확인한 값(expected_remaining)이 필요합니다.")

    if orig.kind == TransactionKind.expense:
        refund_amount = remaining if amount is None else amount
        if refund_amount > remaining:
            raise RefundError(422, f"환불 금액이 남은 환불 가능액({remaining:,}원)을 초과합니다.")
        budget_alloc, budget_note = await _resolve_refund_budget(db, orig, occurred_on)
    else:
        budget_alloc, budget_note = None, None
        if amount is not None and amount != remaining:
            raise RefundError(422, "수입·이체·카드대금 납부는 부분환불 없이 전액 취소만 할 수 있습니다.")
        refund_amount = remaining

    rev = Transaction(
        kind=orig.kind,
        amount=refund_amount,
        occurred_on=occurred_on,
        category_id=orig.category_id,
        merchant=orig.merchant,
        memo=memo or f"취소/환불 — 원거래 #{tx_id}",
        status=TransactionStatus.cancelled,
        original_id=orig.id,
        created_at=_now(),
    )
    db.add(rev)
    await db.flush()
    for entry in orig.ledger_entries:
        db.add(LedgerEntry(
            transaction_id=rev.id,
            account_id=entry.account_id,
            signed_amount=-_sign(entry.signed_amount) * refund_amount,
        ))

    new_refunded = refunded + refund_amount
    orig.status = TransactionStatus.cancelled if new_refunded == orig.amount else TransactionStatus.partial_refund
    await _apply_refund_budget(db, orig, rev, budget_alloc)
    await _revert_statement_payment(db, orig, rev)
    await db.commit()
    row = await _load_tx(db, rev.id)
    if orig.kind == TransactionKind.expense:
        row.budget_applied = budget_alloc is not None
        row.budget_note = budget_note
    return row


async def delete_transaction(db: AsyncSession, tx_id: int, request_key: str | None = None,
                             commit: bool = True) -> None:
    """Delete a transaction and its budget usage. D027: when that usage belonged to a closed budget
    period, the effect is reflected once or explicitly held in the same commit; the result of a
    delete is read from the correction history (GET /budget-periods/corrections)."""
    await acquire_financial_lock(db)           # before the first state read
    fp = corr.fingerprint(op="delete", tx=tx_id) if request_key else ""
    if await corr.find_replay(db, request_key, "delete", fp) is not None:
        return                                  # already processed: nothing is applied again
    tx = await _load_tx(db, tx_id)
    if not tx:
        return
    await _assert_not_refund_linked(db, tx)
    linked = (await db.execute(
        select(CardStatementItem.id).where(
            (CardStatementItem.transaction_id == tx_id) | (CardStatementItem.installment_origin_id == tx_id)
        )
    )).first()
    if linked is not None:
        raise RefundError(409, "카드 명세서에 연결된 거래는 단독으로 삭제할 수 없습니다. 납부는 전액 취소로 되돌리세요.")
    plan_linked = (await db.execute(
        select(PaymentPlan.id).where(PaymentPlan.transaction_id == tx_id)
    )).first()
    if plan_linked is not None:
        raise RefundError(409, "납부 예정에 연결된 거래는 삭제할 수 없습니다. 구독 탭의 납부 예정에서 연결을 먼저 해제하세요.")
    try:
        before = await corr.capture(db, tx_id)
        await _unlink_budget_movement(db, tx_id)
        await corr.finish(db, before, "delete", tx_id, request_key, fp)
        # Clear FK reference in ingestion_events before deleting
        await db.execute(
            update(IngestionEvent)
            .where(IngestionEvent.created_transaction_id == tx_id)
            .values(created_transaction_id=None)
        )
        for entry in tx.ledger_entries:
            await db.delete(entry)
        await db.delete(tx)
        if commit:
            await db.commit()
        else:
            await db.flush()          # the caller owns the single transaction
    except BaseException:
        if commit:
            await db.rollback()
        raise
