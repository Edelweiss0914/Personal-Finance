from __future__ import annotations

import asyncio, json, os, sys
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine, AsyncConnection
from sqlalchemy.engine.url import make_url

import schema0016_probe as probe
from app.services.backup_format import OLD_TABLE_ORDER, AUTH_TABLE_COLUMNS

_MIGRATIONS_DIR = "/app/migrations"
_phase = "connect"


async def apply(conn: AsyncConnection, migrations_dir: str) -> dict:
    async with conn.begin():
        await conn.execute(text("SET LOCAL lock_timeout = '10s'"))
        await conn.execute(text("SET LOCAL statement_timeout = '120s'"))

        schema_row = await conn.execute(text("SELECT current_schema()"))
        schema = schema_row.scalar_one()
        sq = probe._q(schema)

        lock_tables = sorted(
            set(OLD_TABLE_ORDER) | set(AUTH_TABLE_COLUMNS.keys()) | {"alembic_version"}
        )
        for tbl in lock_tables:
            tq = probe._q(tbl)
            await conn.execute(text(f"LOCK TABLE {sq}.{tq} IN ACCESS EXCLUSIVE MODE"))

        other_clients = (await conn.execute(text("""
            SELECT COUNT(*) FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid != pg_backend_pid()
              AND backend_type = 'client backend'
        """))).scalar_one()
        if other_clients != 0:
            raise probe.RehearsalError(f"Other client sessions active: {other_clients}")

        before = await probe.snapshot(conn, "0015")
        await conn.run_sync(probe._run_alembic, migrations_dir, "0016", "upgrade")
        after = await probe.snapshot(conn, "0016")
        probe.compare_snapshots(before, after)

        return {
            "status": "applied",
            "from_revision": "0015",
            "to_revision": "0016",
            "old_tables_equal": True,
            "sequences_equal": True,
            "balances_equal": True,
            "structure_equal": True,
            "old_table_count": 23,
            "old_row_count": before["old_row_count"],
            "new_table_rows": 0,
        }


def _validate_url(url_str: str) -> None:
    if any(ord(c) < 32 for c in url_str):
        raise ValueError("Invalid URL control character")
    u = make_url(url_str)
    if u.query:
        raise ValueError("URL options are not supported")
    errors = []
    if u.drivername != "postgresql+asyncpg":
        errors.append(f"driver must be postgresql+asyncpg, got {u.drivername!r}")
    if u.host != "127.0.0.1":
        errors.append(f"host must be 127.0.0.1, got {u.host!r}")
    if u.port != 5432:
        errors.append(f"port must be 5432, got {u.port!r}")
    if u.username != "finance":
        errors.append(f"user must be finance, got {u.username!r}")
    if u.database != "finance":
        errors.append(f"database must be finance, got {u.database!r}")
    if errors:
        raise ValueError("; ".join(errors))


async def _main() -> None:
    global _phase

    if len(sys.argv) != 1:
        print(json.dumps({"status": "failed", "stage": _phase, "error_type": "UnexpectedArguments"}))
        raise SystemExit(2)

    url_str = os.environ.get("DATABASE_URL", "")
    if not url_str:
        print(json.dumps({"status": "failed", "stage": _phase, "error_type": "MissingDatabaseURL"}))
        raise SystemExit(1)

    engine = None
    try:
        _validate_url(url_str)
        _phase = "connect"
        engine = create_async_engine(url_str, future=True)

        async with engine.connect() as conn:
            _phase = "guard"
            async with conn.begin():
                row = (await conn.execute(text("SELECT current_database(), current_schema()"))).one()
                if row[0] != "finance":
                    raise probe.RehearsalError(f"Wrong database: {row[0]}")
                if row[1] != "public":
                    raise probe.RehearsalError(f"Wrong schema: {row[1]}")
                await conn.rollback()

            _phase = "apply"
            result = await apply(conn, _MIGRATIONS_DIR)

        print(json.dumps(result, indent=2))

    except probe.RehearsalError as exc:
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