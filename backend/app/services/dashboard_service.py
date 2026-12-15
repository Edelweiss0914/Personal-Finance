from datetime import date
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from sqlalchemy.orm import selectinload
from app.models.account import Account
from app.models.transaction import Transaction, TransactionKind
from app.models.budget import BudgetPeriod, BudgetAllocation, BudgetPeriodStatus
from app.models.subscription import Subscription
from app.models.purchase import PurchaseGoal, PurchaseGoalStatus
from app.schemas.dashboard import DashboardResponse, AccountSummary, PeriodSummary
from app.services.account_service import get_balance


async def get_dashboard(db: AsyncSession) -> DashboardResponse:
    today = date.today()

    # Accounts
    result = await db.execute(select(Account).where(Account.active == True))
    accounts = list(result.scalars().all())
    account_summaries = []
    total_balance = 0
    for acc in accounts:
        bal = await get_balance(db, acc.id)
        total_balance += bal
        account_summaries.append(AccountSummary(id=acc.id, name=acc.name, balance=bal, kind=acc.kind.value))

    # Current open period
    period_result = await db.execute(
        select(BudgetPeriod)
        .where(BudgetPeriod.status == BudgetPeriodStatus.open)
        .where(BudgetPeriod.start_date <= today)
        .where(BudgetPeriod.end_date >= today)
        .options(
            selectinload(BudgetPeriod.allocations)
            .selectinload(BudgetAllocation.movements)
        )
        .order_by(BudgetPeriod.start_date.desc())
        .limit(1)
    )
    current_period = period_result.scalar_one_or_none()

    period_summary = None
    if current_period:
        # Income and expense from transactions in period
        income_result = await db.execute(
            select(func.coalesce(func.sum(Transaction.amount), 0))
            .where(Transaction.kind == TransactionKind.income)
            .where(Transaction.occurred_on >= current_period.start_date)
            .where(Transaction.occurred_on <= current_period.end_date)
        )
        total_income = income_result.scalar() or 0

        expense_result = await db.execute(
            select(func.coalesce(func.sum(Transaction.amount), 0))
            .where(Transaction.kind == TransactionKind.expense)
            .where(Transaction.occurred_on >= current_period.start_date)
            .where(Transaction.occurred_on <= current_period.end_date)
        )
        total_expense = expense_result.scalar() or 0

        overrun_cats = []
        for alloc in current_period.allocations:
            if alloc.overrun > 0:
                overrun_cats.append(str(alloc.category_id))

        period_summary = PeriodSummary(
            period_id=current_period.id,
            start_date=current_period.start_date,
            end_date=current_period.end_date,
            total_income=total_income,
            total_expense=total_expense,
            allocation_count=len(current_period.allocations),
            overrun_categories=overrun_cats,
        )

    # Active subscriptions
    sub_result = await db.execute(select(func.count()).select_from(Subscription).where(Subscription.active == True))
    active_subs = sub_result.scalar() or 0

    # Active purchase goals
    goal_result = await db.execute(
        select(func.count()).select_from(PurchaseGoal).where(
            PurchaseGoal.status.in_([PurchaseGoalStatus.wishlist, PurchaseGoalStatus.planned])
        )
    )
    active_goals = goal_result.scalar() or 0

    return DashboardResponse(
        reference_date=today,
        accounts=account_summaries,
        total_balance=total_balance,
        current_period=period_summary,
        active_subscriptions_count=active_subs,
        active_purchase_goals_count=active_goals,
    )
