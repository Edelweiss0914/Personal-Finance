from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update, delete
from sqlalchemy.orm import selectinload
from app.models.transaction import Transaction, LedgerEntry, TransactionKind, TransactionStatus
from app.models.ingestion import IngestionEvent
from app.models.budget import BudgetPeriod, BudgetAllocation, BudgetMovement, BudgetMovementKind, BudgetPeriodStatus
from app.schemas.transaction import TransactionCreate, TransactionUpdate, TransferCreate
from app.services.budget_service import BudgetConflict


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
            BudgetPeriod.status.in_([BudgetPeriodStatus.open, BudgetPeriodStatus.closed]),
        )
    )
    periods = list(result.scalars().all())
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
    return result.scalar_one_or_none()


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_transaction(db: AsyncSession, data: TransactionCreate, commit: bool = True) -> Transaction:
    """commit=False: flush only, so the caller can save other rows (e.g. an ingestion
    event link) in the same unit and commit/rollback once."""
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
    if commit:
        await db.commit()
    else:
        await db.flush()
    return await _load_tx(db, tx.id)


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
    return list(result.scalars().all())


async def get_transaction(db: AsyncSession, tx_id: int) -> Transaction | None:
    return await _load_tx(db, tx_id)


async def update_transaction(db: AsyncSession, tx: Transaction, data: TransactionUpdate) -> Transaction:
    for field, value in data.model_dump(exclude_none=True).items():
        setattr(tx, field, value)
    await _unlink_budget_movement(db, tx.id)
    await _link_budget_movement(db, tx)
    await db.commit()
    return await _load_tx(db, tx.id)


async def reverse_transaction(db: AsyncSession, tx_id: int, occurred_on: str, memo: str | None = None) -> Transaction:
    """Create a reversal transaction with opposite ledger entries and mark original as cancelled."""
    orig = await _load_tx(db, tx_id)
    if not orig:
        raise ValueError("Transaction not found")

    from datetime import date as _date
    rev = Transaction(
        kind=orig.kind,
        amount=orig.amount,
        occurred_on=_date.fromisoformat(occurred_on),
        category_id=orig.category_id,
        merchant=orig.merchant,
        memo=memo or f"취소/환불 — 원거래 #{tx_id}",
        status=TransactionStatus.cancelled,
        created_at=_now(),
    )
    db.add(rev)
    await db.flush()

    for entry in orig.ledger_entries:
        db.add(LedgerEntry(
            transaction_id=rev.id,
            account_id=entry.account_id,
            signed_amount=-entry.signed_amount,
        ))

    orig.status = TransactionStatus.cancelled
    await _unlink_budget_movement(db, tx_id)
    await db.commit()
    return await _load_tx(db, rev.id)


async def delete_transaction(db: AsyncSession, tx_id: int) -> None:
    tx = await _load_tx(db, tx_id)
    if not tx:
        return
    await _unlink_budget_movement(db, tx_id)
    # Clear FK reference in ingestion_events before deleting
    await db.execute(
        update(IngestionEvent)
        .where(IngestionEvent.created_transaction_id == tx_id)
        .values(created_transaction_id=None)
    )
    for entry in tx.ledger_entries:
        await db.delete(entry)
    await db.delete(tx)
    await db.commit()
