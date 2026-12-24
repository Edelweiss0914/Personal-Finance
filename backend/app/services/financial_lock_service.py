"""Shared transaction-scoped lock for financial writers that decide a budget link from the
current state (direct entry, /usage, recovery, period/allocation creation).

PostgreSQL: a per-schema transaction advisory lock, taken BEFORE the first state read and
released at commit/rollback. Callers re-read rows after acquiring it. Other dialects (the
SQLite unit tests) have no concurrent writers inside one process, so this is a no-op there;
SQLite success is therefore never evidence of PostgreSQL concurrency safety.
"""
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

LOCK_TIMEOUT = "5s"


async def acquire_financial_lock(db: AsyncSession) -> None:
    bind = db.get_bind()
    if bind.dialect.name != "postgresql":
        return
    await db.execute(text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || :suffix, 0))"),
        {"suffix": "/budget-links"},
    )
