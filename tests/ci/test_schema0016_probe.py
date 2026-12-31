"""Dependency-free probe guard/CLI tests. No database or network connections."""
import contextlib
from copy import deepcopy
import importlib.util
import io
import json
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]


def load_probe():
    replacements = {}
    for name in ("alembic", "alembic.config", "alembic.script", "alembic.runtime",
                 "alembic.runtime.environment", "sqlalchemy", "sqlalchemy.ext",
                 "sqlalchemy.ext.asyncio", "app", "app.services", "app.services.backup_format"):
        replacements[name] = types.ModuleType(name)
    replacements["alembic.config"].Config = mock.Mock()
    replacements["alembic.script"].ScriptDirectory = mock.Mock()
    replacements["alembic.runtime.environment"].EnvironmentContext = mock.Mock()
    replacements["sqlalchemy"].text = str
    replacements["sqlalchemy.ext.asyncio"].AsyncConnection = object
    replacements["sqlalchemy.ext.asyncio"].create_async_engine = mock.MagicMock()
    replacements["app.services.backup_format"].OLD_TABLE_ORDER = ()
    replacements["app.services.backup_format"].TABLES = {}
    replacements["app.services.backup_format"].AUTH_TABLE_COLUMNS = {}
    spec = importlib.util.spec_from_file_location("probe_guard_test", ROOT / "scripts/migrations/schema0016_probe.py")
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, replacements):
        spec.loader.exec_module(module)
    return module


class ProbeGuardTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.probe = load_probe()
        self.enterContext(mock.patch.object(sys, "argv", ["schema0016_probe.py"]))

    def connection(self, database, schema):
        result = mock.Mock()
        result.one.return_value = (database, schema)
        conn = mock.Mock()
        conn.execute = mock.AsyncMock(return_value=result)
        conn.rollback = mock.AsyncMock()
        return conn

    async def test_target_allowlist_rejects_production_test_database_and_wrong_schema(self):
        for database, schema in (("finance", "public"), ("finance_backup_test", "public"),
                                 ("finance_schema0016_rehearsal", "private_schema")):
            with self.subTest(database=database, schema=schema):
                conn = self.connection(database, schema)
                with self.assertRaises(self.probe.RehearsalError):
                    await self.probe.assert_rehearsal_target(conn)
                self.assertEqual(conn.execute.await_count, 1)
                self.assertTrue(str(conn.execute.call_args.args[0]).strip().upper().startswith("SELECT"))
        await self.probe.assert_rehearsal_target(self.connection("finance_schema0016_rehearsal", "public"))

    async def test_cli_rejects_production_before_rehearsal_and_uses_fixed_url(self):
        conn = self.connection("finance", "public")
        engine = mock.MagicMock()
        engine.connect.return_value.__aenter__ = mock.AsyncMock(return_value=conn)
        engine.connect.return_value.__aexit__ = mock.AsyncMock(return_value=False)
        engine.dispose = mock.AsyncMock()
        self.probe.create_async_engine = mock.Mock(return_value=engine)
        self.probe.rehearse = mock.AsyncMock()
        output = io.StringIO()
        with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as caught:
            await self.probe._main()
        self.assertNotEqual(caught.exception.code, 0)
        self.probe.rehearse.assert_not_awaited()
        self.assertEqual(self.probe.create_async_engine.call_args.args[0],
                         "postgresql+asyncpg://finance@127.0.0.1:5432/finance_schema0016_rehearsal")
        self.assertEqual(json.loads(output.getvalue()), {"status": "failed", "stage": "target-guard", "error_type": "RehearsalError"})
        engine.dispose.assert_awaited_once()

    async def test_cli_errors_exclude_exception_messages(self):
        for error in (self.probe.RehearsalError("SECRET-ROW-VALUE"), RuntimeError("SECRET-ROW-VALUE")):
            with self.subTest(error=type(error).__name__):
                engine = mock.MagicMock()
                engine.connect.return_value.__aenter__ = mock.AsyncMock(side_effect=error)
                engine.dispose = mock.AsyncMock()
                self.probe.create_async_engine = mock.Mock(return_value=engine)
                output = io.StringIO()
                with contextlib.redirect_stdout(output), self.assertRaises(SystemExit):
                    await self.probe._main()
                self.assertEqual(json.loads(output.getvalue()), {"status": "failed", "stage": "connect", "error_type": type(error).__name__})
                engine.dispose.assert_awaited_once()

    def test_comparison_checks_every_invariant_and_new_table_emptiness(self):
        before = dict(tables={"accounts": {"count": 1, "hash": "a"}}, sequences={"accounts": [3, True]},
                      structure_sha256="s", balances_sha256="b", new_table_rows=0, revision="0015")
        after = {**deepcopy(before), "revision": "0016"}
        self.probe.compare_snapshots(before, after)
        for field, value in (("tables", {}), ("sequences", {}), ("structure_sha256", "changed"),
                             ("balances_sha256", "changed"), ("new_table_rows", 1)):
            with self.subTest(field=field), self.assertRaises(self.probe.RehearsalError):
                self.probe.compare_snapshots(before, {**after, field: value})


