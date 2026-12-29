from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from app.core.database import get_db
from app.models.obligation import Obligation
from app.schemas.obligation import ObligationCreate, ObligationRead, ObligationUpdate

router = APIRouter(prefix="/obligations", tags=["obligations"])


@router.get("", response_model=list[ObligationRead])
async def list_obligations(settled: bool = False, db: AsyncSession = Depends(get_db)):
    q = select(Obligation).where(Obligation.settled == settled)
    result = await db.execute(q.order_by(Obligation.due_date.asc().nulls_last()))
    return result.scalars().all()


@router.post("", response_model=ObligationRead, status_code=201)
async def create_obligation(body: ObligationCreate, db: AsyncSession = Depends(get_db)):
    obl = Obligation(**body.model_dump())
    db.add(obl)
    await db.commit()
    await db.refresh(obl)
    return obl


@router.patch("/{obl_id}", response_model=ObligationRead)
async def update_obligation(obl_id: int, body: ObligationUpdate, db: AsyncSession = Depends(get_db)):
    obl = await db.get(Obligation, obl_id)
    if not obl:
        raise HTTPException(404, "obligation not found")
    update = body.model_dump(exclude_none=True)
    if "due_date" in body.model_fields_set:
        update["due_date"] = body.due_date
    for field, val in update.items():
        setattr(obl, field, val)
    await db.commit()
    await db.refresh(obl)
    return obl


@router.delete("/{obl_id}", status_code=204)
async def delete_obligation(obl_id: int, db: AsyncSession = Depends(get_db)):
    obl = await db.get(Obligation, obl_id)
    if not obl:
        raise HTTPException(404, "obligation not found")
    await db.delete(obl)
    await db.commit()
