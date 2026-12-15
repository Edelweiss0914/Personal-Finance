from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from app.models.account import Account
from app.models.transaction import LedgerEntry
from app.schemas.account import AccountCreate, AccountUpdate


async def create_account(db: AsyncSession, data: AccountCreate) -> Account:
    account = Account(
        name=data.name,
        kind=data.kind,
        opening_balance=data.opening_balance,
        opening_date=data.opening_date,
        note=data.note,
        created_at=datetime.now(timezone.utc),
    )
    db.add(account)
    await db.commit()
    await db.refresh(account)
    return account


async def list_accounts(db: AsyncSession) -> list[Account]:
    result = await db.execute(select(Account).where(Account.active == True))
    return list(result.scalars().all())


async def get_account(db: AsyncSession, account_id: int) -> Account | None:
    return await db.get(Account, account_id)


async def update_account(db: AsyncSession, account: Account, data: AccountUpdate) -> Account:
    for field, value in data.model_dump(exclude_none=True).items():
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
