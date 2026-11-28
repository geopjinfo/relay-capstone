#!/usr/bin/env bash
# The merge gate while the repo has no remote (D-041). Runs the steps of ci.yml's
# check job on a clean checkout of HEAD, the coverage floors (D-083, D-264) included, through
# the same package.json script. ci.yml's gitleaks job isn't run here.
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
cleanup() { git -C "$repo" worktree remove --force "$tmp" >/dev/null 2>&1 || rm -rf "$tmp"; }
trap cleanup EXIT
git worktree add --quiet --detach "$tmp" HEAD
cd "$tmp"

export AI_PROVIDER=mock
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

# Before scaffolding these scripts don't exist; once defined they're required.
for s in lint typecheck build; do
  if has_script "$s"; then run "$s" pnpm run --silent "$s"
  else results+=("n/a   $s: not defined yet (scaffolding adds it)"); fi
done
# The suite runs once, under the overall coverage floor, as in ci.yml (D-264).
if has_script "test:coverage"; then run "test:coverage" pnpm run --silent test:coverage
elif has_script "test"; then run "test" pnpm run --silent test
else results+=("n/a   test: not defined yet (scaffolding adds it)"); fi

run "req:coverage" pnpm run --silent req:coverage
# The engine coverage floor (D-083, D-264); the include path is relative to the engine project root.
if has_script "coverage:engine"; then run "coverage:engine" pnpm run --silent coverage:engine; fi
run "hygiene-check --all" bash scripts/hygiene-check.sh --all
run "verify:pack" pnpm run --silent verify:pack

# The same script GitHub CI runs, so both gates check commits the same way.
run "hygiene per commit since $base" bash scripts/check-commits.sh hygiene "$base"
run "commit messages since $base" bash scripts/check-commits.sh messages "$base"

echo
echo "ci:local results for $(git log -1 --format='%h %s')"
printf '  %s\n' "${results[@]}"
if (( failed )); then echo "ci:local FAILED"; exit 1; fi
echo "ci:local passed"
