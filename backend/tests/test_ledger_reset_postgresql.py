"""앱 안 '전체 장부 삭제'(POST /backups/reset-preview, /backups/reset)의 PostgreSQL 합격 시험.
격리 로컬 PG(소켓 55439, finance_backup_test) 안에서 시험마다 전용 bkt_* 스키마와 실제 alembic 체인으로 합성 자료만 쓴다.
BACKUP_TEST_DATABASE_URL 이 없으면 건너뛰며 SQLite 로 대체하지 않는다. 기존 test_backup_postgresql 도우미는 import 로만 재사용한다."""
import asyncio
import importlib
import time
import uuid

import pytest
import pytest_asyncio
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import config as config_module
from app.services import backup_format as bf
from app.services import backup_service as bs_service
from tests.test_backup_postgresql import (  # noqa: F401  (dbs 는 pytest fixture 로 재사용)
    H, KEY, PG_URL, StatementLog, _open_dbs, _require_isolated_url, _with_client, auth_rows, counts, dbs, download, legacy_tables,
    preview, raw_tables, restore, seed, seed_auth, seed_rows, seq_state,
)
from tests.test_owner_auth import CODE, ORIGIN
from tests.test_owner_auth_postgresql import boot, code_of, env, new_client, post  # noqa: F401

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(not PG_URL, reason="BACKUP_TEST_DATABASE_URL 미설정: 격리 PostgreSQL 시험은 건너뜀"),
]

BASE = "/api/v1/backups"
PHRASE = "전체 장부 삭제"
CONFIRM = {"X-Ledger-Reset-Confirm": "DELETE-LEDGER"}


def rs():
    """시험 대상 서비스 모듈(시험 안에서 불러 import 실패가 수집 오류로 번지지 않게 한다)."""
    return importlib.import_module("app.services.ledger_reset_service")


@pytest_asyncio.fixture(autouse=True)
async def _guard_isolated_pg():
    """어떤 fixture 쓰기보다 먼저: 지정한 소켓·포트·DB·PG16/17 인지 정확히 확인한다(inet_server_addr 은 NULL)."""
    _require_isolated_url()
    from sqlalchemy.ext.asyncio import create_async_engine
    eng = create_async_engine(PG_URL)
    try:
        async with eng.connect() as c:
            r = (await c.execute(sa.text(
                "SELECT current_database(), inet_server_addr() IS NULL, current_setting('port'), "
                "current_setting('server_version_num')::int, current_setting('unix_socket_directories')"))).one()
    finally:
        await eng.dispose()
    assert r[0] == "finance_backup_test" and r[1] is True and r[2] == "55439" and r[3] // 10000 in (16, 17), tuple(r)
    assert "/var/lib/pgsql/hermes-finance-test/socket" in r[4]


# ── 도우미 ────────────────────────────────────────────────────────────────────────────────────

def key_headers(which: str = "src", **extra) -> dict:
    return H(which, **extra)


async def key_preview(client, which="src"):
    return await client.post(f"{BASE}/reset-preview", headers=key_headers(which))


async def key_reset(client, token: str, which="src", *, headers=None, body=None):
    hdr = {**CONFIRM, "X-Ledger-Reset-Token": token} if headers is None else headers
    payload = {"confirm_phrase": PHRASE, "acknowledged": True} if body is None else body
    return await client.post(f"{BASE}/reset", headers=key_headers(which, **hdr), json=payload)


async def login(c) -> str:
    csrf = await boot(c)
    await post(c, "request-code", csrf)
    return (await post(c, "verify-code", csrf, {"code": CODE})).json()["csrf_token"]


def session_headers(csrf: str, **extra) -> dict:
    return {"Origin": ORIGIN, "X-CSRF-Token": csrf, **extra}


async def seq_values(engine, source_revision="0016") -> dict:
    """테이블별 (시퀀스 last_value, is_called, 시퀀스 relfilenode). 테이블 relfilenode 는 TRUNCATE 가 바꾸므로 제외."""
    st = await seq_state(engine, source_revision=source_revision)
    return {t: (v[0], v[1], v[3]) for t, v in st.items()}


async def revisions(engine) -> list:
    async with engine.connect() as c:
        return (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all()


async def world(engine, *, limits: bool = True) -> dict:
    """삭제 시험의 '변경 없음' 비교용 전체 상태: 21표 전체 열, 시퀀스, 인증 3표, 리비전.
    limits=False 는 소유자 세션 시험용: 인증 API 호출 자체가 owner_auth_limits(요청 한도 카운터)를 갱신하므로 그 표만 뺀다."""
    auth = await auth_rows(engine)
    if not limits:
        auth.pop("owner_auth_limits")
    return {"rows": await raw_tables(engine), "seq": await seq_values(engine), "auth": auth, "rev": await revisions(engine)}


async def seeded(dbs_):
    await seed(dbs_.engines["src"], seed_rows(bulk=3))
    await seed_auth(dbs_.engines["src"])


@pytest_asyncio.fixture
async def client(dbs, monkeypatch):
    """API 키 경로(서버 호출 관례). 소유자 인증은 꺼 둔다."""
    from fastapi import Request
    from httpx import ASGITransport, AsyncClient
    from app.core.database import get_db
    from app.main import app
    monkeypatch.setattr(config_module.settings, "API_KEY", KEY)
    monkeypatch.setattr(config_module.settings, "OWNER_AUTH_ENABLED", False)

    async def override(request: Request):
        async with dbs.session(request.headers.get("X-Test-Db", "src")) as s:
            yield s

    app.dependency_overrides[get_db] = override
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", timeout=60) as ac:
        yield ac
    app.dependency_overrides.clear()


# ── 슬라이스 A: 접근 제어 ─────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("path", ["reset-preview", "reset"])
async def test_no_credentials_or_wrong_key_reject_without_changes(dbs, client, path):
    await seeded(dbs)
    before = await world(dbs.engines["src"])
    r = await client.post(f"{BASE}/{path}", headers={"X-Test-Db": "src", **CONFIRM, "X-Ledger-Reset-Token": "x"}, json={})
    assert r.status_code == 401 and code_of(r) in ("owner_auth_required",), r.text
    r = await client.post(f"{BASE}/{path}", headers={"X-API-Key": "wrong", "X-Test-Db": "src", **CONFIRM, "X-Ledger-Reset-Token": "x"}, json={})
    assert r.status_code == 401 and code_of(r) == "invalid_api_key", r.text
    assert await world(dbs.engines["src"]) == before


@pytest.mark.parametrize("path", ["reset-preview", "reset"])
async def test_unconfigured_dev_mode_is_fail_closed(dbs, client, monkeypatch, path):
    await seeded(dbs)
    before = await world(dbs.engines["src"])
    monkeypatch.setattr(config_module.settings, "API_KEY", "")
    r = await client.post(f"{BASE}/{path}", headers={"X-Test-Db": "src", **CONFIRM, "X-Ledger-Reset-Token": "x"}, json={})
    assert r.status_code == 403 and code_of(r) == "backup_disabled", r.text
    assert await world(dbs.engines["src"]) == before


async def test_reset_routes_are_exact_middleware_pairs_and_other_paths_stay_protected(client):
    from app.core import auth as auth_module
    pairs = {("POST", "/api/v1/backups/reset-preview"), ("POST", "/api/v1/backups/reset")}
    assert pairs <= set(auth_module.RESET_ROUTES) and len(auth_module.RESET_ROUTES) == 2
    for m, p in [("GET", "/api/v1/backups/reset"), ("PUT", "/api/v1/backups/reset"), ("POST", "/api/v1/backups/reset/"),
                 ("POST", "/api/v1/backups/reset-preview/x"), ("GET", "/api/v1/backups/reset-preview"), ("DELETE", "/api/v1/backups/reset")]:
        r = await client.request(m, p, content=b"x")
        assert r.status_code == 401 and r.json()["detail"] == "Invalid or missing API key", (m, p, r.status_code)


async def test_owner_session_cookie_requires_origin_csrf_and_live_session(env):
    dbs_, clock, _ = env
    await seeded(dbs_)
    async with new_client() as c:
        csrf = await login(c)
        before = await world(dbs_.engines["src"], limits=False)                                                  # 로그인(세션 생성) 이후 기준
        ok = await c.post(f"{BASE}/reset-preview", headers=session_headers(csrf))
        assert ok.status_code == 200, ok.text
        tok = ok.json()["confirm_token"]
        body = {"confirm_phrase": PHRASE, "acknowledged": True}
        rh = {**CONFIRM, "X-Ledger-Reset-Token": tok}
        r = await c.post(f"{BASE}/reset", headers={"X-CSRF-Token": csrf, **rh}, json=body)                       # Origin 없음
        assert r.status_code == 403 and code_of(r) == "owner_origin_forbidden"
        r = await c.post(f"{BASE}/reset", headers={"Origin": ORIGIN, **rh}, json=body)                           # CSRF 없음
        assert r.status_code == 403 and code_of(r) == "owner_csrf_failed"
        r = await c.post(f"{BASE}/reset", headers={"Origin": "https://evil.example.test", "X-CSRF-Token": csrf, **rh}, json=body)
        assert r.status_code == 403 and code_of(r) == "owner_origin_forbidden"
        r = await c.post(f"{BASE}/reset-preview", headers={"X-CSRF-Token": csrf})
        assert r.status_code == 403 and code_of(r) == "owner_origin_forbidden"
        assert await world(dbs_.engines["src"], limits=False) == before
        clock.advance(601)                                                                                       # 소유자 세션 10분 만료
        r = await c.post(f"{BASE}/reset", headers=session_headers(csrf, **rh), json=body)
        assert r.status_code == 401 and code_of(r) == "owner_auth_expired"
        r = await c.post(f"{BASE}/reset-preview", headers=session_headers(csrf))
        assert r.status_code == 401 and code_of(r) == "owner_auth_expired"
    assert await world(dbs_.engines["src"], limits=False) == before


async def test_owner_session_full_reset_through_http_keeps_session_and_auth_rows(env):
    dbs_, clock, _ = env
    await seeded(dbs_)
    e = dbs_.engines["src"]
    async with new_client() as c:
        csrf = await login(c)
        auth_before, rev_before, seq_before = await auth_rows(e), await revisions(e), await seq_values(e)     # 로그인 이후 기준
        pv = await c.post(f"{BASE}/reset-preview", headers=session_headers(csrf))
        assert pv.status_code == 200, pv.text
        tok = pv.json()["confirm_token"]
        r = await c.post(f"{BASE}/reset", headers=session_headers(csrf, **CONFIRM, **{"X-Ledger-Reset-Token": tok}),
                         json={"confirm_phrase": PHRASE, "acknowledged": True})
        assert r.status_code == 200 and r.json()["status"] == "cleared", r.text
        assert (await c.get("/api/v1/owner-auth/status")).json()["authenticated"] is True      # 세션은 그대로
    assert sum((await counts(e)).values()) == 0
    assert await revisions(e) == rev_before and await seq_values(e) == seq_before
    after = await auth_rows(e)
    # 인증 상태 조회가 한도 행의 시각을 갱신할 수 있으므로 컨텍스트·챌린지 행은 그대로, 한도 행은 존재만 확인한다.
    assert after["owner_auth_contexts"] == auth_before["owner_auth_contexts"] and after["owner_auth_challenges"] == auth_before["owner_auth_challenges"]
    assert after["owner_auth_limits"]


# ── 슬라이스 A: 미리보기·삭제 본동작 ──────────────────────────────────────────────────────────

async def test_preview_is_read_only_and_reports_all_twenty_counts(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    before = await world(e)
    log = StatementLog(e)
    r = await key_preview(client)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store", r.text
    j = r.json()
    assert j["status"] == "ok" and set(j["tables"]) == set(bf.TABLE_ORDER) and len(j["tables"]) == 21
    assert j["tables"]["account_reconciliations"] == 4
    assert j["tables"] == await counts(e) and j["total_rows"] == sum(j["tables"].values()) > 20
    assert j["no_change"] is False and j["expires_in_seconds"] > 0 and j["confirm_token"]
    assert log.writes() == [] and await world(e) == before


async def test_normal_reset_empties_all_twenty_and_preserves_auth_revision_and_sequences(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    before = await world(e)
    n = await counts(e)
    tok = (await key_preview(client)).json()["confirm_token"]
    r = await key_reset(client, tok)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store", r.text
    j = r.json()
    assert j["status"] == "cleared" and j["tables"] == n and j["total_rows"] == sum(n.values())
    assert all(v == 0 for v in (await counts(e)).values()) and len(await counts(e)) == 21
    after = await world(e)
    assert after["auth"] == before["auth"] and after["rev"] == before["rev"] == ["0016"] and after["seq"] == before["seq"]
    # 삭제 뒤 새 행은 이어진 번호를 받는다(번호 재사용 없음).
    async with e.connect() as c:
        nxt = (await c.execute(sa.text("SELECT nextval(pg_get_serial_sequence('\"categories\"', 'id'))"))).scalar_one()
    assert nxt == before["seq"]["categories"][0] + 1


@pytest.mark.parametrize("headers,body,code", [
    ({}, {"confirm_phrase": PHRASE, "acknowledged": True}, "confirm_required"),                                  # 명시 헤더 없음
    ({"X-Ledger-Reset-Confirm": "RESTORE"}, {"confirm_phrase": PHRASE, "acknowledged": True}, "confirm_required"),
    (CONFIRM, {"confirm_phrase": PHRASE, "acknowledged": True}, "bad_token"),                                    # 토큰 없음(아래에서 채움)
    (CONFIRM, {"confirm_phrase": "전체 장부 삭제 ", "acknowledged": True}, "phrase_required"),                    # 문구 불일치
    (CONFIRM, {"confirm_phrase": "", "acknowledged": True}, "phrase_required"),
    (CONFIRM, {"acknowledged": True}, "phrase_required"),
    (CONFIRM, {"confirm_phrase": PHRASE}, "phrase_required"),                                                    # 확인 체크 없음
    (CONFIRM, {"confirm_phrase": PHRASE, "acknowledged": "true"}, "phrase_required"),
    (CONFIRM, None, "phrase_required"),
])
async def test_missing_confirmation_phrase_or_ack_clears_nothing(dbs, client, headers, body, code):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    before = await world(e)
    hdr = dict(headers)
    if "X-Ledger-Reset-Confirm" in hdr and code != "bad_token":
        hdr["X-Ledger-Reset-Token"] = tok
    r = await client.post(f"{BASE}/reset", headers=key_headers("src", **hdr), content=b"" if body is None else None, json=body)
    assert r.status_code == 400 and code_of(r) == code, r.text
    assert await world(e) == before


async def test_invalid_garbage_and_oversized_body_clear_nothing(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    before = await world(e)
    for raw in (b"not json", b"[1]", b'{"confirm_phrase": 1}', b"x" * 5000):
        r = await client.post(f"{BASE}/reset", headers=key_headers("src", **CONFIRM, **{"X-Ledger-Reset-Token": tok}), content=raw)
        assert r.status_code == 400 and code_of(r) == "phrase_required", r.text
    for bad in ("", "abc", "a.b", tok[:-3] + "AAA", tok + "x"):
        r = await key_reset(client, bad)
        assert r.status_code == 400 and code_of(r) == "bad_token", r.text
    assert await world(e) == before


async def test_restore_and_reset_tokens_cannot_authorize_each_other(dbs, client):
    await seeded(dbs)
    z = await download(client)
    reset_tok = (await key_preview(client)).json()["confirm_token"]
    restore_tok = (await preview(client, z)).json()["confirm_token"]                  # 빈 tgt 에 대한 복원 미리보기
    before_src, before_tgt = await world(dbs.engines["src"]), await world(dbs.engines["tgt"])
    r = await restore(client, z, reset_tok)                                           # 삭제 토큰으로 복원 시도
    assert r.status_code == 400 and code_of(r) in ("bad_token", "token_file_mismatch"), r.text
    r = await key_reset(client, restore_tok)                                          # 복원 토큰으로 삭제 시도
    assert r.status_code == 400 and code_of(r) == "bad_token", r.text
    assert await world(dbs.engines["src"]) == before_src and await world(dbs.engines["tgt"]) == before_tgt


async def test_expired_token_clears_nothing(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    j = (await key_preview(client)).json()
    before = await world(e)
    real = time.time
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(time, "time", lambda: real() + j["expires_in_seconds"] + 5)
        r = await key_reset(client, j["confirm_token"])
    assert r.status_code == 409 and code_of(r) == "token_expired", r.text
    assert await world(e) == before


async def test_same_count_in_place_edit_or_insert_delete_invalidates_preview(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    async with e.begin() as c:                                                        # 건수는 같고 값만 바뀐 편집
        await c.execute(sa.text("UPDATE transactions SET amount = amount + 1 WHERE id = (SELECT MIN(id) FROM transactions)"))
    before = await world(e)
    r = await key_reset(client, tok)
    assert r.status_code == 409 and code_of(r) == "state_changed", r.text
    assert await world(e) == before
    tok2 = (await key_preview(client)).json()["confirm_token"]
    async with e.begin() as c:                                                        # 넣었다 지우기: 건수 같고 시퀀스만 전진
        await c.execute(sa.text("INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('임시','expense',true,false,0)"))
        await c.execute(sa.text("DELETE FROM categories WHERE name = '임시'"))
    before = await world(e)
    r = await key_reset(client, tok2)
    assert r.status_code == 409 and code_of(r) == "state_changed", r.text
    assert await world(e) == before
    tok3 = (await key_preview(client)).json()["confirm_token"]                        # 새 미리보기는 통과
    assert (await key_reset(client, tok3)).status_code == 200


async def test_duplicate_and_parallel_requests_clear_once(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    results = await asyncio.gather(*[key_reset(client, tok) for _ in range(4)])
    codes = sorted(r.status_code for r in results)
    assert codes.count(200) == 1 and all(c == 409 for c in codes if c != 200), [(r.status_code, r.text[:80]) for r in results]
    assert sum((await counts(e)).values()) == 0
    r = await key_reset(client, tok)                                                  # 순차 재전송도 다시 지우지 않는다
    assert r.status_code == 409 and code_of(r) in ("state_changed", "already_empty")


async def test_empty_ledger_has_nothing_to_delete(dbs, client):
    e = dbs.engines["src"]
    before = await world(e)
    pv = await key_preview(client)
    assert pv.status_code == 200 and pv.json()["total_rows"] == 0 and pv.json()["no_change"] is True
    r = await key_reset(client, pv.json()["confirm_token"])
    assert r.status_code == 409 and code_of(r) == "already_empty", r.text
    assert await world(e) == before


# ── 슬라이스 B: 잠금·롤백·결과 분류·구조 거절 ────────────────────────────────────────────────

async def test_truncate_statement_is_fixed_schema_qualified_only_list_without_cascade(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    log = StatementLog(e)
    tok = (await key_preview(client)).json()["confirm_token"]
    assert (await key_reset(client, tok)).status_code == 200
    stmts = [s for s in log.sql if s.startswith("TRUNCATE")]
    assert len(stmts) == 1, stmts
    s = stmts[0]
    assert s.endswith("CONTINUE IDENTITY RESTRICT") and "CASCADE" not in s and "RESTART" not in s
    async with e.connect() as c:
        schema = (await c.execute(sa.text("SELECT current_schema()"))).scalar_one()
    expected = ", ".join(f'ONLY "{schema}"."{t}"'.upper() for t in bf.TABLE_ORDER)
    assert s == f"TRUNCATE TABLE {expected} CONTINUE IDENTITY RESTRICT"
    assert not any(x.startswith(("DELETE", "DROP", "ALTER")) for x in log.sql)


async def test_failure_after_actual_truncate_rolls_back_exactly(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    before = await world(e)
    seen: list = []

    async def boom(name, conn=None):
        seen.append(name)
        if name == "reset_truncated":
            # 같은 트랜잭션 안에서 실제로 비워졌음을 확인한 뒤 실패를 주입한다(검사 지점에 도달했다는 증거).
            n = (await conn.execute(sa.text("SELECT (SELECT count(*) FROM categories) + (SELECT count(*) FROM transactions)"))).scalar_one()
            seen.append(("in_txn_count", n))
            raise RuntimeError("SECRET-ROW-VALUE injected")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rs(), "_checkpoint", boom)
        r = await key_reset(client, tok)
    assert "reset_truncated" in seen and ("in_txn_count", 0) in seen, seen
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "reset_failed" and "SECRET" not in r.text and "변경된 내용은 없습니다" in d["message"], r.text
    assert await world(e) == before                                                  # 21표 전체 열·시퀀스·인증·리비전 모두 그대로
    tok2 = (await key_preview(client)).json()["confirm_token"]                       # 같은 상태에서 새 미리보기로 정상 삭제 가능
    assert (await key_reset(client, tok2)).status_code == 200


async def test_locks_and_timeouts_are_taken_before_recheck(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    seen: dict = {}

    async def hook(name, conn=None):
        if name != "reset_locked":
            return
        seen["lock_timeout"] = (await conn.execute(sa.text("SHOW lock_timeout"))).scalar_one()
        seen["statement_timeout"] = (await conn.execute(sa.text("SHOW statement_timeout"))).scalar_one()
        async with e.connect() as other:
            for sql in ("INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('x','expense',true,false,0)",
                        "UPDATE accounts SET name = name",
                        "UPDATE owner_auth_limits SET key = key",                  # 보존 표도 커밋 전까지 못 바꾼다
                        "INSERT INTO owner_auth_contexts (token_hash, created_at, expires_at) VALUES ('z', now(), now())",
                        "SELECT count(*) FROM transactions"):
                try:
                    await other.execute(sa.text("SET LOCAL lock_timeout = '300ms'"))      # 롤백하면 되돌려지므로 문장마다 건다
                    await other.execute(sa.text(sql))
                    seen.setdefault("ran", []).append(sql)
                except Exception as ex:
                    seen.setdefault("blocked", []).append(bs_service._sqlstate(ex))
                await other.rollback()
    monkeypatch.setattr(rs(), "_checkpoint", hook)
    r = await key_reset(client, tok)
    assert r.status_code == 200, r.text
    assert seen["lock_timeout"] != "0" and seen["statement_timeout"] != "0", seen
    assert seen.get("ran", []) == [] and seen["blocked"] == ["55P03"] * 5, seen


async def test_state_change_between_preview_and_lock_is_rechecked_under_lock(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]

    async def edit_before_lock(name, conn=None):
        if name == "reset_before_lock":
            async with e.begin() as c:
                await c.execute(sa.text("UPDATE accounts SET name = name || '!' WHERE id = (SELECT MIN(id) FROM accounts)"))
    monkeypatch.setattr(rs(), "_checkpoint", edit_before_lock)
    r = await key_reset(client, tok)
    assert r.status_code == 409 and code_of(r) == "state_changed", r.text
    assert sum((await counts(e)).values()) > 20


async def test_busy_lock_is_reported_and_writes_nothing(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    async with dbs.session("src") as s:                                              # 아직 커밋하지 않은 일반 쓰기
        await s.execute(sa.text("INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('진행중','expense',true,false,0)"))
        before = await world(e)
        t0 = time.monotonic()
        r = await key_reset(client, tok)
        assert time.monotonic() - t0 < 10
        assert r.status_code == 409 and code_of(r) == "busy" and "변경된 내용은 없습니다" in r.json()["detail"]["message"], r.text
        assert await world(e) == before
        await s.rollback()


async def test_commit_succeeded_but_response_lost_is_unknown_and_never_retried(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    before = await world(e)
    orig = AsyncSession.commit

    async def commit_then_lose(self):
        await orig(self)                                                             # DB 에는 실제로 커밋됨
        raise ConnectionError("SECRET-RESPONSE-LOST")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(AsyncSession, "commit", commit_then_lose)
        r = await key_reset(client, tok)
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "reset_outcome_unknown" and "SECRET" not in r.text, r.text
    assert "변경된 내용은 없습니다" not in d["message"] and "모두 취소" not in d["message"] and "확인" in d["message"]   # 단정하지 않는다
    assert sum((await counts(e)).values()) == 0
    after = await world(e)
    assert after["auth"] == before["auth"] and after["seq"] == before["seq"] and after["rev"] == before["rev"]
    for _ in range(2):                                                               # 안내를 못 보고 재시도해도 다시 지우지 않는다
        r2 = await key_reset(client, tok)
        assert r2.status_code == 409 and code_of(r2) in ("state_changed", "already_empty")
    assert await world(e) == after


async def test_commit_failure_before_storage_is_also_reported_unknown_not_cancelled(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    before = await world(e)

    async def commit_fails(self):
        raise ConnectionError("SECRET-COMMIT")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(AsyncSession, "commit", commit_fails)
        r = await key_reset(client, tok)
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "reset_outcome_unknown" and "SECRET" not in r.text
    assert "변경된 내용은 없습니다" not in d["message"]                                 # 앱은 커밋 성패를 알 수 없으므로 '무변경'을 단정하지 않는다
    assert await world(e) == before                                                  # (이 모의에서는 실제로 저장되지 않았다)


async def test_confirmed_commit_then_cleanup_loss_still_reports_cleared(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]

    async def lose_after_commit(name, conn=None):
        if name == "reset_committed":
            raise RuntimeError("SECRET-CLEANUP")
    monkeypatch.setattr(rs(), "_checkpoint", lose_after_commit)
    r = await key_reset(client, tok)
    j = r.json()
    assert r.status_code == 200 and j["status"] == "cleared" and j["cleanup_error"] is True and j["post_commit_verified"] is False, r.text
    assert "SECRET" not in r.text and sum((await counts(e)).values()) == 0


async def test_normal_reset_verifies_from_a_separate_connection_after_commit(dbs, client):
    await seeded(dbs)
    tok = (await key_preview(client)).json()["confirm_token"]
    j = (await key_reset(client, tok)).json()
    assert j["status"] == "cleared" and j["post_commit_verified"] is True and j["cleanup_error"] is False


async def test_rollback_cleanup_failure_keeps_original_error_and_does_not_claim_no_change(dbs, client, monkeypatch):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]
    before = await world(e)

    async def boom(name, conn=None):
        if name == "reset_truncated":
            raise RuntimeError("SECRET-ROW-VALUE")

    async def broken(self):
        raise ConnectionError("SECRET-ROLLBACK-DETAIL")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rs(), "_checkpoint", boom)
        mp.setattr(AsyncSession, "rollback", broken)
        r = await key_reset(client, tok)
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "reset_failed" and "SECRET" not in r.text
    assert "변경된 내용은 없습니다" not in d["message"] and "확인" in d["message"]
    assert await world(e) == before                                                  # 연결 종료로 서버가 되돌렸다


async def test_logs_and_responses_carry_counts_only(dbs, client, caplog):
    await seeded(dbs)
    tok = (await key_preview(client)).json()["confirm_token"]
    with caplog.at_level("DEBUG", logger="app.ledger_reset"):
        r = await key_reset(client, tok)
    assert r.status_code == 200
    blob = " ".join(rec.getMessage() for rec in caplog.records if rec.name == "app.ledger_reset") + r.text
    assert "total_rows=" in blob
    for secret in ("token_hash", "code_hash", KEY, tok, "가맹점"):
        assert secret not in blob


async def _ext_schema_fk(engine, schema_name):
    async with engine.begin() as c:
        cur = (await c.execute(sa.text("SELECT current_schema()"))).scalar_one()
        await c.execute(sa.text(f'CREATE SCHEMA "{schema_name}"'))
        await c.execute(sa.text(f'CREATE TABLE "{schema_name}".zz_ref (a int REFERENCES "{cur}".accounts(id))'))


STRUCTURE_CASES = {
    "indexed_partition": ["CREATE TABLE zz_part (id int, d date) PARTITION BY RANGE (d)",
                          "CREATE TABLE zz_part_1 PARTITION OF zz_part FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
                          "CREATE INDEX zz_part_i ON zz_part (d)"],
    "materialized_view": ["CREATE MATERIALIZED VIEW zz_mv AS SELECT id FROM accounts"],
    "plain_view": ["CREATE VIEW zz_v AS SELECT id FROM accounts"],
    "extra_table_fk": ["CREATE TABLE zz_child (a int REFERENCES accounts(id))"],
    "inheritance": ["CREATE TABLE zz_inh () INHERITS (categories)"],
    "user_trigger": ["CREATE FUNCTION zz_f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
                     "CREATE TRIGGER zz_t BEFORE INSERT ON categories FOR EACH ROW EXECUTE FUNCTION zz_f()"],
    "row_security": ["ALTER TABLE categories ENABLE ROW LEVEL SECURITY"],
    "rule": ["CREATE RULE zz_r AS ON INSERT TO categories DO ALSO NOTHING"],
    "extra_column": ["ALTER TABLE accounts ADD COLUMN zz_extra integer"],
    "unsupported_revision": ["UPDATE alembic_version SET version_num = '0013'"],
}


@pytest.mark.parametrize("case", sorted(STRUCTURE_CASES))
async def test_unsupported_structure_is_rejected_instead_of_cascading(dbs, client, case):
    await seeded(dbs)
    e = dbs.engines["src"]
    tok = (await key_preview(client)).json()["confirm_token"]                        # 구조가 정상일 때 받은 토큰
    async with e.begin() as c:
        for sql in STRUCTURE_CASES[case]:
            await c.execute(sa.text(sql))
    before = await world(e)
    log = StatementLog(e)
    r = await key_preview(client)
    assert r.status_code == 409 and code_of(r) in ("unsupported_structure", "schema_mismatch"), r.text
    r = await key_reset(client, tok)
    assert r.status_code == 409 and code_of(r) in ("unsupported_structure", "schema_mismatch"), r.text
    assert not any(s.startswith("TRUNCATE") for s in log.sql) and "CASCADE" not in " ".join(log.sql)
    assert await world(e) == before and sum((await counts(e)).values()) > 20


async def test_external_schema_foreign_key_is_rejected(dbs, client):
    await seeded(dbs)
    e = dbs.engines["src"]
    ext = "bkt_ext_" + uuid.uuid4().hex[:10]
    tok = (await key_preview(client)).json()["confirm_token"]
    await _ext_schema_fk(e, ext)
    try:
        before = await world(e)
        r = await key_preview(client)
        assert r.status_code == 409 and code_of(r) == "unsupported_structure", r.text
        r = await key_reset(client, tok)
        assert r.status_code == 409 and code_of(r) == "unsupported_structure", r.text
        assert await world(e) == before
    finally:
        async with e.begin() as c:
            await c.execute(sa.text(f'DROP SCHEMA IF EXISTS "{ext}" CASCADE'))


# ── 슬라이스 C: 내보내기 → 새 삭제 → 기존 미리보기/복원 → 동등성 ──────────────────────────────

def next_ids(seq: dict) -> dict:
    """시퀀스가 다음에 줄 번호(복원은 RESTART 로, 삭제는 CONTINUE IDENTITY 로 표현만 다를 수 있어 '다음 번호'로 비교한다)."""
    return {t: (v[0] + 1 if v[1] else v[0]) for t, v in seq.items()}


async def financial_api(client, which="src") -> dict:
    out = {}
    for path in ("/accounts", "/transactions", "/categories", "/dashboard"):
        r = await client.get(f"/api/v1{path}", headers=H(which))
        assert r.status_code == 200, (path, r.status_code, r.text[:200])
        out[path] = r.json()
    return out


async def test_export_reset_then_existing_preview_and_restore_gives_equivalent_ledger(dbs, client):
    await seed(dbs.engines["src"], seed_rows(bulk=12))
    await seed_auth(dbs.engines["src"])
    e = dbs.engines["src"]
    z = await download(client)
    rows_before, seq_before, api_before = await raw_tables(e), await seq_values(e), await financial_api(client)
    auth_before, rev_before = await auth_rows(e), await revisions(e)
    # 비어 있지 않으면 기존 복원은 막힌다.
    r = await preview(client, z, "src")
    assert r.status_code == 409 and code_of(r) == "not_empty"
    tok = (await key_preview(client)).json()["confirm_token"]
    assert (await key_reset(client, tok)).status_code == 200
    assert sum((await counts(e)).values()) == 0
    # 기존(변경 없는) 복원 미리보기·복원 경로
    pv = await preview(client, z, "src")
    assert pv.status_code == 200 and pv.json()["total_rows"] == sum(len(v) for v in rows_before.values()), pv.text
    rs_ = await restore(client, z, pv.json()["confirm_token"], "src")
    assert rs_.status_code == 200 and rs_.json()["status"] == "restored", rs_.text
    # 모든 열 동등
    assert await raw_tables(e) == rows_before
    assert await auth_rows(e) == auth_before and await revisions(e) == rev_before
    # 시퀀스: 같은 다음 번호, 재사용 없음
    assert next_ids(await seq_values(e)) == next_ids(seq_before)
    # 재무 API 응답 동등
    assert await financial_api(client) == api_before
    # 복원 뒤 내보내기 파일도 같은 내용
    z2 = await download(client)
    a, b = bf.read_backup(z), bf.read_backup(z2)
    assert a.rows == b.rows


async def test_reset_token_from_before_restore_cannot_clear_the_restored_ledger(dbs, client):
    await seed(dbs.engines["src"], seed_rows(bulk=2))
    z = await download(client)
    old = (await key_preview(client)).json()["confirm_token"]
    assert (await key_reset(client, old)).status_code == 200
    pv = await preview(client, z, "src")
    assert (await restore(client, z, pv.json()["confirm_token"], "src")).status_code == 200
    before = await world(dbs.engines["src"])
    r = await key_reset(client, old)                                                  # 같은 건수라도 시퀀스·행 digest 가 달라 거절
    assert r.status_code in (409,) and code_of(r) == "state_changed", r.text
    assert await world(dbs.engines["src"]) == before


@pytest.mark.parametrize("old", ["0013", "0014", "0015"])
async def test_reset_rejects_old_db_without_changing_ledger_auth_sequences_or_revision(monkeypatch, old):
    monkeypatch.setattr(config_module.settings, "OWNER_AUTH_ENABLED", False)
    async with _open_dbs(old, old) as d, _with_client(d, monkeypatch) as c:
        e = d.engines["src"]
        await seed(e, seed_rows(bulk=3), legacy_statements=old != "0015", source_revision=old)
        if old != "0013":
            await seed_auth(e)
        async def snapshot():
            return {"rows": await legacy_tables(e, old), "seq": await seq_values(e, source_revision=old),
                    "auth": await auth_rows(e) if old != "0013" else None, "rev": await revisions(e)}
        before = await snapshot()
        r = await key_preview(c)
        assert r.status_code == 409 and code_of(r) in ("unsupported_structure", "schema_mismatch"), r.text
        forged = rs().make_token("pg:finance_backup_test:x", "m", rev=old)
        r = await key_reset(c, forged)
        assert r.status_code == 400 and code_of(r) == "bad_token", r.text
        assert await snapshot() == before


async def test_reset_waits_for_financial_lock_before_any_financial_table_lock(dbs, client, monkeypatch):
    from app.services.financial_lock_service import acquire_financial_lock
    from tests.test_backup_postgresql import assert_waiting_on_financial_lock_before_table_locks
    await seeded(dbs)
    engine = dbs.engines["src"]
    before = await world(engine)
    token = (await key_preview(client)).json()["confirm_token"]
    pid_ready = asyncio.get_running_loop().create_future()
    original = rs().acquire_financial_lock

    async def capture_pid(session):
        pid_ready.set_result((await session.execute(sa.text("SELECT pg_backend_pid()"))).scalar_one())
        await original(session)
    monkeypatch.setattr(rs(), "acquire_financial_lock", capture_pid)
    async with dbs.session("src") as holder:
        await acquire_financial_lock(holder)
        holder_pid = (await holder.execute(sa.text("SELECT pg_backend_pid()"))).scalar_one()
        task = asyncio.create_task(key_reset(client, token))
        try:
            pid = await asyncio.wait_for(pid_ready, 3)
            await assert_waiting_on_financial_lock_before_table_locks(engine, pid, holder_pid)
            assert not task.done()
        finally:
            await holder.rollback()
            result = await asyncio.wait_for(task, 10)
    assert result.status_code == 200, result.text
    after = await world(engine)
    assert all(not rows for rows in after["rows"].values())
    assert after["auth"] == before["auth"] and after["seq"] == before["seq"] and after["rev"] == before["rev"]


async def test_restore_waits_for_reset_then_rejects_old_empty_target_token(dbs, client, monkeypatch):
    from tests.test_backup_postgresql import assert_waiting_on_financial_lock_before_table_locks
    await seed(dbs.engines["src"], seed_rows())
    data = await download(client)
    old_restore_token = (await preview(client, data)).json()["confirm_token"]
    await seed(dbs.engines["tgt"], seed_rows())
    await seed_auth(dbs.engines["tgt"], "b")
    engine = dbs.engines["tgt"]
    auth_before = await auth_rows(engine)
    reset_token = (await key_preview(client, "tgt")).json()["confirm_token"]
    locked = asyncio.get_running_loop().create_future()
    restore_pid = asyncio.get_running_loop().create_future()
    release = asyncio.Event()
    original = bs_service.acquire_financial_lock

    async def hold_reset(name, conn=None):
        if name == "reset_locked":
            locked.set_result((await conn.execute(sa.text("SELECT pg_backend_pid()"))).scalar_one())
            await release.wait()

    async def capture_restore(session):
        restore_pid.set_result((await session.execute(sa.text("SELECT pg_backend_pid()"))).scalar_one())
        await original(session)
    monkeypatch.setattr(rs(), "_checkpoint", hold_reset)
    monkeypatch.setattr(bs_service, "acquire_financial_lock", capture_restore)
    reset_task = asyncio.create_task(key_reset(client, reset_token, "tgt"))
    restore_task = None
    try:
        holder_pid = await asyncio.wait_for(locked, 3)
        restore_task = asyncio.create_task(restore(client, data, old_restore_token))
        pid = await asyncio.wait_for(restore_pid, 3)
        await assert_waiting_on_financial_lock_before_table_locks(engine, pid, holder_pid)
        assert not restore_task.done()
    finally:
        release.set()
        reset_result = await asyncio.wait_for(reset_task, 10)
        restore_result = await asyncio.wait_for(restore_task, 10) if restore_task is not None else None
    assert reset_result.status_code == 200, reset_result.text
    assert restore_result is not None
    assert restore_result.status_code == 409 and code_of(restore_result) == "state_changed", restore_result.text
    assert all(n == 0 for n in (await counts(engine)).values())
    assert await auth_rows(engine) == auth_before
