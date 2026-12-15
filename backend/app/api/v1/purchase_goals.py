from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.purchase import PurchaseGoalCreate, PurchaseGoalRead, PurchaseGoalUpdate, PurchaseSimulateRequest, PurchaseSimulateResult
from app.services import purchase_service

router = APIRouter(prefix="/purchase-goals", tags=["purchase-goals"])


@router.get("", response_model=list[PurchaseGoalRead])
async def list_goals(db: AsyncSession = Depends(get_db)):
    return await purchase_service.list_goals(db)


@router.post("", response_model=PurchaseGoalRead, status_code=201)
async def create_goal(data: PurchaseGoalCreate, db: AsyncSession = Depends(get_db)):
    return await purchase_service.create_goal(db, data)


@router.patch("/{goal_id}", response_model=PurchaseGoalRead)
async def update_goal(goal_id: int, data: PurchaseGoalUpdate, db: AsyncSession = Depends(get_db)):
    goal = await purchase_service.get_goal(db, goal_id)
    if not goal:
        raise HTTPException(status_code=404, detail="Goal not found")
    return await purchase_service.update_goal(db, goal, data)


@router.post("/simulate", response_model=PurchaseSimulateResult)
async def simulate(data: PurchaseSimulateRequest):
    return purchase_service.simulate(data)
