from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.account import AccountCreate, AccountRead, AccountUpdate
from app.services import account_service

router = APIRouter(prefix="/accounts", tags=["accounts"])


@router.get("", response_model=list[AccountRead])
async def list_accounts(include_inactive: bool = False, db: AsyncSession = Depends(get_db)):
    accounts = await account_service.list_accounts(db, include_inactive=include_inactive)
    result = []
    for acc in accounts:
        balance = await account_service.get_balance(db, acc.id)
        result.append(AccountRead(
            id=acc.id, name=acc.name, kind=acc.kind,
            opening_balance=acc.opening_balance, opening_date=acc.opening_date,
            active=acc.active, note=acc.note, include_in_spendable=acc.include_in_spendable,
            created_at=acc.created_at,
            balance=balance,
        ))
    return result


@router.post("", response_model=AccountRead, status_code=201)
async def create_account(data: AccountCreate, db: AsyncSession = Depends(get_db)):
    acc = await account_service.create_account(db, data)
    return AccountRead(
        id=acc.id, name=acc.name, kind=acc.kind,
        opening_balance=acc.opening_balance, opening_date=acc.opening_date,
        active=acc.active, note=acc.note, include_in_spendable=acc.include_in_spendable,
            created_at=acc.created_at,
        balance=acc.opening_balance,
    )


@router.patch("/{account_id}", response_model=AccountRead)
async def update_account(account_id: int, data: AccountUpdate, db: AsyncSession = Depends(get_db)):
    acc = await account_service.get_account(db, account_id)
    if not acc:
        raise HTTPException(status_code=404, detail="Account not found")
    try:
        acc = await account_service.update_account(db, acc, data)
    except account_service.SpendableCardError as e:
        raise HTTPException(status_code=422, detail=str(e))
    balance = await account_service.get_balance(db, acc.id)
    return AccountRead(
        id=acc.id, name=acc.name, kind=acc.kind,
        opening_balance=acc.opening_balance, opening_date=acc.opening_date,
        active=acc.active, note=acc.note, include_in_spendable=acc.include_in_spendable,
            created_at=acc.created_at,
        balance=balance,
    )
