from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from app.models.account import Account, AccountKind
from app.models.transaction import LedgerEntry
from app.schemas.account import AccountCreate, AccountUpdate


class SpendableCardError(ValueError):
    """Card accounts cannot be part of the spendable amount (card debt is deducted separately)."""


async def create_account(db: AsyncSession, data: AccountCreate) -> Account:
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


async def list_accounts(db: AsyncSession, include_inactive: bool = False) -> list[Account]:
    stmt = select(Account) if include_inactive else select(Account).where(Account.active == True)
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def get_account(db: AsyncSession, account_id: int) -> Account | None:
    return await db.get(Account, account_id)


async def update_account(db: AsyncSession, account: Account, data: AccountUpdate) -> Account:
    changes = data.model_dump(exclude_none=True)
    new_kind = changes.get("kind", account.kind)
    new_flag = changes.get("include_in_spendable", account.include_in_spendable)
    if new_kind == AccountKind.card and new_flag:
        raise SpendableCardError("카드 계좌는 자유 사용 가능액에 포함할 수 없습니다")
    for field, value in changes.items():
        setattr(account, field, value)
    await db.commit()
    await db.refresh(account)
    return account


async def get_balance(db: AsyncSession, account_id: int) -> int:
    """opening_balance + sum of ledger signed_amounts"""
    account = await db.get(Account, account_id)
    if account is None:
        return 0
    result = await db.execute(
        select(func.coalesce(func.sum(LedgerEntry.signed_amount), 0))
        .where(LedgerEntry.account_id == account_id)
    )
    ledger_sum = result.scalar()
    return account.opening_balance + (ledger_sum or 0)
