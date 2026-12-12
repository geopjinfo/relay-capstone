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
trace='(co-authored-by:|assisted-by:|session_[A-Za-z0-9]{12,}|\bsub-?agents?\b|multi-agent review|\b(ai|coding) assistant\b|/mnt/project-files|docs-review/|\bas an ai( language)? (model|assistant)\b|(^|[^a-z0-9])as an ai,)'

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

# Content rules run as one `git grep` per rule over the whole set, not a process per file
# (forks are slow on Windows). This loop keeps the path rules only: bash builtins, no forks.
passed=()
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
  passed+=("$f")
done <<< "$files"

declare -A is_passed=()
for f in "${passed[@]}"; do is_passed[$f]=1; done

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

# scan <array> <git grep flags...> -- <pattern> [files]
# Fills <array> with "line:text" of the first hit per path-checked file (or, with `files`,
# marks the files that match). Reads what will be committed (the index or the commit), not
# the working copy; -I skips binary files.
scan() {
  local -n hits=$1; shift
  local -a flags=()
  while [[ "$1" != -- ]]; do flags+=("$1"); shift; done
  local pat=$2 want=${3:-lines} path ln text status j
  local -a src=() batch=()
  case "$mode" in
    all)    src=(HEAD) ;;
    staged) src=(--cached) ;;
    commit) src=("$rev") ;;
  esac
  local i=0 n=${#passed[@]}
  while (( i < n )); do
    if [[ "$mode" == all ]]; then batch=(.); i=$n
    else
      batch=()
      for (( j = i; j < n && j < i + 200; j++ )); do batch+=(":(literal)${passed[j]}"); done
      i=$j
    fi
    status=0
    g grep -I -z "${flags[@]}" -e "$pat" "${src[@]}" -- "${batch[@]}" > "$tmp" || status=$?
    # Exit 1 is "no match"; anything else is a real failure and must not read as a pass.
    (( status <= 1 )) || { echo "git grep failed (exit $status)"; exit 2; }
    while IFS= read -r -d '' path; do
      [[ -n "$rev" ]] && path=${path#"$rev:"}
      if [[ "$want" == files ]]; then
        [[ -n "${is_passed[$path]:-}" ]] && hits[$path]=1
        continue
      fi
      IFS= read -r -d '' ln
      IFS= read -r text || true
      [[ -n "${is_passed[$path]:-}" && -z "${hits[$path]:-}" ]] && hits[$path]="$ln:$text"
    done < "$tmp"
  done
  return 0 # the loops above end on a failed test, which set -e would take for an error
}

declare -A texty=() secret_hit=() conflict_hit=() trace_hit=() local_hit=() header_hit=()
# Empty and binary files get path checks only.
scan texty -l -E -- . files
scan secret_hit -n -E -- "$secret"
scan conflict_hit -n -E -- "$conflict"
scan trace_hit -n -E -i -- "$trace"
# Local text rules see only the lines being added, so old product lines don't block a commit;
# --all has nothing being added and skips them. The whole-file scan only picks which files to diff.
if [[ -n "$local_text_re" && "$mode" != all ]]; then
  declare -A local_any=()
  scan local_any -l -E -i -- "$local_text_re" files
  added=$(mktemp); added_nums=$(mktemp)
  trap 'rm -f "$tmp" "$added" "$added_nums"' EXIT
  for f in "${!local_any[@]}"; do
    case "$mode" in
      staged) g diff --cached -U0 --no-color --no-ext-diff -- ":(literal)$f" ;;
      commit) g diff-tree -p -U0 --no-color --no-ext-diff --root "$rev" -- ":(literal)$f" ;;
    esac | awk -v nums="$added_nums" '
      /^@@/ { split($3, h, ","); n = substr(h[1], 2) + 0; hunk = 1; next }
      hunk && /^\+/ { print substr($0, 2); print n > nums; n++ }' > "$added"
    if hit=$(grep -Ein -m1 "$local_text_re" "$added"); then
      local_hit[$f]="$(sed -n "${hit%%:*}p" "$added_nums"):${hit#*:}"
    fi
  done
fi
# --commit skips the header: it is checked on the final tree by --all, and
# commits made before the rule existed would otherwise fail.
if [[ "$mode" != commit ]]; then scan header_hit -n -E -- "$doc_header"; fi

for f in "${passed[@]}"; do
  [[ -n "${texty[$f]:-}" ]] || continue

  if [[ -n "${secret_hit[$f]:-}" ]]; then report "possible secret in: $f"; fi
  # A resolved conflict that kept a marker line still commits cleanly; git only stops unmerged paths.
  if [[ -n "${conflict_hit[$f]:-}" ]]; then
    report "conflict marker in: $f (line ${conflict_hit[$f]%%:*})"
  fi
  # The two hook scripts spell out the generic patterns, so only the local rules apply to them.
  if [[ "$f" != scripts/hygiene-check.sh && "$f" != scripts/commit-msg-check.sh \
        && -n "${trace_hit[$f]:-}" ]]; then
    report "process trace in: $f (${trace_hit[$f]:0:80})"
  fi
  if [[ -n "${local_hit[$f]:-}" ]]; then
    report "local rule match in: $f (${local_hit[$f]:0:80})"
  fi

  # Test fixtures' and datasets' Markdown isn't documentation; every other .md outside pack/
  # and .github/ is.
  if [[ "$mode" != commit && "$f" == *.md && "$f" != .github/* && ! "$f" =~ (^|/)(test/fixtures|data/knowledge_base)/ ]]; then
    h=${header_hit[$f]:-}
    if [[ -z "$h" || "${h%%:*}" -gt 5 ]]; then
      report "doc without '<!-- doc: vetted YYYY-MM-DD -->' header: $f"
    fi
  fi
done

while IFS= read -r f; do
  [[ -n "$f" ]] && report "pack/ is read-only, change rejected: $f"
done <<< "$pack_edits"

if (( fail )); then echo "hygiene check failed"; exit 1; fi
echo "hygiene check passed"
