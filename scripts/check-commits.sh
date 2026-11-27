#!/usr/bin/env bash
# Checks every commit in base..HEAD. Shared by pnpm ci:local and GitHub CI (D-041).
# HEAD's tree can be clean while an earlier commit added a blocked file, and history
# can't be rewritten without the owner, so each commit is checked on its own.
# Usage: scripts/check-commits.sh hygiene|messages <base>
set -euo pipefail
mode=${1:?usage: check-commits.sh hygiene|messages <base>}
base=${2:?usage: check-commits.sh hygiene|messages <base>}
cd "$(git rev-parse --show-toplevel)"
if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
  echo "check-commits: base '$base' isn't a commit here"; exit 2
fi

revs=$(git rev-list --reverse "$base"..HEAD)
echo "checking $(wc -w <<< "$revs" | tr -d ' ') commits since $base ($mode)"
bad=0
case "$mode" in
  hygiene)
    for c in $revs; do
      if ! out=$(bash scripts/hygiene-check.sh --commit "$c"); then
        echo "commit $(git log -1 --format='%h %s' "$c") fails the hygiene check:"
        sed 's/^/    /' <<< "$out"; bad=1
      fi
    done
    ;;
  messages)
    msg=$(mktemp)
    trap 'rm -f "$msg"' EXIT
    for c in $revs; do
      git log -1 --format=%B "$c" > "$msg"
      if ! bash scripts/commit-msg-check.sh "$msg" >/dev/null; then
        echo "commit $(git log -1 --format='%h %s' "$c") fails the message check"; bad=1
      fi
    done
    ;;
  *) echo "unknown mode: $mode"; exit 2 ;;
esac
exit $bad
