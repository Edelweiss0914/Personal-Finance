from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from app.core.database import get_db
from app.models.category import Category
from app.schemas.category import CategoryCreate, CategoryRead, CategoryUpdate

router = APIRouter(prefix="/categories", tags=["categories"])


class ReorderItem(BaseModel):
    id: int
    sort_order: int


@router.get("", response_model=list[CategoryRead])
async def list_categories(kind: str | None = None, include_inactive: bool = False,
                          db: AsyncSession = Depends(get_db)):
    """기본은 활성 분류만(새 선택용). include_inactive=true 는 과거 이력 표시용으로 비활성도 포함한다."""
    q = select(Category)
    if not include_inactive:
        q = q.where(Category.active == True)
    if kind:
        q = q.where(Category.kind == kind)
    result = await db.execute(q.order_by(Category.sort_order, Category.name))
    return result.scalars().all()


@router.post("/reorder", status_code=204)
async def reorder_categories(items: list[ReorderItem], db: AsyncSession = Depends(get_db)):
    for item in items:
        cat = await db.get(Category, item.id)
        if cat:
            cat.sort_order = item.sort_order
    await db.commit()


@router.post("", response_model=CategoryRead, status_code=201)
async def create_category(body: CategoryCreate, db: AsyncSession = Depends(get_db)):
    cat = Category(name=body.name, kind=body.kind, is_essential=body.is_essential)
    db.add(cat)
    await db.commit()
    await db.refresh(cat)
    return cat


@router.patch("/{category_id}", response_model=CategoryRead)
async def update_category(category_id: int, body: CategoryUpdate, db: AsyncSession = Depends(get_db)):
    cat = await db.get(Category, category_id)
    if not cat:
        raise HTTPException(404, "category not found")
    for field, val in body.model_dump(exclude_none=True).items():
        setattr(cat, field, val)
    await db.commit()
    await db.refresh(cat)
    return cat
