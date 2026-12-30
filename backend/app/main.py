from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
from app.api.v1.router import router as v1_router
from app.core.config import settings
from app.core.auth import verify_api_key
from app.core.database import engine, require_schema_0016


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with engine.connect() as conn:
        await require_schema_0016(conn)
    yield


app = FastAPI(title="Personal Finance API", version="0.1.0", lifespan=lifespan)

app.add_middleware(BaseHTTPMiddleware, dispatch=verify_api_key)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(v1_router, prefix="/api/v1")
