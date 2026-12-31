"""Dependency-free migration CLI boundaries; no database connections."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import types
import unittest
from unittest import mock
from urllib.parse import urlsplit, unquote, parse_qs

ROOT = Path(__file__).resolve().parents[2]
VALID_URL = "postgresql+asyncpg://finance:synthetic-password@127.0.0.1:5432/finance"


def fake_make_url(value):
    parsed = urlsplit(value)
    return types.SimpleNamespace(drivername=parsed.scheme, host=parsed.hostname,
                                 port=parsed.port, username=unquote(parsed.username or ""),
                                 database=parsed.path.removeprefix("/"), query=parse_qs(parsed.query))


def load_driver():
    names = ("sqlalchemy", "sqlalchemy.ext", "sqlalchemy.ext.asyncio", "sqlalchemy.engine",
             "sqlalchemy.engine.url", "schema0016_probe", "app", "app.services", "app.services.backup_format")
    replacements = {name: types.ModuleType(name) for name in names}
    replacements["sqlalchemy"].text = str
    replacements["sqlalchemy.ext.asyncio"].AsyncConnection = object
    replacements["sqlalchemy.ext.asyncio"].create_async_engine = mock.Mock()
    replacements["sqlalchemy.engine.url"].make_url = fake_make_url
    replacements["schema0016_probe"].RehearsalError = type("RehearsalError", (Exception,), {})
    replacements["app.services.backup_format"].OLD_TABLE_ORDER = ()
    replacements["app.services.backup_format"].AUTH_TABLE_COLUMNS = {}
    spec = importlib.util.spec_from_file_location("schema0016_apply_cli_test", ROOT / "scripts/migrations/schema0016_apply.py")
    driver = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, replacements):
        spec.loader.exec_module(driver)
    return driver


class ApplyCliTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.driver = load_driver()
        self.enterContext(mock.patch.object(sys, "argv", ["schema0016_apply.py"]))
        self.enterContext(mock.patch.dict(self.driver.os.environ, {"DATABASE_URL": VALID_URL}, clear=True))
        self.driver.apply = mock.AsyncMock(return_value={"status": "applied"})

    def connection(self, database="finance", schema="public"):
        result = mock.Mock()
        result.one.return_value = (database, schema)
        conn = mock.MagicMock()
        conn.execute = mock.AsyncMock(return_value=result)
        conn.rollback = mock.AsyncMock()
        conn.begin.return_value.__aenter__ = mock.AsyncMock(return_value=conn)
        conn.begin.return_value.__aexit__ = mock.AsyncMock(return_value=False)
        engine = mock.MagicMock()
        engine.connect.return_value.__aenter__ = mock.AsyncMock(return_value=conn)
        engine.connect.return_value.__aexit__ = mock.AsyncMock(return_value=False)
        engine.dispose = mock.AsyncMock()
        self.driver.create_async_engine = mock.Mock(return_value=engine)
        return conn, engine

    async def run_failed(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as caught:
            await self.driver._main()
        self.assertNotEqual(caught.exception.code, 0)
        result = json.loads(output.getvalue())
        self.assertEqual(result["status"], "failed")
        self.assertNotIn("synthetic-password", output.getvalue())
        return result

    async def test_wrong_connection_target_is_rejected_before_connecting(self):
        urls = (
            VALID_URL.replace("postgresql+asyncpg", "postgresql"),
            VALID_URL.replace("127.0.0.1", "db"),
            VALID_URL.replace(":5432", ":55439"),
            VALID_URL.replace("finance:synthetic", "other:synthetic"),
            VALID_URL + "_backup_test",
            VALID_URL + "?host=remote-host",
            VALID_URL + "\n",
        )
        for value in urls:
            with self.subTest(url=value), mock.patch.dict(self.driver.os.environ, {"DATABASE_URL": value}):
                self.driver.create_async_engine.reset_mock()
                await self.run_failed()
                self.driver.create_async_engine.assert_not_called()
                self.driver.apply.assert_not_awaited()

    async def test_server_database_and_schema_guard_precedes_apply(self):
        for database, schema in (("finance_backup_test", "public"), ("finance", "private")):
            with self.subTest(database=database, schema=schema):
                conn, engine = self.connection(database, schema)
                result = await self.run_failed()
                self.assertEqual(result, {"status": "failed", "stage": "guard", "error_type": "RehearsalError"})
                self.driver.apply.assert_not_awaited()
                self.assertEqual(conn.execute.await_count, 1)
                self.assertTrue(conn.execute.call_args.args[0].startswith("SELECT"))
                engine.dispose.assert_awaited_once()

    async def test_success_uses_fixed_migrations_and_clears_guard_transaction(self):
        conn, engine = self.connection()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            await self.driver._main()
        conn.rollback.assert_awaited_once()
        self.driver.apply.assert_awaited_once_with(conn, "/app/migrations")
        self.assertEqual(json.loads(output.getvalue()), {"status": "applied"})
        engine.dispose.assert_awaited_once()

    async def test_failure_hides_database_error_details(self):
        conn, engine = self.connection()
        self.driver.apply.side_effect = RuntimeError("SECRET-ROW-VALUE synthetic-password")
        result = await self.run_failed()
        self.assertEqual(result, {"status": "failed", "stage": "apply", "error_type": "RuntimeError"})
        self.assertNotIn("SECRET-ROW-VALUE", json.dumps(result))
        engine.dispose.assert_awaited_once()

    async def test_missing_url_and_arguments_do_not_connect(self):
        with mock.patch.dict(self.driver.os.environ, {}, clear=True):
            result = await self.run_failed()
            self.assertEqual(result["error_type"], "MissingDatabaseURL")
        with mock.patch.object(sys, "argv", ["schema0016_apply.py", "unexpected"]):
            result = await self.run_failed()
            self.assertEqual(result["error_type"], "UnexpectedArguments")
        self.driver.create_async_engine.assert_not_called()
        self.driver.apply.assert_not_awaited()