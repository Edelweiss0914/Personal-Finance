"""CSV 백업 파일(ZIP) 형식 계약: 만들기·읽기·검증. DB에 접근하지 않는다.

ZIP 루트에 manifest.json 과 현재 계약의 21개 `<table>.csv`. CSV 셀 인코딩(무손실, 스프레드시트 수식 해석 방지):
  NULL -> `n:`   문자열 -> `s:` + 원문(빈 문자열은 `s:`)   정수/불리언/날짜/시각은 고정 형식 문자열.
파일 본문·행 값은 오류 메시지에 넣지 않는다.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import zipfile
import zlib
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any

import sqlalchemy as sa
from sqlalchemy import BigInteger, Boolean, Date, DateTime, Enum as SAEnum, Integer, String, Text

from app.core.database import Base
import app.models  # noqa: F401  (모든 모델을 metadata 에 등록)
from app.models.owner_auth import OwnerAuthBase

FORMAT_VERSION = 1
# Output contract0016 (21 financial tables); legacy0013/0015 ZIP input is normalized to it.
SCHEMA_REVISION = "0016"
LEGACY_SCHEMA_REVISION = "0013"
ACCEPTED_DB_REVISIONS: tuple[str, ...] = ("0016",)
LEGACY_DB_REVISIONS: tuple[str, ...] = ()  # Old target DBs are not supported by baseline A.
AUTH_DB_REVISION = "0014"
HEAD_DB_REVISION = "0016"
RESET_DB_REVISIONS: tuple[str, ...] = ("0016",)
# 0013 archives lack the statement basis columns introduced in0015.
STATEMENT_BASIS_COLUMNS = ("liability_account_id", "settlement_account_id", "account_basis_legacy")
MANIFEST_NAME = "manifest.json"

MAX_ZIP_BYTES = 16 * 1024 * 1024
MAX_TOTAL_BYTES = 128 * 1024 * 1024
MAX_CSV_BYTES = 64 * 1024 * 1024
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_ENTRIES = 22

# 외래키 의존 순서(부모 -> 자식). 복원 INSERT 순서이기도 하다.
TABLE_ORDER: tuple[str, ...] = (
    "categories", "accounts", "transactions", "ledger_entries", "cards", "card_statements",
    "card_statement_items", "budget_periods", "budget_allocations", "budget_movements",
    "budget_close_snapshots", "budget_correction_operations", "budget_correction_events",
    "budget_correction_entries", "subscriptions", "payment_plans", "purchase_goals",
    "purpose_funds", "obligations", "ingestion_events", "account_reconciliations",
)
OLD_TABLE_ORDER = TABLE_ORDER[:-1]
INPUT_SCHEMA_REVISIONS = ("0013", "0015", "0016")


def _source_table_order(revision: str) -> tuple[str, ...]:
    if revision not in INPUT_SCHEMA_REVISIONS:
        raise BackupError("unsupported_version", "지원하지 않는 백업 계약입니다.")
    return TABLE_ORDER if revision == SCHEMA_REVISION else OLD_TABLE_ORDER


# 모델 metadata 에 없는 DB CHECK 제약(마이그레이션 0012)을 미리보기에서 쓰기 전에 검사한다.
_CHECKS = {
    "budget_close_snapshots": ("source", lambda v: v in ("close", "baseline")),
    "budget_correction_events": ("status", lambda v: v in ("applied", "no_carry_effect", "held")),
    "budget_correction_entries": ("amount", lambda v: v != 0),
}


class BackupError(Exception):
    """사용자에게 보여줄 수 있는 안전한 오류. message 에는 파일 본문/행 값/키를 넣지 않는다."""

    def __init__(self, code: str, message: str, status: int = 422):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True)
class Col:
    name: str
    kind: str  # int | bool | date | dt (tz, UTC) | ndt (tz 없음) | str | enum
    nullable: bool
    bits: int = 0           # int: 부호 있는 정수 비트 수(31 또는 63)
    max_len: int | None = None
    values: tuple[str, ...] = ()


@dataclass(frozen=True)
class Table:
    name: str
    cols: tuple[Col, ...]
    fks: tuple[tuple[str, str, str], ...]          # (열, 참조 테이블, 참조 열)
    uniques: tuple[tuple[str, ...], ...]

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(c.name for c in self.cols)


def _col(c: sa.Column) -> Col:
    t = c.type
    nullable = bool(c.nullable) and not c.primary_key
    if isinstance(t, SAEnum):
        return Col(c.name, "enum", nullable, values=tuple(t.enums))
    if isinstance(t, Boolean):
        return Col(c.name, "bool", nullable)
    if isinstance(t, BigInteger):
        return Col(c.name, "int", nullable, bits=63)
    if isinstance(t, Integer):
        return Col(c.name, "int", nullable, bits=31)
    if isinstance(t, DateTime):
        return Col(c.name, "dt" if t.timezone else "ndt", nullable)
    if isinstance(t, Date):
        return Col(c.name, "date", nullable)
    if isinstance(t, (String, Text)):
        return Col(c.name, "str", nullable, max_len=getattr(t, "length", None))
    raise RuntimeError(f"unsupported column type for backup: {c.table.name}.{c.name}")  # pragma: no cover


def _build_specs() -> dict[str, Table]:
    specs: dict[str, Table] = {}
    for name in TABLE_ORDER:
        tbl = Base.metadata.tables[name]
        fks = tuple(
            (c.name, fk.column.table.name, fk.column.name)
            for c in tbl.columns for fk in c.foreign_keys
        )
        uniques = {tuple(c.name for c in con.columns) for con in tbl.constraints if isinstance(con, sa.UniqueConstraint)}
        for c in tbl.columns:
            if c.unique:
                uniques.add((c.name,))
        specs[name] = Table(name, tuple(_col(c) for c in tbl.columns), fks, tuple(sorted(uniques)))
    return specs


TABLES: dict[str, Table] = _build_specs()


def _legacy_statement_spec() -> Table:
    spec = TABLES["card_statements"]
    assert tuple(c.name for c in spec.cols[-3:]) == STATEMENT_BASIS_COLUMNS
    return Table(spec.name, spec.cols[:-3], tuple(f for f in spec.fks if f[0] not in STATEMENT_BASIS_COLUMNS), spec.uniques)


LEGACY_STATEMENT_SPEC = _legacy_statement_spec()


def _spec_for(name: str, legacy: bool) -> Table:
    return LEGACY_STATEMENT_SPEC if legacy and name == "card_statements" else TABLES[name]

# 인증 테이블(migration 0014): TABLE_ORDER·ZIP·빈 장부 판정·복원 대상에 포함하지 않는다. DB 검사(0014 일 때 존재 확인)에만 쓴다.
AUTH_TABLE_COLUMNS: dict[str, frozenset[str]] = {
    name: frozenset(c.name for c in t.columns) for name, t in OwnerAuthBase.metadata.tables.items()
}

csv.field_size_limit(MAX_CSV_BYTES)

# ── 셀 인코딩 ─────────────────────────────────────────────────────────────────────────────────

_INT_RE = re.compile(r"0|-?[1-9][0-9]*")
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_DT_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}")


def encode_cell(col: Col, v: Any) -> str:
    if v is None:
        return "n:"
    if col.kind == "str":
        return "s:" + v
    if col.kind == "enum":
        return v.value if hasattr(v, "value") else str(v)
    if col.kind == "bool":
        return "true" if v else "false"
    if col.kind == "int":
        return str(int(v))
    if col.kind == "date":
        return v.isoformat()
    if col.kind == "dt":
        if v.tzinfo is None:
            v = v.replace(tzinfo=timezone.utc)
        return v.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    if col.kind == "ndt":
        return v.replace(tzinfo=None).strftime("%Y-%m-%dT%H:%M:%S.%f")
    raise RuntimeError("unknown kind")  # pragma: no cover


def _bad(table: str, col: str, row: int, what: str) -> BackupError:
    # 값 자체는 쓰지 않는다: 위치(테이블·열·행 번호)와 규칙 이름만.
    return BackupError("bad_value", f"{table}.csv {row}번째 데이터 행의 '{col}' 값이 형식에 맞지 않습니다({what}).")


def decode_cell(table: str, col: Col, cell: str, row: int) -> Any:
    if cell == "n:":
        if not col.nullable:
            raise _bad(table, col.name, row, "NULL 불가")
        return None
    if col.kind == "str":
        if not cell.startswith("s:"):
            raise _bad(table, col.name, row, "문자열 접두 s: 없음")
        s = cell[2:]
        if "\x00" in s:
            raise _bad(table, col.name, row, "NUL 문자")
        if col.max_len is not None and len(s) > col.max_len:
            raise _bad(table, col.name, row, "길이 초과")
        return s
    if col.kind == "enum":
        if cell not in col.values:
            raise _bad(table, col.name, row, "허용되지 않은 enum 값")
        return cell
    if col.kind == "bool":
        if cell == "true":
            return True
        if cell == "false":
            return False
        raise _bad(table, col.name, row, "불리언")
    if col.kind == "int":
        if not _INT_RE.fullmatch(cell):
            raise _bad(table, col.name, row, "정수")
        try:
            n = int(cell)
        except ValueError:  # 수천 자리 정수는 int() 자체가 거부한다(파이썬 변환 한도)
            raise _bad(table, col.name, row, "정수 범위") from None
        if not -(1 << col.bits) <= n < (1 << col.bits):
            raise _bad(table, col.name, row, "정수 범위")
        return n
    if col.kind == "date":
        if not _DATE_RE.fullmatch(cell):
            raise _bad(table, col.name, row, "날짜")
        try:
            return date.fromisoformat(cell)
        except ValueError:
            raise _bad(table, col.name, row, "날짜") from None
    if col.kind in ("dt", "ndt"):
        body = cell
        if col.kind == "dt":
            if not cell.endswith("Z"):
                raise _bad(table, col.name, row, "UTC 시각")
            body = cell[:-1]
        if not _DT_RE.fullmatch(body):
            raise _bad(table, col.name, row, "시각")
        try:
            d = datetime.strptime(body, "%Y-%m-%dT%H:%M:%S.%f")
        except ValueError:
            raise _bad(table, col.name, row, "시각") from None
        return d.replace(tzinfo=timezone.utc) if col.kind == "dt" else d
    raise RuntimeError("unknown kind")  # pragma: no cover


# ── CSV 직렬화 ────────────────────────────────────────────────────────────────────────────────

def encode_table(name: str, rows: list[tuple], legacy: bool = False) -> bytes:
    """rows: 열 순서의 값 튜플(기본키 순서). 반환: UTF-8 CSV 바이트."""
    spec = _spec_for(name, legacy)
    buf = io.StringIO(newline="")
    w = csv.writer(buf, lineterminator="\r\n", quoting=csv.QUOTE_MINIMAL)
    w.writerow(spec.names)
    for r in rows:
        w.writerow([encode_cell(c, v) for c, v in zip(spec.cols, r)])
    return buf.getvalue().encode("utf-8")


def table_digest(name: str, rows: list[tuple], legacy: bool = False) -> str:
    return hashlib.sha256(encode_table(name, rows, legacy)).hexdigest()


def build_backup_zip(tables: dict[str, list[tuple]], created_at: datetime | None = None, *, legacy_contract: bool = False) -> bytes:
    """현재 계약 테이블의 원시 행(현재 계약 열)으로 ZIP 바이트를 만든다. 복원 불가능한 한도 초과는 거부한다.
    legacy_contract=True 는 0013 계약 ZIP(명세서 기준 열 없음)을 만든다(구형 파일 호환 시험용)."""
    if set(tables) != set(TABLE_ORDER):
        raise BackupError("bad_tables", "백업 대상 테이블 목록이 계약과 다릅니다.", 500)
    if legacy_contract and tables["account_reconciliations"]:
        raise BackupError("schema_mismatch", "조정 이력을 구버전 백업에서 제외할 수 없습니다.")
    output_order = OLD_TABLE_ORDER if legacy_contract else TABLE_ORDER
    created_at = created_at or datetime.now(timezone.utc)
    blobs: dict[str, bytes] = {}
    entries = []
    total = 0
    for name in output_order:
        spec = _spec_for(name, legacy_contract)
        rows_out = tables[name]
        if legacy_contract and name == "card_statements":
            rows_out = [r[:len(spec.cols)] for r in rows_out]      # 이미 0013 열 구성이면 그대로, 현재 열 구성이면 기준 3열 제외
        data = encode_table(name, rows_out, legacy_contract)
        if len(data) > MAX_CSV_BYTES:
            raise BackupError("too_large", "백업 테이블이 복원 가능한 크기 한도를 넘어 내려받을 수 없습니다.", 413)
        total += len(data)
        blobs[f"{name}.csv"] = data
        entries.append({
            "name": name, "file": f"{name}.csv", "columns": list(spec.names),
            "row_count": len(tables[name]), "sha256": hashlib.sha256(data).hexdigest(),
        })
    manifest = json.dumps({
        "format_version": FORMAT_VERSION,
        "schema_revision": LEGACY_SCHEMA_REVISION if legacy_contract else SCHEMA_REVISION,
        "created_at": created_at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
        "tables": entries,
    }, ensure_ascii=False, indent=1).encode("utf-8")
    total += len(manifest)
    if total > MAX_TOTAL_BYTES:
        raise BackupError("too_large", "백업이 복원 가능한 크기 한도를 넘어 내려받을 수 없습니다.", 413)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        stamp = (created_at.year, created_at.month, created_at.day, created_at.hour, created_at.minute, created_at.second)
        for fname, data in [(MANIFEST_NAME, manifest), *blobs.items()]:
            zi = zipfile.ZipInfo(fname, date_time=stamp)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o600 << 16
            zf.writestr(zi, data)
    result = out.getvalue()
    if len(result) > MAX_ZIP_BYTES:
        raise BackupError("too_large", "백업이 복원 가능한 크기 한도를 넘어 내려받을 수 없습니다.", 413)
    return result


# ── 읽기·검증 ─────────────────────────────────────────────────────────────────────────────────

@dataclass
class ParsedBackup:
    file_sha256: str
    created_at: str
    rows: dict[str, list[tuple]]      # 테이블 -> 타입 변환된 행(열 순서), 기본키 순서로 정렬됨
    source_revision: str = SCHEMA_REVISION   # 파일의 장부 계약 버전(0013 파일은 읽을 때 현재 열 구성으로 이관됨)

    def rows_for(self, legacy: bool) -> dict[str, list[tuple]]:
        """대상 DB 의 열 구성에 맞춘 행. legacy=True(0013/0014 DB)는 명세서 기준 3열을 뺀다(0013 계약 파일에서만 호출한다)."""
        if not legacy:
            return self.rows
        if self.rows["account_reconciliations"]:
            raise BackupError("schema_mismatch", "조정 이력을 구버전 행으로 변환할 수 없습니다.")
        n = len(LEGACY_STATEMENT_SPEC.cols)
        return {**self.rows, "card_statements": [r[:n] for r in self.rows["card_statements"]]}

    @property
    def counts(self) -> dict[str, int]:
        return {n: len(self.rows[n]) for n in TABLE_ORDER}


def _no_dupes(pairs):
    d = {}
    for k, v in pairs:
        if k in d:
            raise ValueError("duplicate key")
        d[k] = v
    return d


def _reject_const(_):
    raise ValueError("non-finite number")


def _read_limited(zf: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int, budget: list[int]) -> bytes:
    cap = min(limit, budget[0])
    try:
        with zf.open(info, "r") as fh:
            data = fh.read(cap + 1)
    except (zipfile.BadZipFile, zlib.error, RuntimeError, NotImplementedError, EOFError, OSError, ValueError):
        raise BackupError("bad_zip", "ZIP 파일이 손상되었거나 지원하지 않는 형식입니다.") from None
    if len(data) > cap:
        raise BackupError("too_large", "ZIP 안의 파일이 크기 한도를 넘습니다.", 413)
    budget[0] -= len(data)
    return data


def read_backup(data: bytes) -> ParsedBackup:
    """ZIP 바이트를 검사해 타입 변환된 행을 돌려준다. 어떤 위반이든 BackupError."""
    if len(data) == 0:
        raise BackupError("bad_zip", "빈 파일입니다.")
    if len(data) > MAX_ZIP_BYTES:
        raise BackupError("too_large", "파일이 16 MiB 한도를 넘습니다.", 413)
    try:
        zf = zipfile.ZipFile(io.BytesIO(data), "r")
    except (zipfile.BadZipFile, OSError, ValueError, EOFError):
        raise BackupError("bad_zip", "ZIP 파일이 아니거나 손상되었습니다.") from None
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ENTRIES:
            raise BackupError("bad_zip", "ZIP 항목 수가 한도를 넘습니다.")
        seen_names = [i.filename for i in infos]
        if len(set(seen_names)) != len(seen_names):
            raise BackupError("bad_zip", "ZIP 안에 이름이 중복된 파일이 있습니다.")
        if MANIFEST_NAME not in set(seen_names):
            raise BackupError("bad_zip", "ZIP 안에 manifest.json 이 없습니다.")
        allowed_names = {MANIFEST_NAME} | {f"{n}.csv" for n in TABLE_ORDER}
        for name in seen_names:
            if name not in allowed_names:
                raise BackupError("bad_zip", "ZIP 안의 파일 이름이 허용 목록과 다릅니다.")
        for i in infos:
            if i.flag_bits & 0x1:
                raise BackupError("bad_zip", "암호화된 ZIP은 지원하지 않습니다.")
            if i.is_dir() or i.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise BackupError("bad_zip", "지원하지 않는 ZIP 항목입니다.")
            if i.file_size > (MAX_MANIFEST_BYTES if i.filename == MANIFEST_NAME else MAX_CSV_BYTES):
                raise BackupError("too_large", "ZIP 안의 파일이 크기 한도를 넘습니다.", 413)
        if sum(i.file_size for i in infos) > MAX_TOTAL_BYTES:
            raise BackupError("too_large", "ZIP을 펼친 크기가 128 MiB 한도를 넘습니다.", 413)
        by_name = {i.filename: i for i in infos}
        budget = [MAX_TOTAL_BYTES]
        manifest_raw = _read_limited(zf, by_name[MANIFEST_NAME], MAX_MANIFEST_BYTES, budget)
        manifest = _parse_manifest(manifest_raw)
        rev = manifest["schema_revision"]
        source_order = _source_table_order(rev)
        expected = {MANIFEST_NAME} | {f"{n}.csv" for n in source_order}
        if set(seen_names) != expected or len(infos) != len(expected):
            raise BackupError("bad_zip", "ZIP 안의 파일 이름이 허용 목록과 다릅니다.")
        legacy = rev == LEGACY_SCHEMA_REVISION
        raws = {n: _read_limited(zf, by_name[f"{n}.csv"], MAX_CSV_BYTES, budget) for n in source_order}
    entries = {e["name"]: e for e in manifest["tables"]}
    rows: dict[str, list[tuple]] = {}
    for name in source_order:
        e = entries[name]
        if hashlib.sha256(raws[name]).hexdigest() != e["sha256"]:
            raise BackupError("checksum", f"{name}.csv 가 manifest 체크섬과 다릅니다(손상 의심).")
        rows[name] = _parse_csv(name, raws[name], legacy)
        if len(rows[name]) != e["row_count"]:
            raise BackupError("bad_manifest", f"{name}.csv 행 수가 manifest 와 다릅니다.")
    if legacy:
        _upgrade_legacy_statements(rows)
    if rev in (LEGACY_SCHEMA_REVISION, "0015"):
        rows["account_reconciliations"] = []
    parsed = ParsedBackup(hashlib.sha256(data).hexdigest(), manifest["created_at"], rows, manifest["schema_revision"])
    check_integrity(parsed)
    return parsed



def _upgrade_legacy_statements(rows: dict[str, list[tuple]]) -> None:
    """0013 계약 파일: 명세서의 채무/출금 계좌 기준을 같은 파일의 Card 현재 값으로 채우고 이관 표시(account_basis_legacy)를 남긴다.
    과거 실제 계좌를 추정 복원하는 것이 아니다."""
    cards = {r[0]: r for r in rows["cards"]}
    ci = {c.name: i for i, c in enumerate(TABLES["cards"].cols)}
    out = []
    for r in rows["card_statements"]:
        card = cards.get(r[1])
        if card is None:
            raise BackupError("bad_reference", "card_statements.card_id 가 존재하지 않는 cards 행을 가리킵니다.")
        out.append(r + (card[ci["liability_account_id"]], card[ci["settlement_account_id"]], True))
    rows["card_statements"] = out


def _parse_manifest(raw: bytes) -> dict:
    try:
        m = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_dupes, parse_constant=_reject_const)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise BackupError("bad_manifest", "manifest.json 을 읽을 수 없습니다.") from None
    if not isinstance(m, dict) or set(m) != {"format_version", "schema_revision", "created_at", "tables"}:
        raise BackupError("bad_manifest", "manifest.json 구조가 계약과 다릅니다.")
    ver, rev = m["format_version"], m["schema_revision"]
    if not (type(ver) is int and ver == FORMAT_VERSION and isinstance(rev, str) and rev in INPUT_SCHEMA_REVISIONS):
        raise BackupError("unsupported_version", "지원하지 않는 백업 형식 버전 또는 DB 스키마 리비전입니다.")
    ca = m["created_at"]
    try:
        if not (isinstance(ca, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z", ca)):
            raise ValueError
        datetime.strptime(ca[:-1], "%Y-%m-%dT%H:%M:%S.%f")
    except ValueError:
        raise BackupError("bad_manifest", "manifest 생성 시각 형식이 올바르지 않습니다.") from None
    source_order = _source_table_order(rev)
    source_set = set(source_order)
    legacy = rev == LEGACY_SCHEMA_REVISION
    tables = m["tables"]
    if not isinstance(tables, list) or len(tables) != len(source_order):
        raise BackupError("bad_manifest", "manifest 테이블 목록이 계약과 다릅니다.")
    seen: set[str] = set()
    for e in tables:
        if not isinstance(e, dict) or set(e) != {"name", "file", "columns", "row_count", "sha256"}:
            raise BackupError("bad_manifest", "manifest 테이블 항목 구조가 계약과 다릅니다.")
        n = e["name"]
        if not isinstance(n, str) or n not in TABLES or n not in source_set or n in seen:
            raise BackupError("bad_manifest", "manifest 에 허용되지 않았거나 중복된 테이블이 있습니다.")
        seen.add(n)
        if e["file"] != f"{n}.csv" or e["columns"] != list(_spec_for(n, legacy).names):
            raise BackupError("bad_manifest", f"manifest 의 {n} 파일명/열 목록이 계약과 다릅니다.")
        if not (type(e["row_count"]) is int and e["row_count"] >= 0):
            raise BackupError("bad_manifest", f"manifest 의 {n} 행 수가 올바르지 않습니다.")
        if not (isinstance(e["sha256"], str) and re.fullmatch(r"[0-9a-f]{64}", e["sha256"])):
            raise BackupError("bad_manifest", f"manifest 의 {n} 체크섬 형식이 올바르지 않습니다.")
    return m



def _parse_csv(name: str, raw: bytes, legacy: bool = False) -> list[tuple]:
    spec = _spec_for(name, legacy)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise BackupError("bad_csv", f"{name}.csv 가 UTF-8 이 아닙니다.") from None
    if text.startswith("\ufeff"):
        raise BackupError("bad_csv", f"{name}.csv 에 BOM 이 있습니다.")
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    out: list[tuple] = []
    try:
        header = next(reader, None)
        if header != list(spec.names):
            raise BackupError("bad_csv", f"{name}.csv 헤더가 계약과 다릅니다.")
        for n, cells in enumerate(reader, start=1):
            if len(cells) != len(spec.cols):
                raise BackupError("bad_csv", f"{name}.csv {n}번째 데이터 행의 열 수가 다릅니다.")
            out.append(tuple(decode_cell(name, c, cell, n) for c, cell in zip(spec.cols, cells)))
    except csv.Error:
        raise BackupError("bad_csv", f"{name}.csv 가 올바른 CSV 가 아닙니다.") from None
    out.sort(key=lambda r: r[0])
    return out


def check_integrity(parsed: ParsedBackup) -> None:
    """고유성·CHECK·참조 검사. DB 제약이 복원 중 터지기 전에 쓰기 없이 거부한다."""
    ids: dict[str, set[int]] = {}
    for name in TABLE_ORDER:
        spec = TABLES[name]
        idx = {c.name: i for i, c in enumerate(spec.cols)}
        rows = parsed.rows[name]
        pk = [r[0] for r in rows]
        if any(v < 1 for v in pk):
            raise BackupError("bad_value", f"{name}.csv 의 id 는 1 이상이어야 합니다.")
        if len(set(pk)) != len(pk):
            raise BackupError("duplicate", f"{name}.csv 에 중복된 id 가 있습니다.")
        ids[name] = set(pk)
        for cols in spec.uniques:
            keys = [tuple(r[idx[c]] for c in cols) for r in rows]
            keys = [k for k in keys if None not in k]
            if len(set(keys)) != len(keys):
                raise BackupError("duplicate", f"{name}.csv 의 고유 키({', '.join(cols)})가 중복됩니다.")
        chk = _CHECKS.get(name)
        if chk and any(not chk[1](r[idx[chk[0]]]) for r in rows):
            raise BackupError("bad_value", f"{name}.csv 가 DB 제약 조건(CHECK)을 위반합니다.")
    for name in TABLE_ORDER:
        spec = TABLES[name]
        idx = {c.name: i for i, c in enumerate(spec.cols)}
        for col, ref_t, ref_c in spec.fks:
            if ref_c != "id":  # pragma: no cover
                raise RuntimeError("only id references are supported")
            known = ids[ref_t]
            for r in parsed.rows[name]:
                v = r[idx[col]]
                if v is not None and v not in known:
                    raise BackupError("bad_reference", f"{name}.{col} 가 존재하지 않는 {ref_t} 행을 가리킵니다.")

    _check_reconciliation_integrity(parsed)


def _check_reconciliation_integrity(parsed):
    recs = parsed.rows.get("account_reconciliations", [])
    if not recs:
        return

    fields = TABLES["account_reconciliations"].names
    rows = [dict(zip(fields, t)) for t in recs]

    account_fields = TABLES["accounts"].names
    account_rows = [dict(zip(account_fields, t)) for t in parsed.rows.get("accounts", [])]
    account_kind = {r["id"]: r["kind"] for r in account_rows}

    JS_MAX = 9007199254740991
    SUPPORTED_KINDS = {"checking", "savings", "other"}

    def is_js_int(v):
        return type(v) is int and -JS_MAX <= v <= JS_MAX

    by_id = {r["id"]: r for r in rows}

    for r in rows:
        # account kind
        ak = account_kind.get(r["account_id"])
        if ak not in SUPPORTED_KINDS:
            raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")

        # integer fields
        before = r["book_balance_before"]
        delta = r["delta"]
        if not is_js_int(before) or not is_js_int(delta):
            raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")
        after = before + delta
        if not (-JS_MAX <= after <= JS_MAX):
            raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")

        obs = r["observed_balance"]
        if obs is not None:
            if not is_js_int(obs):
                raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")

        # request_key
        rk = r["request_key"]
        if not isinstance(rk, str) or not rk.strip() or len(rk) > 100:
            raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")

        # reason
        reason = r["reason"]
        if not isinstance(reason, str) or len(reason) > 500:
            raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")

        kind = r["kind"]

        if kind in ("adjust", "reverse"):
            if not reason.strip():
                raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")

        reverses_id = r.get("reverses_id")

        if kind == "check":
            if obs is None or delta != 0 or reverses_id is not None:
                raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")
        elif kind == "adjust":
            if obs is None or delta == 0 or obs != after or reverses_id is not None:
                raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")
        elif kind == "reverse":
            if obs is not None or delta == 0 or reverses_id is None:
                raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")
            if reverses_id >= r["id"]:
                raise BackupError("bad_reference", "대조 이력 참조가 올바르지 않습니다.")
            orig = by_id.get(reverses_id)
            if orig is None:
                raise BackupError("bad_reference", "대조 이력 참조가 올바르지 않습니다.")
            if orig["account_id"] != r["account_id"] or orig["kind"] != "adjust":
                raise BackupError("bad_reference", "대조 이력 참조가 올바르지 않습니다.")
            if orig["delta"] != -delta:
                raise BackupError("bad_reference", "대조 이력 참조가 올바르지 않습니다.")
        else:
            raise BackupError("bad_value", "대조 이력이 올바르지 않습니다.")
