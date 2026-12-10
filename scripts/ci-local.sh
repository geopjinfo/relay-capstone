#!/usr/bin/env bash
# The merge gate (D-041). Runs the steps of ci.yml's check job on a clean checkout of HEAD, the
# coverage floors (D-083, D-264) included, through the same package.json script, then the graded
# gate (REQ-200), which needs Docker. ci.yml's gitleaks job isn't run here.
# Usage: scripts/ci-local.sh [base-branch]   (default base: main)
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
base=${1:-main}
cd "$repo"
if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
  echo "ci:local: base '$base' isn't a commit here; pass the branch this one starts from"; exit 2
fi

# A clean checkout, so uncommitted or untracked files can't make the gate pass.
tmp=$(mktemp -d)
# After the run, give back the disk Docker and pnpm hold for nothing (D-298): stopped containers,
# dangling images, unused volumes, build cache older than a day and unreferenced store packages.
# Running containers and tagged images (Postgres, node) stay. RELAY_CI_PRUNE=0 keeps it all.
prune() {
  [[ ${RELAY_CI_PRUNE:-1} == 0 ]] && return 0
  if docker info >/dev/null 2>&1; then
    docker container prune -f >/dev/null 2>&1 || true
    docker image prune -f >/dev/null 2>&1 || true
    docker volume prune -f >/dev/null 2>&1 || true
    docker builder prune -f --filter until=24h >/dev/null 2>&1 || true
    # Age alone let a busy day's cache reach 61 GB and fill the disk (D-293): cap it by size too.
    docker builder prune -f --max-used-space "${RELAY_CI_BUILD_CACHE_MAX:-10gb}" >/dev/null 2>&1 || true
  fi
  pnpm store prune >/dev/null 2>&1 || true
}
cleanup() {
  git -C "$repo" worktree remove --force "$tmp" >/dev/null 2>&1 || rm -rf "$tmp"
  prune
}
trap cleanup EXIT
git worktree add --quiet --detach "$tmp" HEAD
cd "$tmp"

export AI_PROVIDER=mock
# Every v3 change is checked in single mode, the graded and default mode (REQ-702).
export RELAY_TENANCY=single
export DATABASE_URL=${DATABASE_URL:-postgres://relay:relay@localhost:5432/relay}

results=()
failed=0
run() {
  local name=$1; shift
  echo "==> $name"
  if "$@"; then results+=("pass  $name"); else results+=("FAIL  $name"); failed=1; fi
}
has_script() { node -e "process.exit(require('./package.json').scripts?.['$1'] ? 0 : 1)"; }

if [[ -f pnpm-lock.yaml ]]; then
  run "install --frozen-lockfile" pnpm install --frozen-lockfile
elif grep -q '"dependencies"\|"devDependencies"' package.json; then
  # Dependencies without a lockfile would install unpinned versions.
  results+=("FAIL  install: package.json has dependencies but no pnpm-lock.yaml"); failed=1
else
  results+=("n/a   install: no dependencies yet")
fi

# Known high or critical advisories in what the images ship fail the gate (REQ-276, ASVS 15.2.1).
# Moderate and low ones are reported, not fatal. Needs the registry, as install does.
if has_script "audit:prod"; then run "audit:prod" pnpm run --silent audit:prod; fi

# Before scaffolding these scripts don't exist; once defined they're required. The suite
# runs once, under the overall coverage floor, as in ci.yml (D-264).
for s in lint typecheck build test:coverage; do
  if has_script "$s"; then run "$s" pnpm run --silent "$s"
  else results+=("n/a   $s: not defined yet (scaffolding adds it)"); fi
done

# Real-browser tests (REQ-203b, D-281): the console in Chromium under the api's CSP, as in
# ci.yml. Needs a build, so it runs after the loop above.
run "test:browser" pnpm run --silent test:browser

# --strict: a Must Have with no test fails the gate instead of only being reported (REQ-205).
run "req:coverage --strict" pnpm run --silent req:coverage --strict
# The graded gate on every PR (REQ-200): core compose, smoke, live kill -9 and two workers. The
# suite above is a superset of test:graded, so it isn't run twice. Local only, not in ci.yml (D-270).
export RELAY_DEMO_TOKEN=${RELAY_DEMO_TOKEN:-$(openssl rand -base64 32)}
run "gate:graded --skip-suite" bash scripts/gate-graded.sh --skip-suite
# Known vulnerabilities in the images the gate just built (REQ-271).
run "scan:images" bash scripts/scan-images.sh
# The engine coverage floor (D-083, D-264); the include path is relative to the engine project root.
if has_script "coverage:engine"; then run "coverage:engine" pnpm run --silent coverage:engine; fi
run "hygiene-check --all" bash scripts/hygiene-check.sh --all
# Traceability, CHANGELOG, internal links and README limitations (REQ-577). Called as node, not
# `pnpm run`, because ci.yml doesn't run it (no new Actions step) and the parity test compares
# the two lists of pnpm scripts.
run "docs:check since $base" node scripts/docs-check.mjs --base "$base"
run "verify:pack" pnpm run --silent verify:pack

# The same script GitHub CI runs, so both gates check commits the same way.
run "hygiene per commit since $base" bash scripts/check-commits.sh hygiene "$base"
run "commit messages since $base" bash scripts/check-commits.sh messages "$base"

echo
echo "ci:local results for $(git log -1 --format='%h %s')"
printf '  %s\n' "${results[@]}"
if (( failed )); then echo "ci:local FAILED"; exit 1; fi
echo "ci:local passed"
