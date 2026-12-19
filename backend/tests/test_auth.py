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


# ── 소유자 이메일 인증 도입 후 전역 키 검사 경계(미들웨어) ─────────────────────────────────────

OWNER_EXACT = [("GET", "/api/v1/owner-auth/status"), ("POST", "/api/v1/owner-auth/request-code"),
               ("POST", "/api/v1/owner-auth/verify-code"), ("POST", "/api/v1/owner-auth/logout")]
BACKUP_EXACT = [("GET", "/api/v1/backups/download"), ("POST", "/api/v1/backups/preview"), ("POST", "/api/v1/backups/restore")]


async def test_middleware_delegates_exactly_seven_method_path_pairs():
    from app.core import auth as auth_module
    assert set(auth_module.DELEGATED_ROUTES) == set(OWNER_EXACT) | set(BACKUP_EXACT)
    assert len(auth_module.DELEGATED_ROUTES) == 7


async def test_exact_routes_reach_their_own_guard_while_api_key_is_set(client, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", TEST_API_KEY)
    for m, p in BACKUP_EXACT:                              # 키·세션 없음 → 라우트의 401(소유자 인증 꺼져 있어도 키 수단은 준비됨)
        r = await client.request(m, p, content=b"x")
        assert r.status_code == 401 and r.json()["detail"]["code"] == "owner_auth_required", (m, p)
    for m, p in OWNER_EXACT:                               # 소유자 인증이 꺼진 기본 설정 → 라우트가 닫음(키 불필요)
        r = await client.request(m, p, content=b"{}")
        if m == "GET":
            assert r.status_code == 200 and r.json()["enabled"] is False, (m, p)
        else:
            assert r.status_code == 403 and r.json()["detail"]["code"] == "owner_auth_disabled", (m, p)


async def test_non_exact_paths_methods_keep_global_key_requirement(client, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", TEST_API_KEY)
    for m, p in [("GET", "/api/v1/backups/download/"), ("DELETE", "/api/v1/backups/download"), ("PUT", "/api/v1/backups/preview"),
                 ("POST", "/api/v1/backups/restore/"), ("GET", "/api/v1/backups"), ("GET", "/api/v1/backups/download/x"),
                 ("GET", "/api/v1/owner-auth/status/"), ("POST", "/api/v1/owner-auth/status"), ("GET", "/api/v1/owner-auth/logout"),
                 ("GET", "/api/v1/owner-auth/other"), ("GET", "/api/v1/owner-auth"), ("GET", "/api/v1/backups-extra/download"),
                 ("GET", "/api/v1/accounts"), ("POST", "/api/v1/transactions")]:
        r = await client.request(m, p, content=b"x")
        assert r.status_code == 401 and r.json() == {"detail": "Invalid or missing API key"}, (m, p, r.status_code)
        assert r.headers.get("www-authenticate") == "ApiKey"


async def test_wrong_explicit_key_rejected_on_owner_auth_status_but_valid_or_absent_passes(client, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", TEST_API_KEY)
    assert (await client.get("/api/v1/owner-auth/status", headers={"X-API-Key": "wrong"})).status_code == 401
    assert (await client.get("/api/v1/owner-auth/status", headers={"X-API-Key": TEST_API_KEY})).status_code == 200
    assert (await client.get("/api/v1/owner-auth/status")).status_code == 200


async def test_general_policy_unchanged_in_dev_mode_and_with_key(client, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", "")
    assert (await client.get("/api/v1/accounts")).status_code == 200
    assert (await client.get("/api/v1/owner-auth/status")).status_code == 200
    monkeypatch.setattr(config_module.settings, "API_KEY", TEST_API_KEY)
    assert (await client.get("/api/v1/accounts")).status_code == 401
    assert (await client.get("/api/v1/accounts", headers={"X-API-Key": "wrong"})).status_code == 401
    assert (await client.get("/api/v1/accounts", headers={"X-API-Key": TEST_API_KEY})).status_code == 200
    assert (await client.get("/api/v1/health")).status_code == 200
