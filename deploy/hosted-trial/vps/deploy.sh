#!/usr/bin/env bash
# The hosted trial on a shared VPS (REQ-486 part six, D-1718). Run from the repository root:
#   bash deploy/hosted-trial/vps/deploy.sh up       pull the images CI built, start or update
#   bash deploy/hosted-trial/vps/deploy.sh up --tag sha-<commit>   pull one commit's images
#   bash deploy/hosted-trial/vps/deploy.sh up --build              build here instead (slow)
#   bash deploy/hosted-trial/vps/deploy.sh status   services and the edge's /ready
#   bash deploy/hosted-trial/vps/deploy.sh logs     follow the trial's logs
#   bash deploy/hosted-trial/vps/deploy.sh down     stop it; the database volume stays
# The secrets live in one file outside the repository, made on the first run and kept after:
# RELAY_VPS_ENV, default ~/.config/relay-trial/env. Set RELAY_VPS_SITE_URL and RELAY_VPS_TRY_URL
# there to also serve the landing page. Images come from GHCR (D-1845): the trial-images workflow
# builds them on main, so this host never builds unless asked to.
set -euo pipefail

PROJECT=relay-trial
# What the images hold, as the trial-images workflow's paths list; a change here since the
# images' commit means they are stale for this checkout.
IMAGE_PATHS=(apps packages templates pack package.json pnpm-lock.yaml pnpm-workspace.yaml
  'tsconfig*.json' LICENSE NOTICE THIRD_PARTY_NOTICES.md .npmrc .dockerignore compose.yaml
  compose.demo.yaml deploy/hosted-trial .github/workflows/trial-images.yml)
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

# Hex, so it needs no escaping in the DATABASE_URLs that carry it.
random_hex() {
  local v
  v=$(openssl rand -hex 32) || return 1
  [ ${#v} -eq 64 ] || return 1
  printf '%s' "$v"
}

if [ ! -f "$ENV_FILE" ]; then
  command -v openssl >/dev/null || die "openssl is needed to make the secrets"
  (umask 077 && mkdir -p "$(dirname "$ENV_FILE")")
  tmp="$ENV_FILE.tmp.$$"
  trap 'rm -f "$tmp"' EXIT
  # Every value first, so a failure leaves no half-written file behind to be kept.
  demo=$(random) && chaos=$(random) && kek=$(random) && github=$(random) && gate=$(random) &&
    pg=$(random_hex) ||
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
# The trial's Postgres login (user relay). Every up sets it on the database, so a change here
# takes effect on the next up.
RELAY_VPS_POSTGRES_PASSWORD=$pg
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

# An env file from before the trial had its own Postgres password gets one now.
if ! grep -q '^RELAY_VPS_POSTGRES_PASSWORD=' "$ENV_FILE"; then
  command -v openssl >/dev/null || die "openssl is needed to make the Postgres password"
  pg=$(random_hex) || die "openssl couldn't make the Postgres password"
  printf '%s\n' "# The trial's Postgres login (user relay), added by deploy.sh; every up sets it." \
    "RELAY_VPS_POSTGRES_PASSWORD=$pg" >>"$ENV_FILE"
  echo "Added RELAY_VPS_POSTGRES_PASSWORD to $ENV_FILE; the next up sets it on the database."
fi

if [ -n "$(find "$ENV_FILE" -perm /077 2>/dev/null)" ]; then
  echo "deploy.sh: $ENV_FILE is readable by others; run: chmod 600 $ENV_FILE" >&2
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

[[ "${RELAY_VPS_POSTGRES_PASSWORD:-}" =~ ^[A-Za-z0-9._~-]{24,}$ ]] ||
  die "RELAY_VPS_POSTGRES_PASSWORD in $ENV_FILE must be 24 or more letters, digits, '.', '_', '~' or '-'"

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

# A volume made before this password keeps the one it was made with, so set it on every up. The
# container's own socket trusts the relay user, so the old password isn't needed, and the
# statement goes in on stdin, never in a process list.
set_db_password() {
  compose up -d --wait postgres
  printf "ALTER ROLE relay PASSWORD '%s';\n" "$RELAY_VPS_POSTGRES_PASSWORD" |
    compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay >/dev/null ||
    die "couldn't set the trial's Postgres password; see: deploy.sh logs"
}

APPS=(api worker chaos)
[ -n "${RELAY_VPS_SITE_URL:-}" ] && APPS+=(site)

revision() {
  docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" ||
    die "can't read $1"
}

# The images' commit must be this checkout's, or one with no image change since.
check_fresh() {
  local rev=$1
  command -v git >/dev/null && git rev-parse --git-dir >/dev/null 2>&1 || {
    echo "deploy.sh: not a git checkout; images are from $rev, not checked against it" >&2
    return 0
  }
  git cat-file -e "$rev^{commit}" 2>/dev/null && git merge-base --is-ancestor "$rev" HEAD ||
    die "the images are from $rev, which this checkout doesn't have; git pull first (a shallow clone needs git fetch --unshallow)"
  git diff --quiet "$rev" HEAD -- "${IMAGE_PATHS[@]}" ||
    die "this checkout changed the images since $rev; wait for the trial-images run on GitHub, pass --tag, or deploy with --build"
  if [ -n "$(git status --porcelain -- "${IMAGE_PATHS[@]}")" ]; then
    echo "deploy.sh: uncommitted changes under the image paths aren't in the pulled images" >&2
  fi
}

case "${1:-}" in
  up)
    shift
    build=false
    tag=trial
    pinned=false
    while [ $# -gt 0 ]; do
      case "$1" in
        --build) build=true ;;
        --tag)
          [ $# -ge 2 ] || die "--tag needs a value"
          tag=$2
          pinned=true
          shift
          ;;
        *) die "unknown option $1" ;;
      esac
      shift
    done
    [[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "--tag $tag is not a Docker tag"
    [ "$build" = true ] && [ "$pinned" = true ] && die "--tag and --build don't go together"
    if [ "$build" = true ]; then
      # One image at a time: builds run outside the services' caps, on a host other services share.
      COMPOSE_PARALLEL_LIMIT=1 compose build
      set_db_password
      compose up -d --wait --remove-orphans
    else
      images=${RELAY_VPS_IMAGES:-ghcr.io/geopjinfo/relay-trial}
      pull() {
        docker pull "$images-$1:$2" || die "couldn't pull $images-$1:$2; see RUNBOOK, hosted trial images"
      }
      rev=
      if [ "$pinned" = false ]; then
        # `trial` names a commit through the api image; every image is then pulled by that commit,
        # so a tagging run cut short can't mix two commits here.
        pull api trial
        rev=$(revision "$images-api:trial")
        [[ "$rev" =~ ^[0-9a-f]{40}$ ]] || die "$images-api:trial carries no commit in its revision label"
        check_fresh "$rev"
        tag=sha-$rev
      fi
      for app in "${APPS[@]}"; do pull "$app" "$tag"; done
      # Every image must carry one and the same commit (the one `trial` named, if it named one).
      want=${rev:-}
      for app in "${APPS[@]}"; do
        got=$(revision "$images-$app:$tag")
        [[ "$got" =~ ^[0-9a-f]{40}$ ]] || die "$images-$app:$tag carries no commit in its revision label"
        [ -n "$want" ] || want=$got
        [ "$got" = "$want" ] || die "$images-$app:$tag is from $got, not $want; pull a tag of one commit"
      done
      export RELAY_TRIAL_IMAGES=$images RELAY_TRIAL_TAG=$tag
      set_db_password
      compose up -d --wait --remove-orphans --no-build
    fi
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
    echo "usage: bash deploy/hosted-trial/vps/deploy.sh up [--tag TAG | --build]|status|logs|down" >&2
    exit 2
    ;;
esac
