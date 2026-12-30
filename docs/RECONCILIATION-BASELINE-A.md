# Reconciliation baseline A (schema0016)

This is the read-compatible baseline for a later reconciliation feature, not the adjustment-write release. It must not be deployed onto an unchanged0015 database. API startup requires the sole Alembic head0016; importing the application does not migrate or connect automatically.

## Included

- One new `account_reconciliations` table and an additive0015→0016 migration. Existing account/transaction/ledger rows are not rewritten.
- Balance = opening balance + ledger sum + reconciliation delta sum, read in one SQL statement without multiplicative joins.
- Account responses add `reconciliation_adjustment_total` and `has_reconciliation_adjustments`. The UI displays the total without adding it again; opening balance editing is blocked after adjustment history, including zero-net reversed history.
- GET `/api/v1/accounts/{id}/reconciliations`: newest IDs first, limit1..200(default50), optional before_id and request_key. Archived accounts can be read.
- Existing account changes use the shared financial lock and re-read cached objects. Opening balance changes are rejected after adjust/reverse history; kind changes after any history. Other settings and no-op values remain supported.
- Backup/reset confirmation screens include reconciliation row counts and deletion notices.
- Backup/export/reset understand all reconciliation fields. Restores validate reversal account/kind/sign/order, safe integer ranges, duplicates and supported account kinds while preserving archived history.

No reconciliation preview/create/reverse POST, PATCH or DELETE API or adjustment-writing UI is included. Synthetic tests insert fixture rows directly to prove this baseline can read data that the later B version will create.

## Backup compatibility

| Input ZIP contract | Target DB0016 |
|---|---|
|0013|Existing statement-basis normalization + empty reconciliation table|
|0015|Original financial rows + empty reconciliation table|
|0016|Exact21CSV + manifest, including reconciliation CSV even when empty|

Production export always uses0016; runtime export/restore/reset reject old target DB heads. The retained `legacy_contract=True` serializer is a synthetic-fixture aid and refuses nonempty reconciliation history. It is not an API option to discard history.

Only empty financial DBs may be restored. Restore/reset acquire the shared financial lock before schema inspection/table locks; restore inserts non-reverse history before reverse history in the same transaction. Reset includes the new table and preserves auth tables/head. Existing signatures, size limits and unexpected-file/column rejection remain.

Golden0013/0015 ZIP fixtures under `backend/tests/fixtures` contain only fixed synthetic test values from pre-change code.

## Migration and recovery boundary

Downgrade acquires a PostgreSQL exclusive table lock before checking emptiness and refuses if any history exists, including a zero-delta check. This prevents a concurrent insert between the check and DROP.

Deployment requires the separately reviewed administrator0015→0016 transition, pre-migration backup and isolated restore rehearsal. Keep database/container/volume identity. Establish this compatible A image before deploying write-capable B, so automatic rollback can still read adjustments. Do not point an old0015 image at populated0016 history or loosen the current release gate's same-schema check.

This implementation does not run a production migration, restore, reset or deploy, and does not add general SSH/admin permissions. Existing structure checks validate supported revisions/columns/allowed objects and preview-to-execution consistency; they are not a canonical attestation of arbitrary administrator DDL changes.

## Verification

Tests cover old-row preservation, exact balances, read-only routes, guards, ZIP legacy roundtrips, self-FK/sequence restoration, reset/auth preservation, real migration/downgrade and concurrent locks. PostgreSQL tests use only the guarded synthetic database/socket from the CI workflow. Passing SQLite tests is not a replacement for PG16/17 execution.
