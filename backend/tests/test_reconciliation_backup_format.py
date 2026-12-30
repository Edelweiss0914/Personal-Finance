"""0016 history integrity and immutable old-writer compatibility fixtures."""
from pathlib import Path

import pytest

from app.services import backup_format as bf
from tests.test_backup_format import NOW, _expect, _files, _fix_manifest, _zip, sample_rows

SAFE = 2**53 - 1
FIELDS = ("id", "account_id", "kind", "observed_balance", "book_balance_before", "delta",
          "reason", "request_key", "reverses_id", "created_at")


def history(**changes):
    row = dict(zip(FIELDS, (7, 1, "adjust", 150, 100, 50, "bank statement", "request-7", None, NOW)))
    row.update(changes)
    return tuple(row[n] for n in FIELDS)


def archive(records, *, archived=False):
    rows = sample_rows()
    rows["account_reconciliations"] = records
    if archived:
        a = list(rows["accounts"][0])
        a[5] = False
        rows["accounts"][0] = tuple(a)
    return bf.build_backup_zip(rows, NOW)


def test_exact_history_columns_and_archive_contract():
    assert bf.TABLES["account_reconciliations"].names == FIELDS
    data = archive([history()])
    files = _files(data)
    assert len(files) == 22 and "account_reconciliations.csv" in files
    assert bf.read_backup(data).rows["account_reconciliations"] == [history()]


@pytest.mark.parametrize("revision", ["0013", "0015"])
def test_golden_old_writer_zip_normalizes_empty_histories(revision):
    path = Path(__file__).parent / "fixtures" / f"reconciliation-baseline-source-{revision}.zip"
    raw = path.read_bytes()
    assert len(_files(raw)) == 21 and "account_reconciliations.csv" not in _files(raw)
    parsed = bf.read_backup(raw)
    assert parsed.source_revision == revision
    assert parsed.rows["account_reconciliations"] == []
    assert parsed.counts["account_reconciliations"] == 0
    assert set(parsed.rows) == set(bf.TABLE_ORDER)
    assert parsed.rows["accounts"] == sample_rows()["accounts"]
    assert parsed.rows["card_statements"][0][-1] is (revision == "0013")


@pytest.mark.parametrize("revision", ["0013", "0015"])
def test_old_revision_rejects_extra_history_member(revision):
    path = Path(__file__).parent / "fixtures" / f"reconciliation-baseline-source-{revision}.zip"
    files = _files(path.read_bytes())
    files["account_reconciliations.csv"] = _files(archive([]))["account_reconciliations.csv"]
    _expect(_zip(files), "bad_zip")


def test_current_revision_requires_even_empty_history_file():
    files = _files(archive([]))
    del files["account_reconciliations.csv"]
    _expect(_zip(files), "bad_zip")


def test_legacy_writer_refuses_to_discard_history():
    rows = sample_rows()
    rows["account_reconciliations"] = [history()]
    with pytest.raises(bf.BackupError):
        bf.build_backup_zip(rows, NOW, legacy_contract=True)


@pytest.mark.parametrize("changes", [
    {"kind": "unknown"}, {"kind": "check", "delta": 1},
    {"kind": "check", "delta": 0, "observed_balance": None},
    {"kind": "check", "delta": 0, "reverses_id": 7},
    {"observed_balance": None}, {"observed_balance": 100, "delta": 0},
    {"delta": 49}, {"reverses_id": 7}, {"reason": "   "},
    {"observed_balance": SAFE + 1, "book_balance_before": SAFE, "delta": 1},
    {"observed_balance": -SAFE - 1, "book_balance_before": -SAFE, "delta": -1},
    {"observed_balance": 0, "book_balance_before": SAFE + 1, "delta": -SAFE - 1},
    {"kind": "reverse", "observed_balance": None, "delta": -50, "reverses_id": None},
])
def test_invalid_kind_shapes_and_safe_integer_bounds(changes):
    _expect(archive([history(**changes)]), "bad_value")


@pytest.mark.parametrize("amount", [-SAFE, 0, SAFE])
def test_check_allows_safe_extremes_and_nonmatching_observed_balance(amount):
    row = history(kind="check", observed_balance=amount, book_balance_before=0, delta=0, reason="")
    assert bf.read_backup(archive([row])).rows["account_reconciliations"] == [row]


def test_archived_noncard_history_and_reverse_roundtrip_sorted_by_id():
    reverse = history(id=12, kind="reverse", observed_balance=None, book_balance_before=120,
                      delta=-50, reverses_id=7, request_key="reverse-12")
    assert bf.read_backup(archive([reverse, history()], archived=True)).rows["account_reconciliations"] == [history(), reverse]


@pytest.mark.parametrize("target,reverse", [
    (history(), history(id=12, kind="reverse", observed_balance=None, delta=-49, reverses_id=7, request_key="r")),
    (history(kind="check", delta=0), history(id=12, kind="reverse", observed_balance=None, delta=-50, reverses_id=7, request_key="r")),
    (history(), history(id=7, kind="reverse", observed_balance=None, delta=-50, reverses_id=7, request_key="r")),
    (history(id=20), history(id=12, kind="reverse", observed_balance=None, delta=-50, reverses_id=20, request_key="r")),
    (history(), history(id=12, kind="reverse", observed_balance=None, book_balance_before=-SAFE,
                        delta=-50, reverses_id=7, request_key="r")),
])
def test_invalid_reverse_relationships(target, reverse):
    with pytest.raises(bf.BackupError):
        bf.read_backup(archive([target, reverse]))


def test_card_history_and_missing_account_are_rejected():
    for account_id in (3, 999):
        with pytest.raises(bf.BackupError):
            bf.read_backup(archive([history(account_id=account_id)]))


def test_cross_account_reverse_is_rejected():
    rows = sample_rows()
    account = list(rows["accounts"][0]); account[0] = 4; account[1] = "other account"
    rows["accounts"].append(tuple(account))
    rows["account_reconciliations"] = [history(), history(id=12, account_id=4, kind="reverse",
        observed_balance=None, delta=-50, reverses_id=7, request_key="r")]
    with pytest.raises(bf.BackupError):
        bf.read_backup(bf.build_backup_zip(rows, NOW))


def test_duplicate_request_keys_and_duplicate_reversals_are_rejected():
    _expect(archive([history(), history(id=8)]), "duplicate")
    reverse = history(id=12, kind="reverse", observed_balance=None, delta=-50, reverses_id=7, request_key="r")
    duplicate = list(reverse); duplicate[0] = 13; duplicate[7] = "another-key"
    _expect(archive([history(), reverse, tuple(duplicate)]), "duplicate")


@pytest.mark.parametrize("value", ["true", "1.5", "s:50", "050"])
def test_csv_reconciliation_amounts_are_strict_integers(value):
    files = _files(archive([history()]))
    files["account_reconciliations.csv"] = files["account_reconciliations.csv"].replace(b",150,100,50,", f",150,100,{value},".encode())
    _expect(_zip(_fix_manifest(files)), "bad_value")


@pytest.mark.parametrize("target_id", [7, 99])
def test_reverse_cannot_reference_itself_or_missing_row(target_id):
    reverse = history(kind="reverse", observed_balance=None, delta=-50, reverses_id=target_id)
    with pytest.raises(bf.BackupError):
        bf.read_backup(archive([reverse]))


def test_reverse_cannot_reverse_another_reverse():
    first = history(id=12, kind="reverse", observed_balance=None, delta=-50, reverses_id=7, request_key="r1")
    second = history(id=15, kind="reverse", observed_balance=None, delta=50, reverses_id=12, request_key="r2")
    with pytest.raises(bf.BackupError):
        bf.read_backup(archive([history(), first, second]))


def test_delta_outside_safe_range_is_rejected_even_when_snapshots_are_safe():
    row = history(observed_balance=SAFE, book_balance_before=-SAFE, delta=2 * SAFE)
    _expect(archive([row]), "bad_value")
