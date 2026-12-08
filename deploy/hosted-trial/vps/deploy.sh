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
ENV_FILE=${RELAY_VPS_ENV:-${HOME:?set HOME or RELAY_VPS_ENV}/.config/relay-trial/env}

die() {
  echo "deploy.sh: $*" >&2
  exit 1
}

[ -f compose.yaml ] && [ -f compose.demo.yaml ] || die "run it from the repository root"
command -v docker >/dev/null || die "docker is not installed"
command -v curl >/dev/null || die "curl is needed for the readiness check"
case "$ENV_FILE" in /*) ;; *) die "RELAY_VPS_ENV must be an absolute path, outside the repository" ;; esac

# !reset and !override in compose.vps.yaml need Compose 2.24 or later.
version=$(docker compose version --short 2>/dev/null) || die "the docker compose plugin is missing"
version=${version#v}
major=${version%%.*}
rest=${version#*.}
minor=${rest%%.*}
case "$major.$minor" in
  *[!0-9.]* | .* | *.) die "can't read the docker compose version '$version'" ;;
esac
if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 24 ]; }; then
  die "docker compose $version is too old; 2.24 or later is needed"
fi

random() {
  local v
  v=$(openssl rand -base64 32 | tr -d '\n') || return 1
  [ ${#v} -eq 44 ] || return 1
  printf '%s' "$v"
}

if [ ! -f "$ENV_FILE" ]; then
  command -v openssl >/dev/null || die "openssl is needed to make the secrets"
  (umask 077 && mkdir -p "$(dirname "$ENV_FILE")")
  tmp="$ENV_FILE.tmp.$$"
  trap 'rm -f "$tmp"' EXIT
  # Every value first, so a failure leaves no half-written file behind to be kept.
  demo=$(random) && chaos=$(random) && kek=$(random) && github=$(random) && gate=$(random) ||
    die "openssl couldn't make the secrets"
  (
    umask 077
    cat >"$tmp" <<ENV
# The hosted trial's secrets, made by deploy.sh. Keep this file; nothing else has them.
RELAY_DEMO_TOKEN=$demo
RELAY_CHAOS_TOKEN=$chaos
RELAY_DEMO_SECRETS_KEK=$kek
RELAY_DEMO_GITHUB_TOKEN=$github
# Read by nothing: compose.demo.yaml needs it set, and the gate never starts here.
CHAOS_GATE_TOKEN=$gate
# The loopback port the host's reverse proxy forwards to.
RELAY_VPS_EDGE_PORT=18088
# Hops the edge reads past to find a visitor. Behind a CDN, add its ranges, quoted and
# separated by spaces: RELAY_EDGE_TRUSTED_PROXIES="private_ranges 173.245.48.0/20"
RELAY_EDGE_TRUSTED_PROXIES=private_ranges
# Optional landing page: its own https origin and the trial's Try URL, then deploy again.
RELAY_VPS_SITE_URL=
RELAY_VPS_TRY_URL=
RELAY_VPS_SITE_PORT=18085
# Only for a reverse proxy that runs in a container: its Docker network and the domain.
RELAY_VPS_PROXY_NETWORK=
RELAY_VPS_DOMAIN=
# Only for Traefik reading Docker labels: its entrypoint and certificate resolver.
RELAY_VPS_TRAEFIK_ENTRYPOINT=websecure
RELAY_VPS_TRAEFIK_RESOLVER=letsencrypt
ENV
  )
  mv "$tmp" "$ENV_FILE"
  trap - EXIT
  echo "Made $ENV_FILE (mode 600)."
fi

if [ -n "$(find "$ENV_FILE" -perm /077 2>/dev/null)" ]; then
  echo "deploy.sh: $ENV_FILE is readable by others; run: chmod 600 $ENV_FILE" >&2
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
    # One image at a time: builds run outside the services' caps, on a host other services share.
    COMPOSE_PARALLEL_LIMIT=1 compose build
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
