#!/usr/bin/env bash
# commit-msg hook: rejects trailers, footers and links that don't belong in this repo.
# Tool names come from the untracked local rules file (`msg <ERE>` lines, see hygiene-check.sh).
set -euo pipefail
# Drop the `git commit -v` diff below the scissors line, then comment lines.
msg=$(sed '/^# -* >8 -*$/,$d' "$1" | git stripspace --strip-comments)
generic='^[[:space:]]*(co-authored-by:|assisted-by:|signed-off-by: .*(bot|assistant))|generated (with|by) (an? )?(ai|assistant|model)\b|🤖|session_[A-Za-z0-9]{12,}'
if grep -Eiq "$generic" <<< "$msg"; then
  echo "commit message has a co-author trailer, a generated footer or a session link; remove it"
  exit 1
fi
rules=${RELAY_HYGIENE_LOCAL:-$(git rev-parse --git-common-dir 2>/dev/null)/info/hygiene-local}
if [[ -f "$rules" ]]; then
  while IFS= read -r line; do
    [[ "$line" == "msg "* ]] || continue
    if grep -Eiq "${line#msg }" <<< "$msg"; then
      echo "commit message matches a local rule; remove the tool reference"
      exit 1
    fi
  done < "$rules"
fi
