#!/usr/bin/env bash
# The graded gate as one command (REQ-200): the graded suite, then core compose with the pack's
# smoke test and duplication check, then the live kill -9 and two-worker drills. Ends with the
# stack down and its volume dropped. Needs Docker and RELAY_DEMO_TOKEN (from .env or the shell).
# Usage: scripts/gate-graded.sh [--skip-suite]
#   --skip-suite  skip `pnpm test:graded`, for callers that just ran the full suite (a superset).
# Behind a TLS-intercepting proxy, set RELAY_BUILD_CA_FILE to its CA bundle; images are then
# built with it as the extra_ca build secret and HTTPS_PROXY as a build arg. RELAY_NODE_IMAGE
# overrides the Dockerfiles' pinned node base (same digest from a mirror).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if [[ -z ${RELAY_DEMO_TOKEN:-} && -f .env ]]; then set -a; . ./.env; set +a; fi
: "${RELAY_DEMO_TOKEN:?set RELAY_DEMO_TOKEN (openssl rand -base64 32)}"
export RELAY_DEMO_TOKEN
skip_suite=0; [[ ${1:-} == --skip-suite ]] && skip_suite=1
# Its own compose project, so the gate never stops or wipes a developer's `relay` stack. The
# ports are the same, so with that stack running the gate fails at start instead.
export COMPOSE_PROJECT_NAME=relay-gate
# The graded gate proves graded behaviour, whatever .env or the shell says (REQ-201).
export RELAY_PROFILE=graded
summary=$(mktemp)
export RELAY_GATE_SUMMARY=$summary

results=()
failed=0
step() {
  local name=$1; shift
  # Later steps would test stale images or a half-started stack, so stop at the first failure.
  if (( failed )); then results+=("skip  $name"); return; fi
  echo "==> gate: $name"
  if "$@"; then results+=("pass  $name"); else results+=("FAIL  $name"); failed=1; fi
}
build() {
  local args=(-f "apps/$1/Dockerfile" -t "relay-$1:local")
  if [[ -n ${RELAY_BUILD_CA_FILE:-} ]]; then
    args+=(--network host --secret "id=extra_ca,src=$RELAY_BUILD_CA_FILE")
    [[ -n ${HTTPS_PROXY:-} ]] && args+=(--build-arg "HTTPS_PROXY=$HTTPS_PROXY")
  fi
  # A registry mirror of the same pinned base, for hosts that Docker Hub rate-limits.
  [[ -n ${RELAY_NODE_IMAGE:-} ]] && args+=(--build-arg "NODE_IMAGE=$RELAY_NODE_IMAGE")
  docker build -q "${args[@]}" . >/dev/null
}

# Quiet when it works; a failure prints compose's own error.
teardown() {
  local out
  if out=$(docker compose down -v 2>&1); then return 0; fi
  echo "gate: docker compose down -v failed: $out" >&2
  return 1
}
# Safety net for an early exit (set -e, a signal): the stack still goes, and a failed teardown
# turns a would-be success into exit 1, since a stack left up is not a clean gate.
torn_down=0
on_exit() {
  local rc=$?
  if (( ! torn_down )) && ! teardown; then rc=1; fi
  rm -f "$summary"
  exit "$rc"
}
trap on_exit EXIT

if (( ! skip_suite )); then step "test:graded" pnpm run --silent test:graded; fi
# Always from a fresh volume, as a grader would start; on a stale volume the gate proves nothing.
step "fresh volume" teardown
build_images() { build api && build worker; }
step "build images" build_images
step "stack, smoke and duplication check" bash scripts/verify-stack.sh --no-build
step "live drills" node scripts/gate-drills.mjs
# Never skipped: whatever failed, the stack and its volume go, and a failure here fails the gate.
torn_down=1
if teardown; then results+=("pass  drop the stack"); else results+=("FAIL  drop the stack"); failed=1; fi

echo
echo "gate:graded results"
printf '  %s\n' "${results[@]}"
cat "$summary"
if (( failed )); then echo "gate:graded FAILED"; exit 1; fi
echo "gate:graded passed"
