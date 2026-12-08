#!/usr/bin/env bash
# Run the whole system locally without Docker: payment provider, two API
# replicas and the UI dev server. Needs a Postgres reachable at DATABASE_URL
# (default postgresql+psycopg://postgres@localhost:54329/inventory), migrated
# and seeded (alembic upgrade head; python -m harness.data_generator).
#
#   scripts/run_local.sh          -> UI on http://localhost:5173
#
# Ports: provider 19100, api1 18101, api2 18102, UI 5173. Ctrl-C stops everything.
set -euo pipefail
cd "$(dirname "$0")/.."
LOGS=harness/out/local
mkdir -p "$LOGS"
pids=()
cleanup() { kill "${pids[@]}" 2>/dev/null || true; wait 2>/dev/null || true; }
trap cleanup EXIT INT TERM

PAYMENT_TIMEOUT_DELAY=3 .venv/bin/uvicorn harness.mock_payment_provider:app --port 19100 >"$LOGS/provider.log" 2>&1 &
pids+=($!)
for n in 1 2; do
  REPLICA_ID=api$n PAYMENT_PROVIDER_URL=http://localhost:19100 SAGA_LEASE_SECONDS=10 WORKER_INTERVAL_SECONDS=0.5 \
    .venv/bin/uvicorn app.main:app --port 1810$n >"$LOGS/api$n.log" 2>&1 &
  pids+=($!)
done
API1_URL=http://localhost:18101 API2_URL=http://localhost:18102 PAY_URL=http://localhost:19100 \
  npm --prefix frontend run dev >"$LOGS/ui.log" 2>&1 &
pids+=($!)
echo "provider :19100  api1 :18101  api2 :18102  ui http://localhost:5173  (logs in $LOGS)"
wait
