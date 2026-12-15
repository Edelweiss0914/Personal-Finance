from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from app.core.database import get_db
from app.models.purpose_fund import PurposeFund
from app.schemas.purpose_fund import PurposeFundCreate, PurposeFundRead, PurposeFundUpdate

router = APIRouter(prefix="/purpose-funds", tags=["purpose-funds"])


@router.get("", response_model=list[PurposeFundRead])
async def list_purpose_funds(account_id: int | None = None, db: AsyncSession = Depends(get_db)):
    q = select(PurposeFund).where(PurposeFund.active == True)
    if account_id is not None:
        q = q.where(PurposeFund.account_id == account_id)
    result = await db.execute(q.order_by(PurposeFund.id))
    return result.scalars().all()


@router.post("", response_model=PurposeFundRead, status_code=201)
async def create_purpose_fund(body: PurposeFundCreate, db: AsyncSession = Depends(get_db)):
    pf = PurposeFund(**body.model_dump())
    db.add(pf)
    await db.commit()
    await db.refresh(pf)
    return pf


@router.patch("/{pf_id}", response_model=PurposeFundRead)
async def update_purpose_fund(pf_id: int, body: PurposeFundUpdate, db: AsyncSession = Depends(get_db)):
    pf = await db.get(PurposeFund, pf_id)
    if not pf:
        raise HTTPException(404, "purpose fund not found")
    for field, val in body.model_dump(exclude_none=True).items():
        setattr(pf, field, val)
    await db.commit()
    await db.refresh(pf)
    return pf


@router.delete("/{pf_id}", status_code=204)
async def delete_purpose_fund(pf_id: int, db: AsyncSession = Depends(get_db)):
    pf = await db.get(PurposeFund, pf_id)
    if not pf:
        raise HTTPException(404, "purpose fund not found")
    pf.active = False
    await db.commit()
