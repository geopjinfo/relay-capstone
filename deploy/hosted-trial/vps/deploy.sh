#!/usr/bin/env bash
# The hosted trial on a shared VPS (REQ-486 part six, D-1718). Run from the repository root:
#   bash deploy/hosted-trial/vps/deploy.sh up       build, start or update the trial
#   bash deploy/hosted-trial/vps/deploy.sh status   services and the edge's /ready
#   bash deploy/hosted-trial/vps/deploy.sh logs     follow the trial's logs
#   bash deploy/hosted-trial/vps/deploy.sh down     stop it; the database volume stays
# The secrets live in one file outside the repository, made on the first run and kept after:
# RELAY_VPS_ENV, default ~/.config/relay-trial/env. Set RELAY_VPS_SITE_URL and RELAY_VPS_TRY_URL
# there to also serve the landing page.
set -euo pipefail

PROJECT=relay-trial
ENV_FILE=${RELAY_VPS_ENV:-$HOME/.config/relay-trial/env}

die() {
  echo "deploy.sh: $*" >&2
  exit 1
}

[ -f compose.yaml ] && [ -f compose.demo.yaml ] || die "run it from the repository root"
command -v docker >/dev/null || die "docker is not installed"

# !reset and !override in compose.vps.yaml need Compose 2.24 or later.
version=$(docker compose version --short 2>/dev/null) || die "the docker compose plugin is missing"
major=${version%%.*}
rest=${version#*.}
minor=${rest%%.*}
if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 24 ]; }; then
  die "docker compose $version is too old; 2.24 or later is needed"
fi

random() { openssl rand -base64 32 | tr -d '\n'; }

if [ ! -f "$ENV_FILE" ]; then
  command -v openssl >/dev/null || die "openssl is needed to make the secrets"
  mkdir -p "$(dirname "$ENV_FILE")"
  (
    umask 077
    {
      echo "# The hosted trial's secrets, made by deploy.sh. Keep this file; nothing else has them."
      echo "RELAY_DEMO_TOKEN=$(random)"
      echo "RELAY_CHAOS_TOKEN=$(random)"
      echo "RELAY_DEMO_SECRETS_KEK=$(random)"
      echo "RELAY_DEMO_GITHUB_TOKEN=$(random)"
      echo "# Read by nothing: compose.demo.yaml needs it set, and the gate never starts here."
      echo "CHAOS_GATE_TOKEN=$(random)"
      echo "# The loopback port the host's reverse proxy forwards to."
      echo "RELAY_VPS_EDGE_PORT=18088"
      echo "# Optional landing page: its own https origin and the trial's Try URL, then deploy again."
      echo "RELAY_VPS_SITE_URL="
      echo "RELAY_VPS_TRY_URL="
      echo "RELAY_VPS_SITE_PORT=18085"
      echo "# Only for a reverse proxy that runs in a container: its Docker network and the domain."
      echo "RELAY_VPS_PROXY_NETWORK="
      echo "RELAY_VPS_DOMAIN="
    } >"$ENV_FILE"
  )
  echo "Made $ENV_FILE (mode 600)."
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

profiles=(--profile demo)
[ -n "${RELAY_VPS_SITE_URL:-}" ] && profiles+=(--profile site)

files=(-f compose.yaml -f compose.demo.yaml -f deploy/hosted-trial/vps/compose.vps.yaml)
# A reverse proxy in a container reaches the edge on its own network, not on the host's loopback.
[ -n "${RELAY_VPS_PROXY_NETWORK:-}" ] && files+=(-f deploy/hosted-trial/vps/compose.vps-proxy-network.yaml)

compose() {
  docker compose -p "$PROJECT" "${files[@]}" "${profiles[@]}" "$@"
}

ready() {
  local port=${RELAY_VPS_EDGE_PORT:-18088}
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$port/ready"; then
      echo "Trial is up: http://127.0.0.1:$port/ready answers 200. Point the proxy here."
      return 0
    fi
    sleep 2
  done
  echo "The edge on 127.0.0.1:$port didn't answer /ready within 60 s; see: deploy.sh logs" >&2
  return 1
}

case "${1:-}" in
  up)
    compose build
    compose up -d --wait --remove-orphans
    ready
    ;;
  status)
    compose ps
    ready
    ;;
  logs)
    compose logs -f --tail 100
    ;;
  down)
    # No -v: the database volume stays, so the next `up` keeps the stored token and the seeds.
    compose down --remove-orphans
    ;;
  *)
    echo "usage: bash deploy/hosted-trial/vps/deploy.sh up|status|logs|down" >&2
    exit 2
    ;;
esac
