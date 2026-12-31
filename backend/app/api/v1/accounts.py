from typing import Annotated
from fastapi import APIRouter, Depends, HTTPException, Query, Path
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.account import AccountCreate, AccountRead, AccountUpdate
from app.schemas.reconciliation import (
    ReconciliationRead, ReconciliationCreate, ReconciliationPreview, ReconciliationPreviewRequest,
)
from app.services import account_service, reconciliation_service

router = APIRouter(prefix="/accounts", tags=["accounts"])


def _make_account_read(acc, summary: dict) -> AccountRead:
    return AccountRead(
        id=acc.id,
        name=acc.name,
        kind=acc.kind,
        opening_balance=acc.opening_balance,
        opening_date=acc.opening_date,
        active=acc.active,
        note=acc.note,
        include_in_spendable=acc.include_in_spendable,
        created_at=acc.created_at,
        balance=summary["balance"],
        reconciliation_adjustment_total=summary["reconciliation_adjustment_total"],
        has_reconciliation_adjustments=summary["has_reconciliation_adjustments"],
    )


@router.get("", response_model=list[AccountRead])
async def list_accounts(include_inactive: bool = False, db: AsyncSession = Depends(get_db)):
    accounts = await account_service.list_accounts(db, include_inactive=include_inactive)
    result = []
    for acc in accounts:
        summary = await account_service.get_balance_summary(db, acc.id)
        result.append(_make_account_read(acc, summary))
    return result


@router.post("", response_model=AccountRead, status_code=201)
async def create_account(data: AccountCreate, db: AsyncSession = Depends(get_db)):
    acc = await account_service.create_account(db, data)
    return AccountRead(
        id=acc.id,
        name=acc.name,
        kind=acc.kind,
        opening_balance=acc.opening_balance,
        opening_date=acc.opening_date,
        active=acc.active,
        note=acc.note,
        include_in_spendable=acc.include_in_spendable,
        created_at=acc.created_at,
        balance=acc.opening_balance,
        reconciliation_adjustment_total=0,
        has_reconciliation_adjustments=False,
    )


@router.patch("/{account_id}", response_model=AccountRead)
async def update_account(account_id: int, data: AccountUpdate, db: AsyncSession = Depends(get_db)):
    await account_service.acquire_financial_lock(db)
    acc = await account_service.get_account(db, account_id)
    if not acc:
        raise HTTPException(status_code=404, detail="Account not found")
    try:
        acc = await account_service.update_account(db, acc, data)
    except account_service.SpendableCardError as e:
        raise HTTPException(status_code=422, detail=str(e))
    except account_service.AccountHistoryConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    if acc is None:
        raise HTTPException(status_code=404, detail="Account not found")
    summary = await account_service.get_balance_summary(db, acc.id)
    return _make_account_read(acc, summary)


@router.get("/{account_id}/reconciliations", response_model=list[ReconciliationRead])
async def list_reconciliations(
    account_id: int,
    limit: int = Query(50, ge=1, le=200),
    before_id: int | None = Query(None, gt=0),
    request_key: str | None = Query(None, min_length=1, max_length=100),
    db: AsyncSession = Depends(get_db),
):
    acc = await account_service.get_account(db, account_id)
    if not acc:
        raise HTTPException(status_code=404, detail="Account not found")
    recs = await account_service.list_reconciliations(db, account_id, limit, before_id, request_key)
    return recs



@router.post("/{account_id}/reconciliations/preview", response_model=ReconciliationPreview)
async def preview_reconciliation(
    account_id: Annotated[int, Path(gt=0, le=2147483647)],
    data: ReconciliationPreviewRequest,
    db: AsyncSession = Depends(get_db),
):
    try:
        return await reconciliation_service.preview_reconciliation(db, account_id, data)
    except reconciliation_service.NotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except reconciliation_service.ConflictError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except reconciliation_service.InvalidError as e:
        raise HTTPException(status_code=422, detail=str(e))


@router.post("/{account_id}/reconciliations", response_model=ReconciliationRead, status_code=201)
async def create_reconciliation(
    account_id: Annotated[int, Path(gt=0, le=2147483647)],
    data: ReconciliationCreate,
    db: AsyncSession = Depends(get_db),
):
    try:
        return await reconciliation_service.create_reconciliation(db, account_id, data)
    except reconciliation_service.NotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except reconciliation_service.ConflictError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except reconciliation_service.InvalidError as e:
        raise HTTPException(status_code=422, detail=str(e))
