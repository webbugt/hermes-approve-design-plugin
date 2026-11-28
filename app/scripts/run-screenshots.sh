#!/usr/bin/env bash
# Screenshot harness: build, start the app on 127.0.0.1:3100 with a throw-away DATA_DIR,
# seed fixtures, capture viewer + dashboard at 390 px and 1280 px, stop the server.
# Usage (from app/): scripts/run-screenshots.sh <outDir>
set -euo pipefail
OUT="${1:?usage: scripts/run-screenshots.sh <outDir>}"
PORT=3100
BASE="http://127.0.0.1:${PORT}"
cd "$(dirname "$0")/.."

DATA="$(mktemp -d "${TMPDIR:-/tmp}/hadp-shots-XXXXXX")"
LOG="$DATA/server.log"
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

pnpm build
DATA_DIR="$DATA" pnpm start -p "$PORT" >"$LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "$BASE/api/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
curl -fsS "$BASE/api/health"; echo

node scripts/fixture.mjs "$BASE" "$DATA"
node scripts/capture.mjs "$BASE" "$OUT"
echo "server log: $LOG"
