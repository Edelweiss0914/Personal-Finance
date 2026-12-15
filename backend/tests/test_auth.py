"""
T13: 비인가 외부 요청 → API 접근 차단 (401)
     - With API_KEY set, requests without header return 401
     - Health endpoint exempt from auth
     - Requests with correct key succeed
"""
import pytest
from httpx import AsyncClient, ASGITransport
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from app.core.database import Base, get_db
from app.main import app
from app.core import config as config_module

pytestmark = pytest.mark.asyncio

TEST_DB_URL = "sqlite+aiosqlite:///:memory:"
TEST_API_KEY = "test-secret-key-12345"


async def _make_client_with_key(db_session: AsyncSession, api_key_value: str):
    async def override_get_db():
        yield db_session

    app.dependency_overrides[get_db] = override_get_db
    # Temporarily set API_KEY
    original_key = config_module.settings.API_KEY
    config_module.settings.API_KEY = api_key_value
    client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    return client, original_key


async def test_T13_no_key_returns_401():
    """Unauthenticated request to protected endpoint returns 401."""
    engine = create_async_engine(TEST_DB_URL, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        client, original = await _make_client_with_key(session, TEST_API_KEY)
        try:
            async with client:
                r = await client.get("/api/v1/accounts")
                assert r.status_code == 401, f"Expected 401, got {r.status_code}"
        finally:
            config_module.settings.API_KEY = original
            app.dependency_overrides.clear()
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
    await engine.dispose()


async def test_T13_health_exempt_from_auth():
    """Health endpoint works without API key even when auth is enabled."""
    engine = create_async_engine(TEST_DB_URL, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        client, original = await _make_client_with_key(session, TEST_API_KEY)
        try:
            async with client:
                r = await client.get("/api/v1/health")
                # Health pings DB — may fail on SQLite (asyncpg dialect check), but should NOT be 401
                assert r.status_code != 401, "Health must not return 401"
        finally:
            config_module.settings.API_KEY = original
            app.dependency_overrides.clear()
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
    await engine.dispose()


async def test_T13_correct_key_succeeds():
    """Correct API key allows access."""
    engine = create_async_engine(TEST_DB_URL, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        client, original = await _make_client_with_key(session, TEST_API_KEY)
        try:
            async with client:
                r = await client.get("/api/v1/accounts", headers={"X-API-Key": TEST_API_KEY})
                assert r.status_code == 200, f"Expected 200, got {r.status_code}: {r.text}"
        finally:
            config_module.settings.API_KEY = original
            app.dependency_overrides.clear()
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
    await engine.dispose()
