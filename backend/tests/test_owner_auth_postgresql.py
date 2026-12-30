"""소유자 이메일 인증의 PostgreSQL 합격 시험. 기존 test_backup_postgresql.py 의 격리 fixture(전용 bkt_* 스키마 + 실제 alembic
체인)를 재사용한다. 합성 시계·합성 전송기만 쓰며 실제 메일/SMTP/네트워크는 없다. BACKUP_TEST_DATABASE_URL 이 없으면 건너뛴다."""
import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest
import pytest_asyncio
import sqlalchemy as sa
from fastapi import Request
from httpx import ASGITransport, AsyncClient
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.core import config as config_module
from app.core.database import get_db
from app.main import app
from app.services import backup_format as bf
from app.services import mail_service
from app.services import owner_auth_service as svc
from tests.test_backup_postgresql import (  # noqa: F401  (dbs 는 pytest fixture 로 재사용)
    AUTH_TABLES, KEY, MIGRATIONS, PG_URL, legacy_tables, _alembic_upgrade, _engine, _open_dbs, auth_rows, dbs, raw_tables, seed, seed_auth, seed_rows,
)
from tests.test_owner_auth import CODE, ORIGIN, SMTP_PASSWORD, Clock, FakeTransport, owner_settings

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(not PG_URL, reason="BACKUP_TEST_DATABASE_URL 미설정: 격리 PostgreSQL 시험은 건너뜀"),
]

BASE = "/api/v1/owner-auth"


@pytest_asyncio.fixture
async def env(dbs, monkeypatch):
    owner_settings(monkeypatch)
    monkeypatch.setattr(config_module.settings, "API_KEY", "")
    clock = Clock()
    transport = FakeTransport()
    monkeypatch.setattr(svc, "utcnow", clock)
    monkeypatch.setattr(mail_service, "get_transport", lambda: transport)
    monkeypatch.setattr(svc, "_new_code", lambda: CODE)

    async def override(request: Request):
        async with dbs.session(request.headers.get("X-Test-Db", "src")) as s:     # 요청마다 새 세션/연결(실제 서버와 같은 형태)
            yield s

    app.dependency_overrides[get_db] = override
    yield dbs, clock, transport
    app.dependency_overrides.clear()


def new_client(raise_app_exceptions: bool = True) -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app, raise_app_exceptions=raise_app_exceptions), base_url=ORIGIN, timeout=60)


async def boot(c) -> str:
    r = await c.get(f"{BASE}/status")
    assert r.status_code == 200, r.text
    return r.json()["csrf_token"]


async def post(c, path, csrf, body=None, **kw):
    return await c.post(f"{BASE}/{path}", json=body if body is not None else {}, headers={"Origin": ORIGIN, "X-CSRF-Token": csrf, **kw.pop("headers", {})}, **kw)


def code_of(r) -> str:
    return r.json()["detail"]["code"]


async def recreate_engine(dbs, which="src"):
    """연결 풀을 완전히 버리고 같은 스키마에 새 엔진을 연다(프로세스 재시작에 해당)."""
    async with dbs.engines[which].connect() as c:
        schema = (await c.execute(sa.text("SELECT current_schema()"))).scalar_one()
    await dbs.engines[which].dispose()
    eng = _engine(schema)
    dbs.engines[which] = eng
    dbs.factories[which] = async_sessionmaker(eng, expire_on_commit=False)


async def scalar(engine, sql, **params):
    async with engine.connect() as c:
        return (await c.execute(sa.text(sql), params)).scalar_one()


# ── 병렬 소비 ─────────────────────────────────────────────────────────────────────────────────

async def test_parallel_verify_issues_exactly_one_session(env):
    dbs, clock, transport = env
    async with new_client() as c:
        csrf = await boot(c)
        assert (await post(c, "request-code", csrf)).status_code == 200
        results = await asyncio.gather(*[post(c, "verify-code", csrf, {"code": CODE}) for _ in range(10)])
    ok = [r for r in results if r.status_code == 200]
    assert len(ok) == 1, [(r.status_code, r.text[:80]) for r in results]
    assert all(r.status_code == 409 and code_of(r) == "owner_code_consumed" for r in results if r is not ok[0])
    e = dbs.engines["src"]
    assert await scalar(e, "SELECT count(*) FROM owner_auth_contexts WHERE authenticated_at IS NOT NULL AND revoked_at IS NULL") == 1
    assert await scalar(e, "SELECT count(*) FROM owner_auth_challenges WHERE status = 'consumed'") == 1
    assert await scalar(e, "SELECT count(*) FROM owner_auth_contexts") == 2           # 이전(폐기) + 새 세션


async def test_parallel_wrong_codes_never_exceed_five_attempts(env):
    dbs, clock, transport = env
    async with new_client() as c:
        csrf = await boot(c)
        await post(c, "request-code", csrf)
        results = await asyncio.gather(*[post(c, "verify-code", csrf, {"code": "000000"}) for _ in range(12)])
        assert sorted(r.status_code for r in results) == [400] * 4 + [403] * 8
        assert await scalar(dbs.engines["src"], "SELECT attempts FROM owner_auth_challenges") == 5
        assert await scalar(dbs.engines["src"], "SELECT status FROM owner_auth_challenges") == "locked"
        r = await post(c, "verify-code", csrf, {"code": CODE})
        assert r.status_code == 403 and code_of(r) == "owner_attempts_exceeded"
        assert (await c.get(f"{BASE}/status")).json()["authenticated"] is False


async def test_parallel_correct_and_wrong_codes_still_single_winner(env):
    dbs, clock, transport = env
    async with new_client() as c:
        csrf = await boot(c)
        await post(c, "request-code", csrf)
        calls = [post(c, "verify-code", csrf, {"code": CODE if i % 3 == 0 else "111111"}) for i in range(9)]
        results = await asyncio.gather(*calls)
    assert sum(r.status_code == 200 for r in results) == 1
    assert await scalar(dbs.engines["src"], "SELECT count(*) FROM owner_auth_contexts WHERE authenticated_at IS NOT NULL AND revoked_at IS NULL") == 1


# ── 공유 quota ────────────────────────────────────────────────────────────────────────────────

async def test_parallel_first_requests_create_one_limit_row_and_count_every_request(env):
    dbs, clock, transport = env
    clients = [new_client() for _ in range(8)]
    try:
        results = await asyncio.gather(*[c.get(f"{BASE}/status") for c in clients])
    finally:
        for c in clients:
            await c.aclose()
    assert [r.status_code for r in results] == [200] * 8
    assert await scalar(dbs.engines["src"], "SELECT count(*) FROM owner_auth_limits WHERE key = 'auth_api'") == 1
    stamps = json.loads(await scalar(dbs.engines["src"], "SELECT stamps FROM owner_auth_limits WHERE key = 'auth_api'"))
    assert len(stamps) == 8                                                              # 동시 갱신이 하나도 유실되지 않았다


async def test_parallel_requests_from_many_browsers_are_bounded_by_owner_hourly_limit(env):
    """서로 다른 브라우저는 60초 전에도 별도 요청 가능하지만 소유자 시간 5회 상한은 동시 요청에서도 정확히 지켜진다."""
    dbs, clock, transport = env
    clients = [new_client() for _ in range(8)]
    try:
        csrfs = [await boot(c) for c in clients]
        results = await asyncio.gather(*[post(c, "request-code", s) for c, s in zip(clients, csrfs)])
    finally:
        for c in clients:
            await c.aclose()
    assert sorted(r.status_code for r in results) == [200] * 5 + [429] * 3
    assert len(transport.sent) == 5
    assert len(json.loads(await scalar(dbs.engines["src"], "SELECT stamps FROM owner_auth_limits WHERE key = 'send_owner'"))) == 5


async def test_parallel_resends_from_one_browser_send_exactly_one_mail(env):
    dbs, clock, transport = env
    async with new_client() as c:
        csrf = await boot(c)
        results = await asyncio.gather(*[post(c, "request-code", csrf) for _ in range(6)])
    assert sorted(r.status_code for r in results) == [200] + [429] * 5
    assert len(transport.sent) == 1
    assert len(json.loads(await scalar(dbs.engines["src"], "SELECT stamps FROM owner_auth_limits WHERE key = 'send_owner'"))) == 1


async def _wait_for_blocked_lock(engine, seconds=3.0) -> bool:
    sql = ("SELECT count(*) FROM pg_locks WHERE NOT granted "
           "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")
    deadline = asyncio.get_running_loop().time() + seconds
    while asyncio.get_running_loop().time() < deadline:
        if await scalar(engine, sql) > 0:
            return True
        await asyncio.sleep(0.02)
    return False


async def test_verify_and_logout_in_same_browser_have_one_lock_order_no_deadlock(env, monkeypatch):
    """verify 가 챌린지 행을 잡은 채 멈춘 순간 logout 이 들어오는 교차 상황(예전 잠금 순서면 PostgreSQL 교착 → 500)."""
    dbs, clock, transport = env
    e = dbs.engines["src"]
    async with new_client(False) as c:                          # 서버 예외를 500 응답으로 받아 상태코드로 단언한다
        csrf = await boot(c)
        assert (await post(c, "request-code", csrf)).status_code == 200
        real = svc._latest_challenge
        holding, proceed = asyncio.Event(), asyncio.Event()

        async def paused(db, ctx_id, *, lock=False):
            ch = await real(db, ctx_id, lock=lock)
            if lock:
                holding.set()
                await proceed.wait()
            return ch

        monkeypatch.setattr(svc, "_latest_challenge", paused)
        v = asyncio.create_task(post(c, "verify-code", csrf, {"code": CODE}))
        await asyncio.wait_for(holding.wait(), 5)
        lo = asyncio.create_task(post(c, "logout", csrf))
        await _wait_for_blocked_lock(e)                       # logout 이 어딘가에서 잠금을 기다리는 상태가 될 때까지(없으면 시간 초과 후 진행)
        proceed.set()
        rv, rl = await asyncio.wait_for(asyncio.gather(v, lo), 30)
    assert rl.status_code == 200 and rl.json()["authenticated"] is False, rl.text
    assert rv.status_code in (200, 400), (rv.status_code, rv.text[:200])            # 교착 500 이 아니라 각자 정상 응답
    consumed = await scalar(e, "SELECT count(*) FROM owner_auth_challenges WHERE status = 'consumed'")
    live = await scalar(e, "SELECT count(*) FROM owner_auth_contexts WHERE authenticated_at IS NOT NULL AND revoked_at IS NULL")
    assert consumed <= 1 and live == consumed                                       # 이중 소비/세션 중복 없음
    assert (rv.status_code == 200) == (consumed == 1)                               # 응답과 실제 상태가 일치
    assert await scalar(e, "SELECT count(*) FROM owner_auth_contexts WHERE revoked_at IS NOT NULL") >= 1


async def test_parallel_verify_and_logout_rounds_never_500_or_double_consume(env):
    dbs, clock, transport = env
    e = dbs.engines["src"]
    for i in range(6):
        clock.advance(61 * 12)                                                      # 합성 시계: 매 라운드 소유자 시간 한도 창을 비운다
        async with new_client(False) as c:
            csrf = await boot(c)
            assert (await post(c, "request-code", csrf)).status_code == 200, i
            calls = [post(c, "verify-code", csrf, {"code": CODE}), post(c, "logout", csrf), post(c, "verify-code", csrf, {"code": CODE})]
            if i % 2:
                calls.reverse()
            rs = await asyncio.wait_for(asyncio.gather(*calls), 30)
        assert all(r.status_code < 500 for r in rs), [(r.status_code, r.text[:80]) for r in rs]
        # 이번 라운드(합성 시계가 고정)에 소비된 번호 수 == 새로 발급된 인증 세션 수, 그리고 최대 1
        consumed = await scalar(e, "SELECT count(*) FROM owner_auth_challenges WHERE consumed_at = :t", t=clock.now)
        authed = await scalar(e, "SELECT count(*) FROM owner_auth_contexts WHERE authenticated_at = :t", t=clock.now)
        assert consumed <= 1 and consumed == authed, (i, consumed, authed, [(r.status_code, r.request.url.path) for r in rs])
        assert sum(r.status_code == 200 and r.request.url.path.endswith("verify-code") for r in rs) == consumed


async def test_hourly_quota_survives_new_browsers_and_connection_recreation(env):
    dbs, clock, transport = env
    async with new_client() as c:
        csrf = await boot(c)
        for _ in range(5):
            assert (await post(c, "request-code", csrf)).status_code == 200
            clock.advance(61)
        assert (await post(c, "request-code", csrf)).status_code == 429
    await recreate_engine(dbs)                                                           # 연결/풀 재생성(프로세스 재시작 상당)
    async with new_client() as fresh:
        r = await post(fresh, "request-code", await boot(fresh))
        assert r.status_code == 429 and code_of(r) == "owner_rate_limited" and r.headers["retry-after"] == str(3600 - 305)
        assert (await fresh.get(f"{BASE}/status")).json()["retry_after_seconds"] == 3600 - 305
        assert len(transport.sent) == 5
        clock.advance(3600 - 305)
        r = await post(fresh, "request-code", await boot(fresh))
        assert r.status_code == 200 and len(transport.sent) == 6


async def test_resend_wait_and_attempt_state_survive_connection_recreation(env):
    dbs, clock, transport = env
    async with new_client() as c:
        csrf = await boot(c)
        await post(c, "request-code", csrf)
        for _ in range(3):
            await post(c, "verify-code", csrf, {"code": "000000"})
        cookie = c.cookies.get(svc.COOKIE_NAME)
        await recreate_engine(dbs)
        clock.advance(20)
        r = await post(c, "request-code", csrf)
        assert r.status_code == 429 and r.headers["retry-after"] == "40"
        for _ in range(1):
            r = await post(c, "verify-code", csrf, {"code": "000000"})
            assert r.status_code == 400                                                   # 4번째 오입력 — 시도 횟수 보존
        r = await post(c, "verify-code", csrf, {"code": "000000"})
        assert r.status_code == 403 and code_of(r) == "owner_attempts_exceeded"
        assert cookie == c.cookies.get(svc.COOKIE_NAME)


async def test_auth_api_limit_is_shared_across_browsers_and_restart(env):
    dbs, clock, transport = env
    clients = [new_client() for _ in range(3)]
    try:
        for i in range(30):
            assert (await clients[i % 3].get(f"{BASE}/status")).status_code == 200
        await recreate_engine(dbs)
        r = await clients[0].get(f"{BASE}/status")
        assert r.status_code == 429 and code_of(r) == "owner_rate_limited" and r.headers["retry-after"] == "60"
        async with new_client() as brand_new:
            assert (await brand_new.get(f"{BASE}/status")).status_code == 429
        clock.advance(60)
        assert (await clients[1].get(f"{BASE}/status")).status_code == 200
    finally:
        for c in clients:
            await c.aclose()


# ── 발송 실패·예약 정리·미발송 거절 ───────────────────────────────────────────────────────────

async def test_send_failure_releases_reservation_and_unknown_keeps_it(env):
    dbs, clock, transport = env
    e = dbs.engines["src"]
    async with new_client() as c:
        csrf = await boot(c)
        transport.mode = "not_sent"
        r = await post(c, "request-code", csrf)
        assert r.status_code == 502 and code_of(r) == "owner_mail_unavailable" and SMTP_PASSWORD not in r.text and CODE not in r.text
        assert json.loads(await scalar(e, "SELECT stamps FROM owner_auth_limits WHERE key = 'send_owner'")) == []
        assert await scalar(e, "SELECT status FROM owner_auth_challenges ORDER BY id DESC LIMIT 1") == "failed"
        assert (await post(c, "verify-code", csrf, {"code": CODE})).status_code == 400   # 보내지 못한 번호는 확인 불가
        transport.mode = "unknown"
        r = await post(c, "request-code", csrf)
        assert r.status_code == 502 and r.headers["retry-after"] == "60"
        assert len(json.loads(await scalar(e, "SELECT stamps FROM owner_auth_limits WHERE key = 'send_owner'"))) == 1
        assert await scalar(e, "SELECT status FROM owner_auth_challenges ORDER BY id DESC LIMIT 1") == "unknown"
        transport.mode = "ok"
        assert (await post(c, "request-code", csrf)).status_code == 429 and transport.sent == []


async def test_pending_send_challenge_is_rejected_and_stale_one_is_cleaned(env):
    dbs, clock, transport = env
    e = dbs.engines["src"]
    async with new_client() as c, new_client() as other:
        csrf = await boot(c)
        await post(c, "request-code", csrf)
        async with e.begin() as conn:
            await conn.execute(sa.text("UPDATE owner_auth_challenges SET status = 'pending_send'"))
        r = await post(c, "verify-code", csrf, {"code": CODE})
        assert r.status_code == 400 and code_of(r) == "owner_code_invalid"
        # 다른 브라우저가 보내다 멈춘(오래된 pending_send) 챌린지는 이후 요청에서 '결과 불명'으로 정리된다
        clock.advance(200)
        csrf2 = await boot(other)
        assert (await post(other, "request-code", csrf2)).status_code == 200
        async with e.connect() as conn:
            statuses = dict((await conn.execute(sa.text("SELECT id, status FROM owner_auth_challenges ORDER BY id"))).all())
        assert statuses[1] == "unknown" and statuses[2] == "sent"


async def test_cancelled_request_during_send_is_recorded_unknown_and_keeps_quota(env):
    dbs, clock, transport = env
    entered, release = asyncio.Event(), asyncio.Event()

    class Blocking:
        async def send(self, message):
            entered.set()
            await release.wait()

    import app.services.mail_service as ms
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(ms, "get_transport", lambda: Blocking())
        async with new_client() as c:
            csrf = await boot(c)
            task = asyncio.create_task(post(c, "request-code", csrf))
            await asyncio.wait_for(entered.wait(), 5)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await asyncio.sleep(0.3)
    e = dbs.engines["src"]
    assert await scalar(e, "SELECT status FROM owner_auth_challenges") == "unknown"
    assert len(json.loads(await scalar(e, "SELECT stamps FROM owner_auth_limits WHERE key = 'send_owner'"))) == 1


async def test_expired_cleanup_keeps_live_session_and_counters(env):
    dbs, clock, transport = env
    e = dbs.engines["src"]
    async with new_client() as c:
        csrf = await boot(c)
        await post(c, "request-code", csrf)
        csrf = (await post(c, "verify-code", csrf, {"code": CODE})).json()["csrf_token"]
        old = clock.now - timedelta(days=3)
        async with e.begin() as conn:
            for i in range(5):
                await conn.execute(sa.text("INSERT INTO owner_auth_contexts (token_hash, created_at, expires_at) VALUES (:h, :n, :n)"), {"h": f"{i:064d}", "n": old})
        clock.advance(61)
        assert (await post(c, "request-code", csrf)).status_code == 200
        assert await scalar(e, "SELECT count(*) FROM owner_auth_contexts WHERE token_hash LIKE '0000%'") == 0
        assert (await c.get(f"{BASE}/status")).json()["authenticated"] is True
        assert await scalar(e, "SELECT count(*) FROM owner_auth_limits") == 2


# ── 세션 쿠키로 백업 경로(PostgreSQL) ─────────────────────────────────────────────────────────

async def test_session_cookie_can_download_and_preview_restore_without_touching_auth_state(env, monkeypatch):
    dbs, clock, transport = env
    await seed(dbs.engines["tgt"], seed_rows(bulk=3))
    monkeypatch.setattr(config_module.settings, "API_KEY", KEY)
    async with new_client() as c:
        # 유효 API 키 경로(서버 호출) — 기존 계약 그대로
        r = await c.get("/api/v1/backups/download", headers={"X-API-Key": KEY, "X-Test-Db": "tgt"})
        assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
        z = r.content
        # 브라우저 세션(빈 src 가 대상)
        csrf = await boot(c)
        await post(c, "request-code", csrf)
        csrf = (await post(c, "verify-code", csrf, {"code": CODE})).json()["csrf_token"]
        r = await c.get("/api/v1/backups/download")                                      # 세션만, 키 헤더 없음
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
        assert (await c.post("/api/v1/backups/preview", content=z, headers={"Origin": ORIGIN})).status_code == 403
        pv = await c.post("/api/v1/backups/preview", content=z, headers={"Origin": ORIGIN, "X-CSRF-Token": csrf})
        assert pv.status_code == 200, pv.text
        tok = pv.json()["confirm_token"]
        base = {"Origin": ORIGIN, "X-CSRF-Token": csrf}
        r = await c.post("/api/v1/backups/restore", content=z, headers=base)             # 인증 ≠ 복원 승인
        assert r.status_code == 400 and code_of(r) == "confirm_required"
        r = await c.post("/api/v1/backups/restore", content=z, headers={**base, "X-Backup-Confirm": "RESTORE", "X-Backup-Confirm-Token": tok})
        assert r.status_code == 200 and r.json()["status"] == "restored", r.text
        assert await raw_tables(dbs.engines["src"]) == await raw_tables(dbs.engines["tgt"])
        assert (await c.get(f"{BASE}/status")).json()["authenticated"] is True          # 복원이 세션을 지우지 않았다
        rows_after = await auth_rows(dbs.engines["src"])
        assert all(rows_after[t] for t in AUTH_TABLES)                                    # 인증 행이 그대로 남아 있다
        # 복원은 한 번만 — 같은 토큰 재시도는 not_empty
        r = await c.post("/api/v1/backups/restore", content=z, headers={**base, "X-Backup-Confirm": "RESTORE", "X-Backup-Confirm-Token": tok})
        assert r.status_code == 409 and code_of(r) == "not_empty"
        # 로그아웃 후에는 다운로드 불가
        await post(c, "logout", csrf)
        assert (await c.get("/api/v1/backups/download")).status_code == 401


# ── 실제 migration 0001 → 0013 → 0014 ────────────────────────────────────────────────────────

def _alembic_downgrade(sync_conn, target):
    from alembic.config import Config
    from alembic.runtime.environment import EnvironmentContext
    from alembic.script import ScriptDirectory
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS))
    script = ScriptDirectory.from_config(cfg)
    with EnvironmentContext(cfg, script, fn=lambda rev, ctx: script._downgrade_revs(target, rev), as_sql=False, destination_rev=target) as env_ctx:
        env_ctx.configure(connection=sync_conn, target_metadata=None)
        with env_ctx.begin_transaction():
            env_ctx.run_migrations()


async def tables_of(engine) -> set:
    async with engine.connect() as c:
        return set((await c.execute(sa.text(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()"))).scalars())


async def test_real_upgrade_0013_to_0014_preserves_ledger_and_downgrade_is_guarded():
    old_tables = set(bf.TABLE_ORDER) - {"account_reconciliations"}
    assert len(old_tables) == 20
    async with _open_dbs("0013", "0013") as d:
        e = d.engines["src"]
        assert await tables_of(e) == old_tables | {"alembic_version"}           # 0013 에는 인증 테이블이 없다
        await seed(e, seed_rows(bulk=50), legacy_statements=True)   # 0013 DB 에는 명세서 기준 열이 없다
        before = await legacy_tables(e)
        before_counts = {t: len(v) for t, v in before.items()}
        assert sum(before_counts.values()) > 100
        async with e.begin() as c:
            await c.run_sync(lambda sc: _alembic_upgrade(sc, "0014"))                    # 실제 0013 → 0014
        async with e.connect() as c:
            assert (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all() == ["0014"]
        assert await tables_of(e) == old_tables | AUTH_TABLES | {"alembic_version"}
        assert await legacy_tables(e) == before                                             # 장부 자료 열·행·ID 그대로
        for t in AUTH_TABLES:
            assert await scalar(e, f'SELECT count(*) FROM "{t}"') == 0
        # 제약: 중복 token_hash / key 거절, 챌린지 FK
        async with e.begin() as c:
            await c.execute(sa.text("INSERT INTO owner_auth_contexts (token_hash, created_at, expires_at) VALUES ('x', now(), now())"))
        with pytest.raises(IntegrityError):
            async with e.begin() as c:
                await c.execute(sa.text("INSERT INTO owner_auth_contexts (token_hash, created_at, expires_at) VALUES ('x', now(), now())"))
        with pytest.raises(IntegrityError):
            async with e.begin() as c:
                await c.execute(sa.text("INSERT INTO owner_auth_challenges (context_id, code_salt, code_hash, status, created_at, expires_at) "
                                        "VALUES (999999, 's', 'h', 'sent', now(), now())"))
        with pytest.raises(IntegrityError):
            async with e.begin() as c:
                await c.execute(sa.text("INSERT INTO owner_auth_challenges (context_id, code_salt, code_hash, status, created_at, expires_at) "
                                        "SELECT id, 's', 'h', 'bogus', now(), now() FROM owner_auth_contexts"))
        # 인증 상태가 남아 있으면 downgrade 거부(롤백되어 그대로)
        with pytest.raises(RuntimeError):
            async with e.begin() as c:
                await c.run_sync(lambda sc: _alembic_downgrade(sc, "0013"))
        assert await tables_of(e) >= AUTH_TABLES and await scalar(e, "SELECT count(*) FROM owner_auth_contexts") == 1
        async with e.connect() as c:
            assert (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all() == ["0014"]
        # 인증 상태가 비면 downgrade → 재 upgrade 가능, 장부는 그대로
        async with e.begin() as c:
            await c.execute(sa.text("DELETE FROM owner_auth_contexts"))
        async with e.begin() as c:
            await c.run_sync(lambda sc: _alembic_downgrade(sc, "0013"))
        assert await tables_of(e) == old_tables | {"alembic_version"} and await legacy_tables(e) == before
        async with e.begin() as c:
            await c.run_sync(lambda sc: _alembic_upgrade(sc, "head"))
        assert await tables_of(e) >= AUTH_TABLES and await legacy_tables(e) == before


async def test_head_is_0016_with_single_head_and_chain_0013_0014_0015_0016():
    from alembic.config import Config
    from alembic.script import ScriptDirectory
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS))
    script = ScriptDirectory.from_config(cfg)
    assert script.get_heads() == ["0016"]
    assert script.get_revision("0016").down_revision == "0015"
    assert script.get_revision("0015").down_revision == "0014"
    assert script.get_revision("0014").down_revision == "0013"
