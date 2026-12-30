from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, exists
from app.models.account import Account, AccountKind
from app.models.transaction import LedgerEntry
from app.models.account_reconciliation import AccountReconciliation
from app.schemas.account import AccountCreate, AccountUpdate
from app.services.financial_lock_service import acquire_financial_lock


class SpendableCardError(ValueError):
    """Card accounts cannot be part of the spendable amount (card debt is deducted separately)."""


class AccountHistoryConflict(ValueError):
    """Cannot change account fields that conflict with existing history."""


async def create_account(db: AsyncSession, data: AccountCreate) -> Account:
    try:
        await acquire_financial_lock(db)
        account = Account(
            name=data.name,
            kind=data.kind,
            opening_balance=data.opening_balance,
            opening_date=data.opening_date,
            note=data.note,
            include_in_spendable=data.include_in_spendable,
            created_at=datetime.now(timezone.utc),
        )
        db.add(account)
        await db.commit()
        await db.refresh(account)
        return account
    except BaseException:
        await db.rollback()
        raise


async def list_accounts(db: AsyncSession, include_inactive: bool = False) -> list[Account]:
    stmt = select(Account) if include_inactive else select(Account).where(Account.active == True)
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def get_account(db: AsyncSession, account_id: int) -> Account | None:
    return await db.get(Account, account_id)


async def update_account(db: AsyncSession, account: Account, data: AccountUpdate) -> Account | None:
    account_id = account.id
    try:
        await acquire_financial_lock(db)
        account = await db.get(Account, account_id, populate_existing=True)
        if account is None:
            await db.rollback()
            return None

        changes = data.model_dump(exclude_none=True)
        new_kind = changes.get("kind", account.kind)
        new_flag = changes.get("include_in_spendable", account.include_in_spendable)
        if new_kind == AccountKind.card and new_flag:
            raise SpendableCardError("카드 계좌는 자유 사용 가능액에 포함할 수 없습니다")

        if "opening_balance" in changes and changes["opening_balance"] != account.opening_balance:
            has_adjust_history = await db.scalar(
                select(exists().where(
                    AccountReconciliation.account_id == account_id,
                    AccountReconciliation.kind.in_(["adjust", "reverse"]),
                ))
            )
            if has_adjust_history:
                raise AccountHistoryConflict("조정 이력이 있는 계좌의 초기 잔액은 변경할 수 없습니다")

        if "kind" in changes and changes["kind"] != account.kind:
            has_any_history = await db.scalar(
                select(exists().where(AccountReconciliation.account_id == account_id))
            )
            if has_any_history:
                raise AccountHistoryConflict("이력이 있는 계좌의 종류는 변경할 수 없습니다")

        for field, value in changes.items():
            setattr(account, field, value)

        await db.commit()
        await db.refresh(account)
        return account
    except BaseException:
        await db.rollback()
        raise


async def get_balance_summary(db: AsyncSession, account_id: int) -> dict:
    ledger_sub = (
        select(func.coalesce(func.sum(LedgerEntry.signed_amount), 0))
        .where(LedgerEntry.account_id == account_id)
        .scalar_subquery()
    )
    recs_sub = (
        select(func.coalesce(func.sum(AccountReconciliation.delta), 0))
        .where(AccountReconciliation.account_id == account_id)
        .scalar_subquery()
    )
    has_sub = (
        exists().where(
            AccountReconciliation.account_id == account_id,
            AccountReconciliation.kind.in_(["adjust", "reverse"]),
        )
    )
    stmt = select(
        Account.opening_balance,
        ledger_sub,
        recs_sub,
        has_sub,
    ).where(Account.id == account_id)

    result = await db.execute(stmt)
    row = result.one_or_none()
    if row is None:
        return {
            "balance": 0,
            "reconciliation_adjustment_total": 0,
            "has_reconciliation_adjustments": False,
        }
    return {
        "balance": int(row[0]) + int(row[1]) + int(row[2]),
        "reconciliation_adjustment_total": int(row[2]),
        "has_reconciliation_adjustments": bool(row[3]),
    }


async def get_balance(db: AsyncSession, account_id: int) -> int:
    summary = await get_balance_summary(db, account_id)
    return summary["balance"]


async def list_reconciliations(
    db: AsyncSession,
    account_id: int,
    limit: int = 50,
    before_id: int | None = None,
    request_key: str | None = None,
) -> list[AccountReconciliation]:
    stmt = select(AccountReconciliation).where(AccountReconciliation.account_id == account_id)
    if before_id is not None:
        stmt = stmt.where(AccountReconciliation.id < before_id)
    if request_key is not None:
        stmt = stmt.where(AccountReconciliation.request_key == request_key)
    stmt = stmt.order_by(AccountReconciliation.id.desc()).limit(limit)
    result = await db.execute(stmt)
    return list(result.scalars().all())
