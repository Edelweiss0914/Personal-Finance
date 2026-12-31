#!/usr/bin/env python3
"""Reject empty, failing or skipped JUnit reports before publication."""
import argparse
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

REQUIRED_PG_MODULES = (
    'test_backup_postgresql', 'test_budget_recovery_postgresql',
    'test_card_management_postgresql', 'test_ledger_reset_postgresql',
    'test_owner_auth_postgresql', 'test_reconciliation_baseline_postgresql',
    'test_schema0016_probe_postgresql', 'test_schema0016_apply_postgresql',
)


def validate_report(path, *, require_pg=False):
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as exc:
        raise ValueError('JUnit report is missing or malformed') from exc
    cases = list(root.iter('testcase'))
    if not cases:
        raise ValueError('JUnit report has no test cases')
    for suite in root.iter('testsuite'):
        for field in ('failures', 'errors', 'skipped', 'disabled'):
            raw = suite.get(field, '0')
            try:
                count = int(raw)
            except ValueError as exc:
                raise ValueError('JUnit report has invalid summary counts') from exc
            if count != 0:
                raise ValueError('JUnit report contains failed, skipped or disabled tests')
    for case in cases:
        if any(case.find(field) is not None for field in ('failure', 'error', 'skipped')):
            raise ValueError('JUnit report contains failed or skipped test cases')
        if case.get('status') in ('notrun', 'disabled', 'skipped'):
            raise ValueError('JUnit report contains unexecuted test cases')
    if require_pg:
        names = []
        for case in cases:
            for field in ('classname', 'file'):
                names.append((case.get(field) or '').replace('\\', '.').replace('/', '.'))
        missing = [module for module in REQUIRED_PG_MODULES
                   if not any(re.search(r'(?:^|\.)' + re.escape(module) + r'(?:\.|$)', name)
                              for name in names)]
        if missing:
            raise ValueError('Missing PostgreSQL test modules: ' + ', '.join(missing))
    return len(cases)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('path', type=Path)
    parser.add_argument('--require-pg', action='store_true')
    args = parser.parse_args(argv)
    try:
        count = validate_report(args.path, require_pg=args.require_pg)
    except ValueError as exc:
        print('ERROR: ' + str(exc), file=sys.stderr)
        return 1
    print(f'JUnit report verified: {count} executed tests, no failures or skips')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
