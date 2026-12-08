#!/usr/bin/env bash
# Lint in one ESLint process per workspace (D-1708). Type-aware rules load a TypeScript program
# for every tsconfig they touch, so one process over the whole repo outgrew a 6 GiB heap; each
# workspace alone peaks near half that. A new apps/ or packages/ folder is picked up on its own.
set -euo pipefail
cd "$(dirname "$0")/.."

targets=()
for dir in apps/*/ packages/*/; do targets+=("${dir%/}"); done
targets+=(test scripts examples "*.{js,ts}")

# Two at a time: the two largest together stay well under a 16 GB runner.
printf '%s\0' "${targets[@]}" |
  xargs -0 -P 2 -I{} sh -c 'echo "eslint: $1" && eslint --no-error-on-unmatched-pattern --max-warnings 0 "$1"' _ {}

node scripts/comment-check.mjs
prettier --check apps packages test scripts examples .github "*.{js,ts,json,yaml}"
