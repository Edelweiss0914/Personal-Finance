"""CSV 백업 파일 계약(ZIP/CSV)과 백업 API의 권한·입력 거부. SQLite 로 도는 테스트이며 DB 쓰기·PostgreSQL 합격은
test_backup_postgresql.py 가 맡는다."""
import hashlib
import io
import json
import zipfile
from datetime import date, datetime, timezone

import pytest
from httpx import AsyncClient

from app.core import config as config_module
from app.services import backup_format as bf
from app.services.backup_format import BackupError

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"
NOW = datetime(2026, 12, 18, 3, 4, 5, 123456, tzinfo=timezone.utc)
TRICKY = ["n:", "s:", "", " ", "  앞뒤 공백 ", "=1+1", "+cmd|' /C calc'!A0", "@SUM(A1)", "-1", "줄\r\n바꿈\n둘째줄\r셋째",
          '따옴표 " 와 , 쉼표', "\ttab", "한글 가나다 😀"]


def sample_rows() -> dict[str, list[tuple]]:
    """모든 테이블이 비어 있지 않은 최소 합성 자료(참조·자체참조 포함)."""
    t = {n: [] for n in bf.TABLE_ORDER}
    created = NOW
    t["categories"] = [(1, "식비", "expense", True, True, 0), (4, TRICKY[3], "expense", False, False, 2)]
    t["accounts"] = [(1, "국민", "checking", 1_000_000, date(2026, 12, 1), True, True, None, created),
                     (3, "카드채무", "card", 0, date(2026, 12, 1), True, False, TRICKY[10], created)]
    t["transactions"] = [
        (5, "expense", 30_000, date(2026, 12, 2), 1, TRICKY[1], TRICKY[10], "partial_refund", None, created),
        (9, "income", 10_000, date(2026, 12, 3), None, None, "", "normal", 5, created),   # 환불: 원거래 5 참조
    ]
    t["ledger_entries"] = [(2, 5, 1, -30_000), (7, 9, 1, 10_000)]
    t["cards"] = [(1, "삼성", 3, 1, 13, True, created)]
    t["card_statements"] = [(1, 1, date(2026, 11, 1), date(2026, 11, 30), date(2026, 12, 13), 30_000, 0, "billed", created, 3, 1, False)]
    t["card_statement_items"] = [(1, 1, 5, 30_000, "lump_sum", None), (3, 1, 9, -10_000, None, 5)]
    t["budget_periods"] = [(1, date(2026, 11, 1), date(2026, 11, 30), "closed", created, None),
                           (2, date(2026, 12, 1), date(2026, 12, 31), "open", created, 1)]
    t["budget_allocations"] = [(1, 1, 1, 100_000, 0, "carryover", 0), (2, 2, 1, 50_000, 20_000, "spendable", 5_000)]
    t["budget_movements"] = [(1, 1, 5, "usage", 30_000, TRICKY[10]), (2, 1, None, "carry_out", 20_000, None)]
    t["budget_close_snapshots"] = [(1, 1, 1, 1, 100_000, 0, 0, 80_000, 20_000, "carryover", 20_000, "close", created)]
    t["budget_correction_operations"] = [(1, "key-1", "delete", 77, "f" * 64, created)]   # 77: 삭제된 거래 번호(외래키 아님)
    t["budget_correction_events"] = [(1, 1, 77, 1, 1, 1, 80_000, 70_000, "applied", None, None, 20_000, 20_000, 10_000, 30_000,
                                      2, 2, 10_000, created, None, created)]
    t["budget_correction_entries"] = [(1, 1, 2, 5_000, created)]
    t["subscriptions"] = [(1, "넷플릭스", 17_000, "monthly", date(2027, 1, 5), 5, 1, 5, True, None, created)]
    t["payment_plans"] = [(1, "할부 1회", 10_000, date(2027, 1, 5), 1, 9, created)]
    t["purchase_goals"] = [(1, "노트북", 2_000_000, 1, None, None, "purchased", 5, created)]
    naive = datetime(2026, 12, 4, 1, 2, 3, 4)
    t["purpose_funds"] = [(1, 1, "비상금", True, 500_000, True, naive)]
    t["obligations"] = [(1, 1, "빌린 돈", 50_000, None, 1, 9, False, naive)]
    t["ingestion_events"] = [(1, "samsung_card", "APPROVAL-1", "식당", 30_000, created, False, TRICKY[10], "processed", 5, None, created)]
    return t


def _files(zbytes: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(zbytes)) as z:
        return {i.filename: z.read(i) for i in z.infolist()}


def _zip(files: dict[str, bytes], compress=zipfile.ZIP_DEFLATED) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", compress) as z:
        for k, v in files.items():
            z.writestr(k, v)
    return out.getvalue()


def _fix_manifest(files: dict[str, bytes], **top) -> dict[str, bytes]:
    """CSV 를 바꾼 뒤 체크섬/행 수를 맞춰 '체크섬은 맞지만 내용이 계약 위반'인 파일을 만든다."""
    m = json.loads(files["manifest.json"])
    for e in m["tables"]:
        raw = files[e["file"]]
        e["sha256"] = hashlib.sha256(raw).hexdigest()
    m.update(top)
    files = dict(files)
    files["manifest.json"] = json.dumps(m).encode()
    return files


@pytest.fixture
def good() -> bytes:
    return bf.build_backup_zip(sample_rows(), NOW)


def _expect(zbytes: bytes, code: str):
    with pytest.raises(BackupError) as ei:
        bf.read_backup(zbytes)
    assert ei.value.code == code, ei.value.message
    return ei.value


# ── 계약: 20개 테이블·열·순서 ────────────────────────────────────────────────────────────────────

async def test_contract_has_exactly_20_tables_and_all_model_columns():
    assert len(bf.TABLE_ORDER) == 20 and set(bf.TABLE_ORDER) == set(bf.TABLES)
    from app.core.database import Base
    assert set(bf.TABLE_ORDER) == set(Base.metadata.tables)           # 모델의 모든 테이블이 대상(누락·추가 없음)
    for n, spec in bf.TABLES.items():
        assert spec.names == tuple(c.name for c in Base.metadata.tables[n].columns)   # 모든 저장 열
    assert bf.TABLES["transactions"].names[0] == "id"


async def test_table_order_respects_foreign_keys():
    pos = {n: i for i, n in enumerate(bf.TABLE_ORDER)}
    for n, spec in bf.TABLES.items():
        for _, ref, _ in spec.fks:
            assert ref == n or pos[ref] < pos[n], (n, ref)


# ── 왕복: 무손실 인코딩 ──────────────────────────────────────────────────────────────────────────

async def test_roundtrip_is_lossless_including_tricky_strings(good):
    rows = sample_rows()
    parsed = bf.read_backup(good)
    for n in bf.TABLE_ORDER:
        assert parsed.rows[n] == sorted(rows[n], key=lambda r: r[0]), n
    assert parsed.counts["transactions"] == 2 and sum(parsed.counts.values()) > 20


@pytest.mark.parametrize("s", TRICKY)
async def test_every_string_value_survives(s):
    rows = sample_rows()
    rows["categories"] = [(1, s, "expense", True, False, 0)]
    for k in ("transactions", "budget_allocations", "budget_periods", "ledger_entries", "cards", "card_statements",
              "card_statement_items", "budget_movements", "budget_close_snapshots", "budget_correction_operations",
              "budget_correction_events", "budget_correction_entries", "subscriptions", "payment_plans", "purchase_goals",
              "purpose_funds", "obligations", "ingestion_events", "accounts"):
        rows[k] = []
    parsed = bf.read_backup(bf.build_backup_zip(rows, NOW))
    assert parsed.rows["categories"][0][1] == s


async def test_cells_use_null_and_string_prefixes_and_fixed_formats(good):
    f = _files(good)
    cat = f["categories.csv"].decode()
    assert "s:식비" in cat and ",true,true,0" in cat
    tx = f["transactions.csv"].decode()
    assert "n:" in tx and "2026-12-18T03:04:05.123456Z" in tx and "1000000" not in tx
    assert ",s:s:," in tx and ",s:," in tx                      # 문자열 "s:" 는 s:s:, 빈 문자열은 s:, NULL 은 n:
    row = bf.encode_cell(bf.TABLES["categories"].cols[1], "=1+1")
    assert row == "s:=1+1"                                      # 수식처럼 보이는 문자열은 항상 s: 로 시작
    assert json.loads(f["manifest.json"])["format_version"] == 1 and json.loads(f["manifest.json"])["schema_revision"] == "0015"
    # naive 열은 시간대를 붙이지 않는다
    assert ",2026-12-04T01:02:03.000004\r\n" in f["purpose_funds.csv"].decode()


async def test_zip_has_manifest_and_20_csv_even_if_empty():
    z = bf.build_backup_zip({n: [] for n in bf.TABLE_ORDER}, NOW)
    f = _files(z)
    assert len(f) == 21 and "manifest.json" in f
    assert f["accounts.csv"].decode().count("\n") == 1                       # 헤더만
    assert bf.read_backup(z).counts == {n: 0 for n in bf.TABLE_ORDER}


async def test_export_output_is_deterministic_for_same_rows():
    assert bf.build_backup_zip(sample_rows(), NOW) == bf.build_backup_zip(sample_rows(), NOW)


# ── 거부 사례 ────────────────────────────────────────────────────────────────────────────────────

async def test_rejects_non_zip_empty_and_truncated(good):
    _expect(b"not a zip at all", "bad_zip")
    _expect(b"", "bad_zip")
    _expect(good[: len(good) // 2], "bad_zip")


async def test_rejects_oversize_compressed_file():
    assert _expect(b"0" * (bf.MAX_ZIP_BYTES + 1), "too_large").status == 413


async def test_rejects_extra_missing_and_misnamed_entries(good):
    f = _files(good)
    _expect(_zip({**f, "extra.csv": b"x"}), "bad_zip")
    _expect(_zip({k: v for k, v in f.items() if k != "obligations.csv"}), "bad_zip")
    _expect(_zip({("../" + k if k == "accounts.csv" else k): v for k, v in f.items()}), "bad_zip")
    _expect(_zip({("dir/" + k if k == "accounts.csv" else k): v for k, v in f.items()}), "bad_zip")


async def test_rejects_duplicate_names(good):
    f = _files(good)
    out = io.BytesIO()
    with pytest.warns(UserWarning):
        with zipfile.ZipFile(out, "w") as z:
            for k, v in f.items():
                z.writestr(k, v)
            z.writestr("accounts.csv", f["accounts.csv"])
    _expect(out.getvalue(), "bad_zip")


async def test_rejects_encrypted_flag(good):
    raw = bytearray(good)
    i = raw.find(b"PK\x01\x02")
    raw[i + 8] |= 1                                    # 중앙 디렉터리 첫 항목의 암호화 비트
    _expect(bytes(raw), "bad_zip")


async def test_rejects_corrupt_member_crc(good):
    raw = bytearray(good)
    i = raw.find(b"PK\x03\x04")
    name_len = int.from_bytes(raw[i + 26:i + 28], "little")
    extra_len = int.from_bytes(raw[i + 28:i + 30], "little")
    raw[i + 30 + name_len + extra_len + 3] ^= 0xFF      # 첫 항목 압축 데이터 한 바이트 변조
    _expect(bytes(raw), "bad_zip")


async def test_rejects_declared_oversize_member_and_total(good):
    f = _files(good)
    big = _zip({**f, "ledger_entries.csv": b"\0" * (bf.MAX_CSV_BYTES + 1)})            # 작게 압축되지만 펼치면 64MiB 초과
    assert len(big) < bf.MAX_ZIP_BYTES
    assert _expect(big, "too_large").status == 413
    many = _zip({**f, **{f"{n}.csv": b"\0" * (bf.MAX_CSV_BYTES - 1) for n in bf.TABLE_ORDER[:3]}})
    assert _expect(many, "too_large").status == 413                                      # 펼친 합계 128MiB 초과


async def test_rejects_unsupported_versions_and_bad_manifest(good):
    f = _files(good)
    _expect(_zip(_fix_manifest(f, format_version=2)), "unsupported_version")
    _expect(_zip(_fix_manifest(f, schema_revision="0012")), "unsupported_version")
    _expect(_zip(_fix_manifest(f, format_version=True)), "unsupported_version")
    _expect(_zip({**f, "manifest.json": b"{broken"}), "bad_manifest")
    m = json.loads(f["manifest.json"])
    m["unexpected"] = 1
    _expect(_zip({**f, "manifest.json": json.dumps(m).encode()}), "bad_manifest")
    m = json.loads(f["manifest.json"])
    m["tables"][0]["name"] = "users"
    _expect(_zip({**f, "manifest.json": json.dumps(m).encode()}), "bad_manifest")
    m = json.loads(f["manifest.json"])
    m["tables"][0]["columns"] = m["tables"][0]["columns"][:-1]
    _expect(_zip({**f, "manifest.json": json.dumps(m).encode()}), "bad_manifest")
    dup = f["manifest.json"].decode().replace('"format_version": 1,', '"format_version": 1, "format_version": 1,', 1)
    _expect(_zip({**f, "manifest.json": dup.encode()}), "bad_manifest")


async def test_rejects_checksum_and_row_count_mismatch(good):
    f = _files(good)
    f["accounts.csv"] = f["accounts.csv"].replace("s:국민".encode(), "s:국멩".encode())
    _expect(_zip(f), "checksum")
    f = _files(good)
    m = json.loads(f["manifest.json"])
    next(e for e in m["tables"] if e["name"] == "categories")["row_count"] = 9
    _expect(_zip({**f, "manifest.json": json.dumps(m).encode()}), "bad_manifest")


def _mutate(good: bytes, fname: str, fn) -> bytes:
    f = _files(good)
    f[fname] = fn(f[fname].decode()).encode()
    return _zip(_fix_manifest(f))


async def test_rejects_bad_header_columns_and_cells(good):
    _expect(_mutate(good, "categories.csv", lambda s: s.replace("name", "nam", 1)), "bad_csv")
    _expect(_mutate(good, "categories.csv", lambda s: s.rstrip("\r\n") + ",extra\r\n"), "bad_csv")
    _expect(_mutate(good, "categories.csv", lambda s: "\ufeff" + s), "bad_csv")
    _expect(_mutate(good, "categories.csv", lambda s: s.replace("s:식비", "식비")), "bad_value")         # s: 없음
    _expect(_mutate(good, "categories.csv", lambda s: s.replace(",true,true,0", ",yes,true,0")), "bad_value")
    _expect(_mutate(good, "accounts.csv", lambda s: s.replace("1000000", "1,000,000")), "bad_csv")
    _expect(_mutate(good, "accounts.csv", lambda s: s.replace("1000000", "01000000")), "bad_value")
    _expect(_mutate(good, "accounts.csv", lambda s: s.replace("2026-12-01", "2026-13-01", 1)), "bad_value")
    _expect(_mutate(good, "accounts.csv", lambda s: s.replace(",checking,", ",savingz,")), "bad_value")      # enum
    _expect(_mutate(good, "accounts.csv", lambda s: s.replace("1000000", "9999999999999999999")), "bad_value")
    _expect(_mutate(good, "accounts.csv", lambda s: s.replace("2026-12-18T03:04:05.123456Z", "2026-12-18T03:04:05+09:00")), "bad_value")
    _expect(_mutate(good, "transactions.csv", lambda s: s.replace(",expense,", ",n:,", 1)), "bad_value")     # NOT NULL 에 NULL
    _expect(_mutate(good, "categories.csv", lambda s: s.rstrip("\r\n") + '\r\n"unterminated'), "bad_csv")


async def test_rejects_reference_unique_and_check_violations(good):
    # 존재하지 않는 거래를 가리키는 환불 원거래
    _expect(_mutate(good, "transactions.csv", lambda s: s.replace(",normal,5,", ",normal,6,")), "bad_reference")
    # 존재하지 않는 계좌를 가리키는 원장
    _expect(_mutate(good, "ledger_entries.csv", lambda s: s.replace("2,5,1,-30000", "2,5,8,-30000")), "bad_reference")
    # 예산 기간 자체참조
    _expect(_mutate(good, "budget_periods.csv", lambda s: s.replace(",open", ",open", 1).replace("Z,1\r\n", "Z,9\r\n")), "bad_reference")
    # id 중복 / 고유 키 중복(카테고리 이름, 알림 중복방지 키)
    _expect(_mutate(good, "categories.csv", lambda s: s.replace("\r\n4,", "\r\n1,")), "duplicate")
    _expect(_mutate(good, "categories.csv", lambda s: s.replace("4,s: ,", "4,s:식비,")), "duplicate")
    dup = lambda s: s.rstrip("\r\n") + "\r\n" + s.split("\r\n")[1].replace("1,s:samsung_card", "2,s:samsung_card", 1) + "\r\n"
    f = _files(good)
    f["ingestion_events.csv"] = dup(f["ingestion_events.csv"].decode()).encode()
    m = json.loads(_fix_manifest(f)["manifest.json"])
    next(e for e in m["tables"] if e["name"] == "ingestion_events")["row_count"] = 2
    _expect(_zip({**f, "manifest.json": json.dumps(m).encode()}), "duplicate")
    # DB CHECK 제약(마감 스냅샷 source, 정정 항목 amount != 0)
    _expect(_mutate(good, "budget_close_snapshots.csv", lambda s: s.replace(",s:close,", ",s:other,")), "bad_value")
    _expect(_mutate(good, "budget_correction_entries.csv", lambda s: s.replace(",5000,", ",0,")), "bad_value")


async def test_absurdly_long_integer_is_bad_value_not_a_crash(good):
    # 5000자리 정수: int() 가 ValueError 를 내던 경로. 파일 오류(bad_value)로 안내되어야 한다.
    for digits in ("9" * 5000, "-" + "9" * 5000):
        err = _expect(_mutate(good, "accounts.csv", lambda s: s.replace("1000000", digits)), "bad_value")
        assert "accounts" in err.message and "9999" not in err.message   # 값은 노출하지 않는다
    col = bf.TABLES["accounts"].cols[3]
    with pytest.raises(BackupError) as ei:
        bf.decode_cell("accounts", col, "9" * 5000, 1)
    assert ei.value.code == "bad_value"


async def test_deeply_nested_manifest_is_bad_manifest_not_a_crash(good):
    f = _files(good)
    for deep in (b"[" * 200_000, b'{"a":' * 100_000):
        assert len(deep) < bf.MAX_MANIFEST_BYTES
        _expect(_zip({**f, "manifest.json": deep}), "bad_manifest")
    with pytest.raises(BackupError) as ei:
        bf._parse_manifest(b"[" * 200_000)
    assert ei.value.code == "bad_manifest"


async def test_deleted_transaction_ids_in_correction_history_are_not_foreign_keys(good):
    parsed = bf.read_backup(good)       # 77번 거래는 없지만 정정 이력이 가리켜도 통과
    assert parsed.rows["budget_correction_operations"][0][3] == 77


async def test_error_messages_never_contain_row_values(good):
    f = _files(good)
    f["categories.csv"] = f["categories.csv"].replace("s:식비".encode(), "식비SECRET".encode())
    err = _expect(_zip(_fix_manifest(f)), "bad_value")
    assert "SECRET" not in err.message and "식비" not in err.message


# ── API: 권한(fail closed)·입력 한도·확인 단계 (SQLite, DB 쓰기 없음) ──────────────────────────────

@pytest.fixture
def api_key():
    orig = config_module.settings.API_KEY
    config_module.settings.API_KEY = "unit-test-key"
    yield "unit-test-key"
    config_module.settings.API_KEY = orig


@pytest.fixture
def no_key():
    orig = config_module.settings.API_KEY
    config_module.settings.API_KEY = ""
    yield
    config_module.settings.API_KEY = orig


def _paths():
    return [("GET", f"{BASE}/backups/download"), ("POST", f"{BASE}/backups/preview"), ("POST", f"{BASE}/backups/restore")]


async def test_three_backup_paths_fail_closed_when_api_key_unset(client: AsyncClient, no_key):
    for method, path in _paths():
        r = await client.request(method, path, content=b"x", headers={"X-API-Key": "anything"})
        assert r.status_code == 403, (path, r.text)
        assert r.json()["detail"]["code"] == "backup_disabled"
        assert r.headers["cache-control"] == "no-store"


async def test_backup_paths_reject_missing_and_wrong_key(client: AsyncClient, api_key):
    for method, path in _paths():
        assert (await client.request(method, path, content=b"x")).status_code == 401
        assert (await client.request(method, path, content=b"x", headers={"X-API-Key": "wrong"})).status_code == 401


async def test_other_paths_keep_existing_policy(client: AsyncClient, no_key):
    assert (await client.get(f"{BASE}/accounts")).status_code == 200       # 키 미설정 개발 모드는 그대로 허용
    assert (await client.get(f"{BASE}/health")).status_code == 200


async def test_other_paths_with_key_set_unchanged(client: AsyncClient, api_key):
    assert (await client.get(f"{BASE}/accounts")).status_code == 401
    assert (await client.get(f"{BASE}/accounts", headers={"X-API-Key": api_key})).status_code == 200
    assert (await client.get(f"{BASE}/health")).status_code == 200


async def test_preview_rejects_bad_files_before_touching_db(client: AsyncClient, api_key, db_session, monkeypatch):
    async def boom(*a, **k):
        raise AssertionError("DB must not be touched for invalid files")
    monkeypatch.setattr(type(db_session), "connection", boom)
    h = {"X-API-Key": api_key}
    r = await client.post(f"{BASE}/backups/preview", content=b"garbage", headers=h)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "bad_zip" and r.headers["cache-control"] == "no-store"
    r = await client.post(f"{BASE}/backups/preview", content=b"", headers=h)
    assert r.status_code == 422


async def test_upload_limit_counts_actual_bytes_not_header(client: AsyncClient, api_key):
    h = {"X-API-Key": api_key}
    r = await client.post(f"{BASE}/backups/preview", content=b"0" * (bf.MAX_ZIP_BYTES + 1), headers=h)
    assert r.status_code == 413 and r.json()["detail"]["code"] == "too_large"

    async def gen():                                          # Content-Length 없이 청크로 보내도 실제 바이트로 제한
        for _ in range(17):
            yield b"0" * (1024 * 1024)
    r = await client.post(f"{BASE}/backups/preview", content=gen(), headers=h)
    assert r.status_code == 413


async def test_restore_requires_confirm_and_token_before_reading_or_writing(client: AsyncClient, api_key, good):
    h = {"X-API-Key": api_key}
    r = await client.post(f"{BASE}/backups/restore", content=good, headers=h)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "confirm_required"
    r = await client.post(f"{BASE}/backups/restore", content=good, headers={**h, "X-Backup-Confirm": "RESTORE"})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "bad_token"
    r = await client.post(f"{BASE}/backups/restore", content=good,
                          headers={**h, "X-Backup-Confirm": "RESTORE", "X-Backup-Confirm-Token": "forged.token"})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "bad_token"


async def test_download_and_restore_are_postgresql_only(client: AsyncClient, api_key, good):
    h = {"X-API-Key": api_key}
    r = await client.get(f"{BASE}/backups/download", headers=h)
    assert r.status_code == 501 and r.json()["detail"]["code"] == "unsupported_db"
    from app.services import backup_service
    tok = backup_service.make_token(bf.read_backup(good).file_sha256, "x", "y")
    r = await client.post(f"{BASE}/backups/restore", content=good,
                          headers={**h, "X-Backup-Confirm": "RESTORE", "X-Backup-Confirm-Token": tok})
    assert r.status_code == 501


async def test_token_is_bound_to_file_signature_and_expiry(good, api_key):
    from app.services import backup_service as svc
    fh = bf.read_backup(good).file_sha256
    tok = svc.make_token(fh, "pg:db:s", "m", now=1_000)
    assert svc.verify_token(tok, fh, now=1_001)["db"] == "pg:db:s"
    with pytest.raises(BackupError) as e:
        svc.verify_token(tok, "0" * 64, now=1_001)
    assert e.value.code == "token_file_mismatch"
    with pytest.raises(BackupError) as e:
        svc.verify_token(tok, fh, now=1_000 + svc.TOKEN_TTL_SECONDS + 1)
    assert e.value.code == "token_expired"
    body, sig = tok.split(".")
    for forged in (body + "." + sig[:-2] + "AA", "x." + sig, tok + "x", "", "no-dot"):
        with pytest.raises(BackupError) as e:
            svc.verify_token(forged, fh, now=1_001)
        assert e.value.code == "bad_token"
    config_module.settings.API_KEY = "another-key"            # 다른 키로 서명된 토큰은 무효
    try:
        with pytest.raises(BackupError):
            svc.verify_token(tok, fh, now=1_001)
    finally:
        config_module.settings.API_KEY = api_key


# ── 호환 계약(CSV FORMAT 1 / 새 장부 schema 0015, 0013 ZIP 읽기 호환, DB 0015 명시 허용) ─────────────

async def test_format_and_ledger_schema_contract_unchanged_and_db_revisions_explicit():
    assert bf.FORMAT_VERSION == 1 and bf.SCHEMA_REVISION == "0015" and bf.LEGACY_SCHEMA_REVISION == "0013"
    assert bf.ACCEPTED_DB_REVISIONS == ("0013", "0014", "0015")          # 구형 DB(명세서 기준 열 없음)도 0013 계약으로 지원
    assert bf.LEGACY_DB_REVISIONS == ("0013", "0014") and bf.RESET_DB_REVISIONS == ("0014", "0015")   # 인증 없는 0013 은 reset 제외
    assert len(bf.TABLE_ORDER) == 20


async def test_auth_state_is_outside_ledger_metadata_table_order_and_zip():
    from app.core.database import Base
    from app.models.owner_auth import OwnerAuthBase
    auth = {"owner_auth_contexts", "owner_auth_challenges", "owner_auth_limits"}
    assert set(OwnerAuthBase.metadata.tables) == auth
    assert not auth & set(Base.metadata.tables) and not auth & set(bf.TABLE_ORDER) and not auth & set(bf.TABLES)
    z = bf.build_backup_zip(sample_rows(), NOW)
    names = set(_files(z))
    assert len(names) == 21 and not any(a in n for a in auth for n in names)
    m = json.loads(_files(z)["manifest.json"])
    assert m["format_version"] == 1 and m["schema_revision"] == "0015" and {e["name"] for e in m["tables"]} == set(bf.TABLE_ORDER)


async def test_zip_with_auth_table_entry_or_db_revision_label_is_rejected(good):
    files = _files(good)
    files["owner_auth_contexts.csv"] = b"id\r\n"
    _expect(_zip(files), "bad_zip")
    files = _files(good)
    m = json.loads(files["manifest.json"])
    m["schema_revision"] = "0014"                       # 장부 계약 버전은 0013(구형 읽기)·0015 만 허용(DB 리비전과 분리)
    files["manifest.json"] = json.dumps(m).encode()
    _expect(_zip(files), "unsupported_version")


# ── 0013 계약 ZIP 읽기 호환: 명세서 계좌 기준은 같은 파일의 Card 값으로 채우고 이관 표시 ───────────────

def test_legacy_0013_zip_is_read_and_statement_basis_filled_from_card():
    rows = sample_rows()
    z = bf.build_backup_zip(rows, NOW, legacy_contract=True)
    m = json.loads(_files(z)["manifest.json"])
    assert m["schema_revision"] == "0013"
    assert next(e for e in m["tables"] if e["name"] == "card_statements")["columns"] == list(bf.LEGACY_STATEMENT_SPEC.names)
    parsed = bf.read_backup(z)
    assert parsed.source_revision == "0013"
    stmt = parsed.rows["card_statements"][0]
    card = parsed.rows["cards"][0]
    assert stmt[-3:] == (card[2], card[3], True)                       # 채무·출금 계좌는 백업 Card 값, 이관 표시 True
    assert parsed.rows["card_statements"][0][:-3] == rows["card_statements"][0][:-3]   # 나머지 값 보존
    assert parsed.counts == bf.read_backup(bf.build_backup_zip(rows, NOW)).counts


def test_new_0015_zip_roundtrips_statement_basis_exactly():
    rows = sample_rows()
    rows["card_statements"] = [rows["card_statements"][0][:-3] + (1, 3, False)]    # 카드 현재 설정과 다른 저장 기준
    parsed = bf.read_backup(bf.build_backup_zip(rows, NOW))
    assert parsed.source_revision == "0015" and parsed.rows["card_statements"] == rows["card_statements"]


def test_legacy_zip_with_new_columns_or_new_zip_with_legacy_columns_is_rejected():
    rows = sample_rows()
    files = _files(bf.build_backup_zip(rows, NOW))
    m = json.loads(files["manifest.json"])
    m["schema_revision"] = "0013"                     # 0015 열을 가진 파일이 0013 이라고 주장
    files["manifest.json"] = json.dumps(m).encode()
    _expect(_zip(files), "bad_manifest")
    files = _files(bf.build_backup_zip(rows, NOW, legacy_contract=True))
    m = json.loads(files["manifest.json"])
    m["schema_revision"] = "0015"                     # 0013 열을 가진 파일이 0015 라고 주장
    files["manifest.json"] = json.dumps(m).encode()
    _expect(_zip(files), "bad_manifest")


def test_legacy_zip_statement_with_unknown_card_is_rejected_without_guessing():
    rows = sample_rows()
    rows["card_statements"] = [(1, 99) + rows["card_statements"][0][2:]]
    z = bf.build_backup_zip(rows, NOW, legacy_contract=True)
    _expect(z, "bad_reference")
