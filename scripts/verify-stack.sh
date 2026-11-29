#!/usr/bin/env bash
# The pack verification a grader runs (REQ-026, REQ-089): build and start core compose, check
# both images, run the pack's smoke test, then the duplication check. CI's pack-verification
# workflow runs this same script. Needs RELAY_DEMO_TOKEN (from .env or the shell).
# Usage: scripts/verify-stack.sh [--down] [--no-build]
#   --down      stop the stack and drop its volume after
#   --no-build  use the relay-*:local images already built (scripts/gate-graded.sh builds them)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if [[ -z ${RELAY_DEMO_TOKEN:-} && -f .env ]]; then set -a; . ./.env; set +a; fi
: "${RELAY_DEMO_TOKEN:?set RELAY_DEMO_TOKEN (openssl rand -base64 32)}"
export RELAY_DEMO_TOKEN
# The pack's checks are graded checks, so the stack runs the graded profile (REQ-201).
export RELAY_PROFILE=graded
down=0; build=--build
for arg in "$@"; do
  case $arg in
    --down) down=1 ;;
    --no-build) build=--no-build ;;
    *) echo "verify-stack: unknown option $arg"; exit 2 ;;
  esac
done
if (( down )); then trap 'docker compose down -v >/dev/null 2>&1 || true' EXIT; fi

docker compose up -d "$build" --wait
bash scripts/check-image.sh relay-api:local api
bash scripts/check-image.sh relay-worker:local worker
# The duplication check groups by action and payload, so start from an empty ledger.
curl -fsS -X POST http://localhost:9210/admin/reset >/dev/null
if ! python3 pack/scripts/smoke_test.py --url http://localhost:8080 --token "$RELAY_DEMO_TOKEN"; then
  docker compose logs --no-color --tail 200 api worker migrate
  exit 1
fi
python3 pack/scripts/duplication_check.py --url http://localhost:9210
