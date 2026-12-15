#!/usr/bin/env bash
# Restore PostgreSQL database from a backup file.
# Usage: ./scripts/restore.sh <backup_file.sql.gz>
# WARNING: This drops and recreates the finance database.
set -euo pipefail

BACKUP_FILE="${1:-}"
if [[ -z "$BACKUP_FILE" ]]; then
  echo "Usage: $0 <backup_file.sql.gz>"
  exit 1
fi

if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "Error: file not found: $BACKUP_FILE"
  exit 1
fi

echo "[restore] WARNING: This will DROP and recreate the finance database."
read -r -p "Continue? [y/N] " confirm
if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
  echo "Aborted."
  exit 0
fi

echo "[restore] Dropping existing database ..."
docker compose exec -T db psql -U finance -c "DROP DATABASE IF EXISTS finance;"
docker compose exec -T db psql -U finance -c "CREATE DATABASE finance;"

echo "[restore] Restoring from ${BACKUP_FILE} ..."
gunzip -c "$BACKUP_FILE" | docker compose exec -T db psql -U finance finance

echo "[restore] Running migrations ..."
docker compose run --rm api alembic upgrade head

echo "[restore] Done."
