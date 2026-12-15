from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.services import export_service

router = APIRouter(tags=["export"])


@router.get("/export")
async def export_data(db: AsyncSession = Depends(get_db)):
    data = await export_service.export_all(db)
    return JSONResponse(content=data)
