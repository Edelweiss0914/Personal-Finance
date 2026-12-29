#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# CI-only: starts an isolated PostgreSQL container for Finance backend tests.
# Usage: setup-postgres.sh <16|17>
# Requires: GITHUB_ACTIONS=true (guard against accidental local execution)
# ---------------------------------------------------------------------------

if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
  echo "ERROR: This script must only run inside GitHub Actions (GITHUB_ACTIONS=true)." >&2
  exit 1
fi

[[ "$#" -eq 1 ]] || { echo "ERROR: Expected exactly one PostgreSQL major version." >&2; exit 1; }
PG_VERSION="$1"
if [[ "$PG_VERSION" != "16" && "$PG_VERSION" != "17" ]]; then
  echo "ERROR: Argument must be exactly '16' or '17', got: '${PG_VERSION}'." >&2
  exit 1
fi

[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]] || { echo "ERROR: Missing CI run identity." >&2; exit 1; }

CONTAINER_NAME="finance-ci-postgres"
SOCKET_DIR="/var/lib/pgsql/hermes-finance-test/socket"
PG_PORT="55439"
PG_DB="finance_backup_test"
PG_USER="postgres"

# Refuse to start if the CI container already exists
if docker inspect "$CONTAINER_NAME" &>/dev/null; then
  echo "ERROR: Container '$CONTAINER_NAME' already exists. Refusing to start a duplicate." >&2
  exit 1
fi

echo "Creating socket directory: $SOCKET_DIR"
sudo install -d -m 0777 "$SOCKET_DIR"

echo "Starting PostgreSQL ${PG_VERSION} container..."
docker run -d \
  --name "$CONTAINER_NAME" \
  --label "io.personal-finance.ci-run=${GITHUB_RUN_ID}" \
  --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_DB="$PG_DB" \
  -e PGPORT="$PG_PORT" \
  -v "${SOCKET_DIR}:${SOCKET_DIR}" \
  "postgres:${PG_VERSION}-alpine" \
  postgres \
  -p "$PG_PORT" \
  -c "listen_addresses=" \
  -c "unix_socket_directories=${SOCKET_DIR},/var/run/postgresql"

echo "Waiting for PostgreSQL to become ready (up to 60 seconds)..."
DEADLINE=$(( $(date +%s) + 60 ))
while true; do
  if docker exec "$CONTAINER_NAME" pg_isready \
       -h "$SOCKET_DIR" \
       -p "$PG_PORT" \
       -U "$PG_USER" \
       -d "$PG_DB" &>/dev/null && \
     docker exec "$CONTAINER_NAME" sh -c 'test "$(cat /proc/1/comm)" = postgres'; then
    echo "PostgreSQL ${PG_VERSION} is ready."
    exit 0
  fi
  if (( $(date +%s) >= DEADLINE )); then
    echo "ERROR: PostgreSQL did not become ready within 60 seconds." >&2
    echo "--- Container logs (synthetic credentials only) ---" >&2
    docker logs "$CONTAINER_NAME" >&2
    exit 1
  fi
  sleep 1
done
