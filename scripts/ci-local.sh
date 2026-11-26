#!/usr/bin/env bash
# The merge gate while the repo has no remote (D-041). Runs the ci.yml check
# steps on a clean checkout of HEAD, plus pack verification, a per-commit
# hygiene check and the commit-message check. ci.yml's gitleaks job isn't run here.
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
for s in lint typecheck test; do
  if has_script "$s"; then run "$s" pnpm run --silent "$s"
  else results+=("n/a   $s: not defined yet (scaffolding adds it)"); fi
done

run "req:coverage" node scripts/req-coverage.mjs
run "hygiene-check --all" bash scripts/hygiene-check.sh --all
run "verify:pack" python3 pack/scripts/validate_pack.py

revs=$(git rev-list --reverse "$base"..HEAD)

# HEAD's tree can be clean while an earlier commit added a blocked file; history
# can't be rewritten without the owner, so every commit is checked.
check_commits() {
  local bad=0 c
  for c in $revs; do
    if ! bash scripts/hygiene-check.sh --commit "$c" >/dev/null; then
      echo "commit $(git log -1 --format='%h %s' "$c") fails the hygiene check:"
      bash scripts/hygiene-check.sh --commit "$c" | sed 's/^/    /' || true; bad=1
    fi
  done
  return $bad
}

check_messages() {
  local bad=0 c msg
  msg=$(mktemp)
  for c in $revs; do
    git log -1 --format=%B "$c" > "$msg"
    if ! bash scripts/commit-msg-check.sh "$msg" >/dev/null; then
      echo "commit $(git log -1 --format='%h %s' "$c") fails the message check"; bad=1
    fi
  done
  rm -f "$msg"
  return $bad
}
run "hygiene per commit since $base ($(wc -w <<< "$revs" | tr -d ' ') commits)" check_commits
run "commit messages since $base" check_messages

echo
echo "ci:local results for $(git log -1 --format='%h %s')"
printf '  %s\n' "${results[@]}"
if (( failed )); then echo "ci:local FAILED"; exit 1; fi
echo "ci:local passed"
