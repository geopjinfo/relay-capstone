#!/usr/bin/env bash
# Keeps the repo to product files and vetted docs.
# Usage: scripts/hygiene-check.sh                 checks staged files (pre-commit)
#        scripts/hygiene-check.sh --all           checks every tracked file at HEAD
#        scripts/hygiene-check.sh --commit <sha>  checks what one commit added or changed
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
g() { git -c core.quotePath=false "$@"; }

# The commit that imported pack/; the pack must still match it.
pack_import=$(g log --diff-filter=A --format=%H -- pack/ | tail -1)

case "${1:-}" in
  --all)
    mode=all; rev=HEAD
    files=$(g ls-files)
    pack_edits=$([[ -n "$pack_import" ]] && g diff --name-only --no-renames "$pack_import" HEAD -- pack/ || true)
    ;;
  --commit)
    rev=${2:?usage: --commit <sha>}; mode=commit
    files=$(g diff-tree --no-commit-id --name-only -r --diff-filter=ACMR "$rev")
    if [[ "$(g rev-parse "$rev")" == "$pack_import" ]]; then pack_edits=""
    else pack_edits=$(g diff-tree --no-commit-id --name-only -r --no-renames --root "$rev" -- pack/); fi
    ;;
  "")
    mode=staged; rev=""
    files=$(g diff --cached --name-only --diff-filter=ACMR)
    # The pack is copied once; adding, changing, deleting or renaming into it is rejected.
    if [[ -n "$pack_import" ]]; then
      pack_edits=$(g diff --cached --name-only --no-renames -- pack/)
    else pack_edits=""; fi
    ;;
  *) echo "unknown option: $1"; exit 2 ;;
esac

fail=0
report() { echo "$1"; fail=1; }

allow=()
while IFS= read -r line; do
  [[ -z "$line" || "$line" == \#* ]] && continue
  allow+=("$line")
done < scripts/commit-allowlist.txt

# Checked before the allowlist so a local file inside apps/ is still caught.
blocked='(^|/)([^/]*session[-_]notes?[^/]*|node_modules/|dist/|build/|coverage/|\.turbo/|\.env($|\.)|[^/]*\.(log|sqlite|db|bundle|zip|tar|gz|tgz)$)'
env_example='(^|/)\.env\.example$'
# Local config hides in dotfiles, so a dot name anywhere in a path has to be one of these.
dot_ok='^\.(github|gitkeep|gitignore|gitattributes|gitleaksignore|dockerignore|prettierignore|prettierrc[^/]*|editorconfig|env\.example|npmrc|nvmrc|node-version|dependency-cruiser[^/]*)$'
# Code folders hold READMEs only; an all-caps or *instructions* Markdown file there is
# local instructions, not product docs.
code_md='^(apps|packages|examples|test|scripts)/(.*/)?([A-Z][A-Z0-9_]*(\.local)?|[^/]*instructions[^/]*)\.md$'
code_md_ok='(^|/)(README|CHANGELOG|LICENSE|CONTRIBUTING)\.md$'
# Anchored at the root (or docs/) so product folders like a console "drafts" view still pass.
blocked_root='^(docs/)?(research|drafts?|review-notes|reviews|notes|plan|prompts|case-studies)/|(^|/)prompts/|^\.github/(prompts|instructions)/'

# Process traces. Product AI terms (AiProvider, ai node, OpenAI-compatible) aren't matched.
trace='(co-authored-by:|assisted-by:|session_[A-Za-z0-9]{12,}|\bsub-?agents?\b|multi-agent review|\b(ai|coding) assistant\b|/mnt/project-files|docs-review/|\bas an ai (language )?model\b)'

# Names of specific local tools live in an untracked file, so the repo doesn't list them.
# One rule per line: `path <ERE>` (case-sensitive) or `text <ERE>` (case-insensitive);
# commit-msg-check.sh reads `msg <ERE>` lines from the same file.
local_rules=${RELAY_HYGIENE_LOCAL:-$(g rev-parse --git-common-dir)/info/hygiene-local}
local_path=(); local_text=()
if [[ -f "$local_rules" ]]; then
  while IFS= read -r line; do
    case "$line" in
      "path "*) local_path+=("${line#path }") ;;
      "text "*) local_text+=("(${line#text })") ;;
    esac
  done < "$local_rules"
elif [[ "$mode" == all ]]; then
  echo "note: no local rules at $local_rules; generic rules only"
fi
local_text_re=$(IFS='|'; echo "${local_text[*]}")

# A letter or digit before sk- is a word like Zendesk-Webhook-..., not a key.
secret='((^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|xox[bp]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)'

conflict='^(<<<<<<<|>>>>>>>)( |$)|^=======$'

# Docs that must carry the vetted marker in their first five lines.
doc_header='^<!-- doc: vetted [0-9]{4}-[0-9]{2}-[0-9]{2} -->$'

read_file() {
  case "$mode" in
    staged) g show ":$1" ;;
    *)      g show "$rev:$1" ;;
  esac
}

# Local text rules see only the lines being added, so old product lines don't block a commit;
# --all has nothing being added and skips them.
added_lines() {
  case "$mode" in
    staged) g diff --cached -U0 --no-color --no-ext-diff -- ":(literal)$1" ;;
    commit) g diff-tree -p -U0 --no-color --no-ext-diff --root "$rev" -- ":(literal)$1" ;;
  esac | awk -v nums="$added_nums" '
    /^@@/ { split($3, h, ","); n = substr(h[1], 2) + 0; hunk = 1; next }
    hunk && /^\+/ { print substr($0, 2); print n > nums; n++ }'
}

# Each blob goes to a file once: a pipe into grep -q breaks git show under pipefail, and
# here-strings past the pipe buffer can stall Git Bash.
blob=$(mktemp); added=$(mktemp); added_nums=$(mktemp)
trap 'rm -f "$blob" "$added" "$added_nums"' EXIT

while IFS= read -r f; do
  [[ -z "$f" ]] && continue

  if [[ ( "$f" =~ $blocked || "$f" =~ $blocked_root ) && ! "$f" =~ $env_example ]]; then
    report "blocked path: $f"; continue
  fi
  if [[ "$f" =~ $code_md && ! "$f" =~ $code_md_ok ]]; then report "blocked path: $f"; continue; fi
  bad_dot=""
  IFS=/ read -ra parts <<< "$f"
  for part in "${parts[@]}"; do
    if [[ "$part" == .* && ! "$part" =~ $dot_ok ]]; then bad_dot=$part; break; fi
  done
  if [[ -n "$bad_dot" ]]; then report "blocked path: $f (dot name $bad_dot)"; continue; fi
  for p in "${local_path[@]}"; do
    if [[ "$f" =~ $p ]]; then report "blocked path: $f (local rule)"; continue 2; fi
  done

  ok=0
  for p in "${allow[@]}"; do
    # shellcheck disable=SC2053  # glob match is the point
    if [[ "$f" == $p ]]; then ok=1; break; fi
  done
  (( ok )) || { report "not on scripts/commit-allowlist.txt: $f"; continue; }

  [[ "$f" == pack/* ]] && continue
  # Check what will be committed (the index or the commit), not the working copy.
  # Binary (or empty) files get path checks only.
  if ! read_file "$f" > "$blob" 2>/dev/null || ! grep -Iq . "$blob"; then continue; fi

  if grep -Eq "$secret" "$blob"; then report "possible secret in: $f"; fi
  # A resolved conflict that kept a marker line still commits cleanly; git only stops unmerged paths.
  if grep -Eq "$conflict" "$blob"; then
    report "conflict marker in: $f (line $(grep -En -m1 "$conflict" "$blob" | cut -d: -f1))"
  fi
  # The two hook scripts spell out the generic patterns, so only the local rules apply to them.
  if [[ "$f" != scripts/hygiene-check.sh && "$f" != scripts/commit-msg-check.sh ]] \
     && grep -Eiq "$trace" "$blob"; then
    report "process trace in: $f ($(grep -Ein -m1 "$trace" "$blob" | cut -c1-80))"
  fi
  if [[ -n "$local_text_re" && "$mode" != all ]]; then
    added_lines "$f" > "$added"
    if hit=$(grep -Ein -m1 "$local_text_re" "$added"); then
      hit="$(sed -n "${hit%%:*}p" "$added_nums"):${hit#*:}"
      report "local rule match in: $f (${hit:0:80})"
    fi
  fi

  # Test fixtures' and datasets' Markdown isn't documentation; every other .md outside pack/
  # and .github/ is.
  # --commit skips this: the header is checked on the final tree by --all, and
  # commits made before the rule existed would otherwise fail.
  if [[ "$mode" != commit && "$f" == *.md && "$f" != .github/* && ! "$f" =~ (^|/)(test/fixtures|data/knowledge_base)/ ]]; then
    if ! head -5 "$blob" | grep -Eq "$doc_header"; then
      report "doc without '<!-- doc: vetted YYYY-MM-DD -->' header: $f"
    fi
  fi
done <<< "$files"

while IFS= read -r f; do
  [[ -n "$f" ]] && report "pack/ is read-only, change rejected: $f"
done <<< "$pack_edits"

if (( fail )); then echo "hygiene check failed"; exit 1; fi
echo "hygiene check passed"
