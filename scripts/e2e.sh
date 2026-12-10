#!/usr/bin/env bash
# End-to-end tests with real ClickHouse client libraries (JS, Python, Go). Read-only.
# FAKEHOUSE_URL set: test that server. Unset: start `wrangler dev` on :8787 and stop exactly that process.
# Suites whose toolchain is missing are skipped locally; with CI=true a missing toolchain is an error.
set -uo pipefail
cd "$(dirname "$0")/.."

# A developer shell may point at a real server; the e2e suites must never see it.
export CLICKHOUSE_HOST= CLICKHOUSE_USER= CLICKHOUSE_PASSWORD=

WRANGLER_PID=""
cleanup() {
  if [ -n "$WRANGLER_PID" ]; then
    # wrangler runs as its own session leader (setsid), so its group id is its pid.
    kill -TERM -- "-$WRANGLER_PID" 2>/dev/null || kill -TERM "$WRANGLER_PID" 2>/dev/null
    sleep 1
    kill -KILL -- "-$WRANGLER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [ -z "${FAKEHOUSE_URL:-}" ]; then
  LOG="${TMPDIR:-/tmp}/fakehouse-e2e-wrangler.$$.log"
  setsid pnpm exec wrangler dev --port 8787 --ip 127.0.0.1 >"$LOG" 2>&1 &
  WRANGLER_PID=$!
  export FAKEHOUSE_URL=http://127.0.0.1:8787
fi

for _ in $(seq 1 90); do
  [ "$(curl -fsS -m 2 "$FAKEHOUSE_URL/ping" 2>/dev/null)" = "Ok." ] && ready=1 && break
  sleep 1
done
if [ -z "${ready:-}" ]; then
  echo "fakehouse did not answer /ping at $FAKEHOUSE_URL" >&2
  [ -n "$WRANGLER_PID" ] && tail -n 30 "$LOG" >&2
  exit 1
fi
echo "e2e target: $FAKEHOUSE_URL"

failed=0
skip_or_fail() {
  if [ "${CI:-}" = "true" ]; then echo "$1 missing in CI" >&2; failed=1; else echo "skip: $1 not installed"; fi
}

echo "== JS (@clickhouse/client)"
if command -v bun >/dev/null; then bun test test/e2e/js.test.ts || failed=1; else skip_or_fail bun; fi

echo "== Python (clickhouse-connect)"
PY="${E2E_PYTHON:-python3}"
if "$PY" -c "import clickhouse_connect, pytest, pandas" 2>/dev/null; then
  "$PY" -m pytest -q test/e2e/python || failed=1
else
  skip_or_fail "python3 with test/e2e/python/requirements.txt"
fi

echo "== Go (clickhouse-go)"
if command -v go >/dev/null; then (cd test/e2e/go && go test -count=1 ./...) || failed=1; else skip_or_fail go; fi

exit $failed
