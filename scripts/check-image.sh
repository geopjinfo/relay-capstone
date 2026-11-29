#!/usr/bin/env bash
# Checks a built api or worker image against the image rules (REQ-091, D-172).
# Usage: scripts/check-image.sh <image> <api|worker>
set -euo pipefail
image=$1; app=$2
fail() { echo "check-image: $image: $*"; exit 1; }
inspect() { docker run --rm --entrypoint sh "$image" -c "$1"; }

[[ $(inspect 'id -un') == node ]] || fail "does not run as node"
[[ $(docker image inspect "$image" --format '{{json .Config.Cmd}}') == '["node","dist/main.js"]' ]] \
  || fail "CMD is not node dist/main.js in exec form"
[[ -z $(inspect 'find / -xdev -name ".env" -o -xdev -name ".env.*" 2>/dev/null | grep -v "^/proc" || true') ]] \
  || fail "contains a .env file"
[[ -z $(inspect "find /relay -name '*.ts' ! -name '*.d.ts' -not -path '*/node_modules/.pnpm/*' | head -1") ]] \
  || fail "contains TypeScript sources"
[[ -z $(inspect "ls /relay/apps/$app/node_modules/.pnpm | grep -E '^(vitest|typescript|eslint|prettier|fast-check|tsx|@testcontainers)[@+]' || true") ]] \
  || fail "contains dev tooling"
inspect "test -f /relay/pack/data/node_catalog.json" || fail "pack data missing"
if [[ $app == api ]]; then inspect "test -f /relay/apps/console/dist/index.html" || fail "console bundle missing"; fi
inspect "test ! -w /relay/apps/$app/dist" || fail "node can write its own code"

if [[ $app == api ]]; then
  # Config needs a database URL to parse; /health never touches it.
  name=check-image-$$
  docker run -d --name "$name" --read-only --cap-drop ALL --init \
    -e DATABASE_URL=postgres://relay:relay@127.0.0.1:1/relay -e RELAY_PROFILE=graded \
    -e RELAY_DEMO_TOKEN="$(head -c 32 /dev/urandom | base64)" "$image" >/dev/null
  trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
  ok=0
  for _ in $(seq 1 20); do
    if docker exec "$name" node -e "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; then ok=1; break; fi
    sleep 0.5
  done
  [[ $ok == 1 ]] || fail "/health never answered"
  docker stop -t 10 "$name" >/dev/null
  [[ $(docker inspect "$name" --format '{{.State.ExitCode}}') == 0 ]] || fail "SIGTERM did not exit 0"
fi
echo "check-image: $image ok"
