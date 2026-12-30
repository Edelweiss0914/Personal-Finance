from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from app.models.account import Account
from app.models.transaction import Transaction, LedgerEntry
from app.models.budget import (
    BudgetPeriod, BudgetAllocation, BudgetMovement, BudgetCloseSnapshot, BudgetCorrectionEntry,
    BudgetCorrectionEvent, BudgetCorrectionOperation,
)
from app.models.purchase import PurchaseGoal
from app.models.account_reconciliation import AccountReconciliation
from app.services.account_service import get_balance
from app.services.budget_correction_service import event_dict


async def export_all(db: AsyncSession) -> dict:
    """Export all data as JSON-serializable dict."""

    # Accounts with balances
    acc_result = await db.execute(select(Account))
    accounts = acc_result.scalars().all()
    accounts_data = []
    for acc in accounts:
        bal = await get_balance(db, acc.id)
        accounts_data.append({
            "id": acc.id, "name": acc.name, "kind": acc.kind.value,
            "opening_balance": acc.opening_balance,
            "opening_date": str(acc.opening_date),
            "active": acc.active, "balance": bal,
            "include_in_spendable": acc.include_in_spendable,
        })

    # Transactions
    tx_result = await db.execute(
        select(Transaction)
        .options(selectinload(Transaction.ledger_entries))
        .order_by(Transaction.occurred_on.asc())
    )
    transactions_data = []
    for tx in tx_result.scalars().all():
        transactions_data.append({
            "id": tx.id, "kind": tx.kind.value, "amount": tx.amount,
            "occurred_on": str(tx.occurred_on), "merchant": tx.merchant,
            "memo": tx.memo, "status": tx.status.value,
            "ledger_entries": [
                {"account_id": e.account_id, "signed_amount": e.signed_amount}
                for e in tx.ledger_entries
            ],
        })

    # Budget periods
    bp_result = await db.execute(
        select(BudgetPeriod)
        .options(
            selectinload(BudgetPeriod.allocations)
            .selectinload(BudgetAllocation.movements)
        )
        .order_by(BudgetPeriod.start_date.asc())
    )
    budgets_data = []
    snap_rows = (await db.execute(select(BudgetCloseSnapshot))).scalars().all()
    snaps = {s.allocation_id: s for s in snap_rows}
    for period in bp_result.scalars().all():
        budgets_data.append({
            "id": period.id,
            "start_date": str(period.start_date),
            "end_date": str(period.end_date),
            "status": period.status.value,
            "rollover_source_id": period.rollover_source_id,
            "allocations": [
                {
                    "id": a.id, "category_id": a.category_id,
                    "allocated": a.allocated, "carry_in": a.carry_in,           # original, never rewritten
                    "protection_policy": a.protection_policy.value,
                    "recognized_expense": a.recognized_expense,
                    "remaining": a.remaining,
                    # D027: effective values and the basis for them, kept apart from the originals
                    "correction_total": a.correction_total,
                    "effective_carry_in": a.effective_carry_in,
                    "effective_budget": a.total_budget,
                    "balance": a.balance,
                    "shortfall": a.overrun,
                    "close_snapshot": _snapshot_json(snaps.get(a.id)),
                }
                for a in period.allocations
            ],
        })

    ev_rows = (await db.execute(
        select(BudgetCorrectionEvent, BudgetCorrectionOperation)
        .join(BudgetCorrectionOperation, BudgetCorrectionOperation.id == BudgetCorrectionEvent.operation_id)
        .order_by(BudgetCorrectionEvent.id.asc())
    )).all()
    entry_rows = (await db.execute(select(BudgetCorrectionEntry).order_by(BudgetCorrectionEntry.id.asc()))).scalars().all()
    corrections_data = [event_dict(e, o) for e, o in ev_rows]
    for c in corrections_data:
        c["created_at"] = str(c["created_at"])
        c["resolved_at"] = str(c["resolved_at"]) if c["resolved_at"] else None
    entries_data = [
        {"id": x.id, "event_id": x.event_id, "allocation_id": x.allocation_id, "amount": x.amount,
         "created_at": str(x.created_at)}
        for x in entry_rows
    ]

    # Purchase goals
    pg_result = await db.execute(select(PurchaseGoal).order_by(PurchaseGoal.priority.asc()))
    goals_data = [
        {
            "id": g.id, "name": g.name, "price": g.price,
            "priority": g.priority, "status": g.status.value,
            "target_date": str(g.target_date) if g.target_date else None,
        }
        for g in pg_result.scalars().all()
    ]

    # Account reconciliations
    rec_result = await db.execute(
        select(AccountReconciliation).order_by(AccountReconciliation.id.asc())
    )
    reconciliations_data = [
        {
            "id": r.id,
            "account_id": r.account_id,
            "kind": r.kind,
            "observed_balance": r.observed_balance,
            "book_balance_before": r.book_balance_before,
            "delta": r.delta,
            "reason": r.reason,
            "request_key": r.request_key,
            "reverses_id": r.reverses_id,
            "created_at": str(r.created_at),
        }
        for r in rec_result.scalars().all()
    ]

    return {
        "exported_at": str(__import__("datetime").datetime.now(__import__("datetime").timezone.utc)),
        "accounts": accounts_data,
        "transactions": transactions_data,
        "budget_periods": budgets_data,
        "budget_corrections": corrections_data,
        "budget_correction_entries": entries_data,
        "purchase_goals": goals_data,
        "account_reconciliations": reconciliations_data,
    }


def _snapshot_json(s: BudgetCloseSnapshot | None) -> dict | None:
    if s is None:
        return None
    return {
        "source": s.source, "allocated": s.allocated, "carry_in": s.carry_in,
        "correction_total": s.correction_total, "usage": s.usage, "balance": s.balance,
        "protection_policy": s.protection_policy, "carry_out": s.carry_out, "created_at": str(s.created_at),
    }
