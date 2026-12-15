#!/usr/bin/env bash
# Backup PostgreSQL database inside Docker Compose project.
# Usage: ./scripts/backup.sh [backup_dir]
# Default backup_dir: ./backups
set -euo pipefail

BACKUP_DIR="${1:-./backups}"
TIMESTAMP=$(date +%Y%m%dT%H%M%S)
BACKUP_FILE="${BACKUP_DIR}/finance_${TIMESTAMP}.sql.gz"

mkdir -p "$BACKUP_DIR"

echo "[backup] Dumping database to ${BACKUP_FILE} ..."
docker compose exec -T db pg_dump -U finance finance | gzip > "$BACKUP_FILE"
echo "[backup] Done: ${BACKUP_FILE} ($(du -sh "$BACKUP_FILE" | cut -f1))"
