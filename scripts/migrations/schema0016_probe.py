from __future__ import annotations

import asyncio, hashlib, json, re, sys
from typing import Any

from alembic.config import Config
from alembic.script import ScriptDirectory
from alembic.runtime.environment import EnvironmentContext
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine, AsyncConnection

from app.services.backup_format import OLD_TABLE_ORDER, TABLES, AUTH_TABLE_COLUMNS

DATABASE_URL = "postgresql+asyncpg://finance@127.0.0.1:5432/finance_schema0016_rehearsal"
_phase = "initializing"
_IDENT_RE = re.compile(r'^[a-z_][a-z0-9_]{0,62}$')


class RehearsalError(Exception):
    pass


def _q(name: str) -> str:
    if not _IDENT_RE.fullmatch(name):
        raise RehearsalError(f"Identifier failed allowlist: {name!r}")
    return f'"{name}"'


async def snapshot(conn: AsyncConnection, expected_revision: str) -> dict:
    await conn.execute(text("SET LOCAL TIMEZONE TO 'UTC'"))
    if expected_revision not in ("0015", "0016"):
        raise RehearsalError("Unsupported rehearsal revision")
    schema = (await conn.execute(text("SELECT current_schema()"))).scalar_one()
    sq = _q(schema)
    rev_rows = (await conn.execute(text("SELECT version_num FROM alembic_version"))).fetchall()
    if len(rev_rows) != 1 or rev_rows[0][0] != expected_revision:
        raise RehearsalError(f"Expected singleton revision {expected_revision}, got {[r[0] for r in rev_rows]}")
    old_tables: list[str] = list(OLD_TABLE_ORDER) + sorted(AUTH_TABLE_COLUMNS)
    auth_tables: list[str] = list(AUTH_TABLE_COLUMNS.keys())
    expected = set(old_tables) | set(auth_tables) | {"alembic_version"}
    if expected_revision == "0016":
        expected.add("account_reconciliations")
    actual = {r[0] for r in await conn.execute(
        text("SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = :s"), {"s": schema}
    )}
    if actual != expected:
        raise RehearsalError(f"Table set mismatch extra={actual - expected} missing={expected - actual}")
    columns = {}
    for table, column in (await conn.execute(text(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema=:s"
    ), {"s": schema})).all():
        columns.setdefault(table, set()).add(column)
    for table in old_tables:
        expected_cols = set(TABLES[table].names) if table in TABLES else set(AUTH_TABLE_COLUMNS[table])
        if columns.get(table) != expected_cols:
            raise RehearsalError("Old table columns differ from contract")
    if expected_revision == "0016" and columns.get("account_reconciliations") != set(TABLES["account_reconciliations"].names):
        raise RehearsalError("New table columns differ from contract")
    new_table_rows = 0
    if expected_revision == "0016":
        new_table_rows = (await conn.execute(text(f'SELECT COUNT(*) FROM {sq}."account_reconciliations"'))).scalar() or 0
    tables_data: dict[str, dict] = {}
    for tbl in old_tables:
        tq = _q(tbl)
        h, count = hashlib.sha256(), 0
        async for (txt_row,) in await conn.stream(text(
            f"SELECT pg_catalog.row_to_json(r)::text FROM (SELECT * FROM {sq}.{tq} ORDER BY id) r"
        )):
            h.update(txt_row.encode("utf-8") + b"\n")
            count += 1
        tables_data[tbl] = {"count": count, "hash": h.hexdigest()}
    struct_parts: list[str] = []
    for r in await conn.execute(text("""
        SELECT c.relname, a.attname, a.attnum, pg_catalog.format_type(a.atttypid,a.atttypmod),
               a.attnotnull, pg_catalog.pg_get_expr(d.adbin,d.adrelid)
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
        LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
        WHERE n.nspname=:s AND c.relname=ANY(CAST(:t AS text[])) AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY c.relname,a.attnum
    """), {"s":schema,"t":old_tables}):
        struct_parts.append(json.dumps(list(r), default=str))
    for r in await conn.execute(text("""
        SELECT cl.relname, c.conname, pg_get_constraintdef(c.oid)
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class cl ON cl.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = cl.relnamespace
        WHERE n.nspname = :s AND cl.relname = ANY(CAST(:t AS text[]))
        ORDER BY cl.relname, c.conname
    """), {"s": schema, "t": old_tables}):
        struct_parts.append(f"C:{r[0]}.{r[1]}:{r[2]}")
    for r in await conn.execute(text("""
        SELECT t.relname, i.relname, pg_get_indexdef(i.oid)
        FROM pg_catalog.pg_index ix
        JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
        JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = :s AND t.relname = ANY(CAST(:t AS text[]))
        ORDER BY t.relname, i.relname
    """), {"s": schema, "t": old_tables}):
        struct_parts.append(f"I:{r[0]}.{r[1]}:{r[2]}")
    structure_sha256 = hashlib.sha256("\n".join(struct_parts).encode("utf-8")).hexdigest()
    bal_parts: list[str] = []
    for acc_id, opening in (await conn.execute(text(
        f'SELECT id, opening_balance FROM {sq}."accounts" ORDER BY id'
    ))).fetchall():
        ledger = (await conn.execute(text(
            f'SELECT COALESCE(SUM(signed_amount), 0) FROM {sq}."ledger_entries" WHERE account_id = :a'
        ), {"a": acc_id})).scalar()
        recon = 0
        if expected_revision == "0016":
            recon = (await conn.execute(text(
                f'SELECT COALESCE(SUM(delta), 0) FROM {sq}."account_reconciliations" WHERE account_id = :a'
            ), {"a": acc_id})).scalar() or 0
        bal_parts.append(f"{acc_id}:{int(opening) + int(ledger) + int(recon)}")
    balances_sha256 = hashlib.sha256("\n".join(bal_parts).encode("utf-8")).hexdigest()
    sequences: dict[str, Any] = {}
    for tbl in old_tables:
        seq = (await conn.execute(text("SELECT pg_get_serial_sequence(:t, 'id')"), {"t": f"{schema}.{tbl}"})).scalar()
        if seq is None:
            sequences[tbl] = None
            continue
        parts = seq.split(".")
        ss, sr = (parts[0].strip('"'), parts[1].strip('"')) if len(parts) == 2 else (schema, parts[0].strip('"'))
        sqq, srq = _q(ss), _q(sr)
        sv, ic = (await conn.execute(text(f"SELECT last_value, is_called FROM {sqq}.{srq}"))).one()
        sequences[tbl] = {"last_value": sv, "is_called": ic}
    pg_ver = int((await conn.execute(text("SELECT current_setting('server_version_num')"))).scalar())
    return {
        "revision": expected_revision,
        "tables": tables_data,
        "sequences": sequences,
        "structure_sha256": structure_sha256,
        "balances_sha256": balances_sha256,
        "old_row_count": sum(d["count"] for d in tables_data.values()),
        "new_table_rows": new_table_rows,
        "postgres_version_num": pg_ver,
    }


def compare_snapshots(before: dict, after: dict) -> None:
    if after["new_table_rows"] != 0:
        raise RehearsalError(f"New table rows must be 0, got {after['new_table_rows']}")
    for key in ("tables", "sequences", "structure_sha256", "balances_sha256"):
        if before[key] != after[key]:
            raise RehearsalError(f"Snapshot divergence on {key!r}")


def _run_alembic(sync_conn: Any, migrations_dir: str, target: str, direction: str) -> None:
    cfg = Config()
    cfg.set_main_option("script_location", migrations_dir)
    script = ScriptDirectory.from_config(cfg)
    if script.get_heads() != ["0016"]:
        raise RehearsalError(f"Expected singleton head ['0016'], got {script.get_heads()}")
    if direction == "upgrade":
        fn = lambda rev, ctx: script._upgrade_revs(target, rev)
    else:
        fn = lambda rev, ctx: script._downgrade_revs(target, rev)
    with EnvironmentContext(cfg, script, fn=fn, as_sql=False, destination_rev=target) as env:
        env.configure(connection=sync_conn, target_metadata=None)
        with env.begin_transaction():
            env.run_migrations()


async def assert_rehearsal_target(conn: AsyncConnection) -> None:
    row = (await conn.execute(text("SELECT current_database(), current_schema()"))).one()
    if row[0] != "finance_schema0016_rehearsal":
        raise RehearsalError(f"Wrong database: {row[0]}")
    if row[1] != "public":
        raise RehearsalError(f"Wrong schema: {row[1]}")


async def rehearse(conn: AsyncConnection, migrations_dir: str) -> dict:
    global _phase
    _phase = "snapshot-0015"
    async with conn.begin():
        initial = await snapshot(conn, "0015")
    for target, direction, rev_before, rev_after in [
        ("0016", "upgrade",   "0015", "0016"),
        ("0015", "downgrade", "0016", "0015"),
        ("0016", "upgrade",   "0015", "0016"),
    ]:
        async with conn.begin():
            before = await snapshot(conn, rev_before)
            compare_snapshots(initial, before)
            _phase = direction + "-" + target
            await conn.run_sync(_run_alembic, migrations_dir, target, direction)
            _phase = "validate-" + rev_after
            after = await snapshot(conn, rev_after)
            compare_snapshots(initial, after)
    return {
        "status": "rehearsal-ok",
        "from_revision": "0015",
        "to_revision": "0016",
        "roundtrip_verified": True,
        "old_tables_equal": True,
        "sequences_equal": True,
        "balances_equal": True,
        "structure_equal": True,
        "old_table_count": 23,
        "old_row_count": initial["old_row_count"],
        "new_table_rows": 0,
        "postgres_version_num": initial["postgres_version_num"],
    }


async def _main() -> None:
    global _phase
    _phase = "connect"
    migrations_dir = "/app/migrations"
    if len(sys.argv) != 1:
        print(json.dumps({"status":"failed","error_type":"UnexpectedArguments"}))
        raise SystemExit(2)
    engine = None
    try:
        engine = create_async_engine(DATABASE_URL, future=True)
        async with engine.connect() as conn:
            _phase = "target-guard"
            await assert_rehearsal_target(conn)
            await conn.rollback()
            result = await rehearse(conn, migrations_dir)
        print(json.dumps(result, indent=2))
    except RehearsalError as exc:
        print(json.dumps({"status": "failed", "stage": _phase, "error_type": "RehearsalError"}))
        sys.exit(1)
    except Exception as exc:
        print(json.dumps({"status": "failed", "stage": _phase, "error_type": type(exc).__name__}))
        sys.exit(1)
    finally:
        if engine is not None:
            await engine.dispose()


if __name__ == "__main__":
    asyncio.run(_main())
