from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from app.models.account import Account
from app.models.transaction import Transaction, LedgerEntry
from app.models.budget import BudgetPeriod, BudgetAllocation, BudgetMovement
from app.models.purchase import PurchaseGoal
from app.services.account_service import get_balance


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
    for period in bp_result.scalars().all():
        budgets_data.append({
            "id": period.id,
            "start_date": str(period.start_date),
            "end_date": str(period.end_date),
            "status": period.status.value,
            "allocations": [
                {
                    "id": a.id, "category_id": a.category_id,
                    "allocated": a.allocated, "carry_in": a.carry_in,
                    "protection_policy": a.protection_policy.value,
                    "recognized_expense": a.recognized_expense,
                    "remaining": a.remaining,
                }
                for a in period.allocations
            ],
        })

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

    return {
        "exported_at": str(__import__("datetime").datetime.now(__import__("datetime").timezone.utc)),
        "accounts": accounts_data,
        "transactions": transactions_data,
        "budget_periods": budgets_data,
        "purchase_goals": goals_data,
    }
