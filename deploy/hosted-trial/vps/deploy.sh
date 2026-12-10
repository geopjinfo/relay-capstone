#!/usr/bin/env bash
# The hosted trial on a shared VPS (REQ-486 part six, D-1718). Run from the repository root:
#   bash deploy/hosted-trial/vps/deploy.sh up       pull the images CI built, start or update
#   bash deploy/hosted-trial/vps/deploy.sh up --tag sha-<commit>   pull one commit's images
#   bash deploy/hosted-trial/vps/deploy.sh up --build              build here instead (slow)
#   bash deploy/hosted-trial/vps/deploy.sh status   services and the edge's /ready
#   bash deploy/hosted-trial/vps/deploy.sh logs     follow the trial's logs
#   bash deploy/hosted-trial/vps/deploy.sh down     stop it; the database volume stays
# With RELAY_VPS_ACCOUNT=true in the env file it also runs the demo account and the add-ons
# (compose.vps-account.yaml, D-1974):
#   bash deploy/hosted-trial/vps/deploy.sh reset-account   recreate the demo account's workspace
#   bash deploy/hosted-trial/vps/deploy.sh install-reset   run reset-account nightly from cron
# The separate account stack is deprecated (REQ-719): RELAY_VPS_ORG_NETWORK instead sends the
# account's paths to the demo org on the shared multi-mode stack (compose.vps-org.yaml).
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
# true runs the demo account and the add-ons; the next run adds their settings here.
RELAY_VPS_ACCOUNT=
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

# The demo account and the add-ons (REQ-652, REQ-653): their settings are made once, like the
# secrets above, and kept. The models must be ones the allowlist prices.
account_settings() {
  local pw prism
  command -v openssl >/dev/null || die "openssl is needed to make the demo account's secrets"
  pw=$(openssl rand -base64 30 | tr -dc 'A-Za-z0-9' | head -c 20) && prism=$(random_hex) ||
    die "openssl couldn't make the demo account's secrets"
  [ ${#pw} -eq 20 ] || die "openssl couldn't make the demo account's password"
  cat <<ENV
# The demo account, added by deploy.sh (REQ-652): the email and password the submission gives
# graders. It signs in without a code while it stays an editor; reset-account makes it again.
RELAY_DEMO_ACCOUNT_EMAIL=demo@trial.example
RELAY_DEMO_ACCOUNT_PASSWORD=$pw
# The add-ons on a visitor's own key (REQ-653): Prism-lite's byok key, the models offered as
# provider/model, and what the gateway may call for them (prices in micro-dollars per million).
PRISM_BYOK_KEY=$prism
RELAY_BYOK_MODELS=openai/gpt-4.1-mini,openai/gpt-4o-mini,openrouter/openai/gpt-4.1-mini
PRISM_BYOK_ALLOWLIST='[{"provider":"openai","baseUrl":"https://api.openai.com/v1","prices":{"gpt-4.1-mini":{"inputPerMillion":400000,"outputPerMillion":1600000,"structuredOutput":true},"gpt-4o-mini":{"inputPerMillion":150000,"outputPerMillion":600000,"structuredOutput":true}}},{"provider":"openrouter","baseUrl":"https://openrouter.ai/api/v1","routing":{"only":["openai"],"allow_fallbacks":false,"data_collection":"deny"},"prices":{"openai/gpt-4.1-mini":{"inputPerMillion":400000,"outputPerMillion":1600000,"structuredOutput":true}}}]'
RELAY_BYOK_CALLS_PER_HOUR=20
ENV
}

if [ "${RELAY_VPS_ACCOUNT:-}" = true ] && ! grep -q '^RELAY_DEMO_ACCOUNT_PASSWORD=' "$ENV_FILE"; then
  settings=$(account_settings)
  printf '%s\n' "$settings" >>"$ENV_FILE"
  echo "Added the demo account's settings to $ENV_FILE; the password is there."
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi
# Prism-lite's own database login (REQ-597), added apart so an env file from before it gets one.
if [ "${RELAY_VPS_ACCOUNT:-}" = true ] && ! grep -q '^PRISM_GATEWAY_PASSWORD=' "$ENV_FILE"; then
  gw=$(openssl rand -base64 30 | tr -dc 'A-Za-z0-9' | head -c 20) || die "openssl couldn't make the gateway's password"
  [ ${#gw} -eq 20 ] || die "openssl couldn't make the gateway's password"
  printf '%s\n' "# Prism-lite's prism_gateway database login, set on every up." "PRISM_GATEWAY_PASSWORD=$gw" >>"$ENV_FILE"
  PRISM_GATEWAY_PASSWORD=$gw
  export PRISM_GATEWAY_PASSWORD
fi

account=false
if [ "${RELAY_VPS_ACCOUNT:-}" = true ]; then
  account=true
  [[ "${RELAY_DEMO_ACCOUNT_EMAIL:-}" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] ||
    die "RELAY_DEMO_ACCOUNT_EMAIL in $ENV_FILE is not an email address"
  [[ "${RELAY_DEMO_ACCOUNT_PASSWORD:-}" =~ ^[A-Za-z0-9._~-]{16,128}$ ]] ||
    die "RELAY_DEMO_ACCOUNT_PASSWORD in $ENV_FILE must be 16 to 128 letters, digits, '.', '_', '~' or '-'"
  # Letters and digits only: it goes into Prism-lite's database URL and a quoted SQL literal.
  [[ "${PRISM_GATEWAY_PASSWORD:-}" =~ ^[A-Za-z0-9]{16,128}$ ]] ||
    die "PRISM_GATEWAY_PASSWORD in $ENV_FILE must be 16 to 128 letters and digits"
elif [ -n "${RELAY_VPS_ACCOUNT:-}" ]; then
  die "RELAY_VPS_ACCOUNT in $ENV_FILE must be true or empty"
fi
# One account behind the edge: the old stack or the demo org, never both (REQ-719).
if [ -n "${RELAY_VPS_ORG_NETWORK:-}" ]; then
  [ "$account" = false ] || die "set RELAY_VPS_ACCOUNT or RELAY_VPS_ORG_NETWORK in $ENV_FILE, not both"
  [[ "$RELAY_VPS_ORG_NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]] ||
    die "RELAY_VPS_ORG_NETWORK in $ENV_FILE is not a Docker network name"
fi

profiles=(--profile demo)
[ -n "${RELAY_VPS_SITE_URL:-}" ] && profiles+=(--profile site)

files=(-f compose.yaml -f compose.demo.yaml -f deploy/hosted-trial/vps/compose.vps.yaml)
# A reverse proxy in a container reaches the edge on its own network, not on the host's loopback.
[ -n "${RELAY_VPS_PROXY_NETWORK:-}" ] && files+=(-f deploy/hosted-trial/vps/compose.vps-proxy-network.yaml)
[ "$account" = true ] && files+=(-f deploy/hosted-trial/vps/compose.vps-account.yaml)
[ -n "${RELAY_VPS_ORG_NETWORK:-}" ] && files+=(-f deploy/hosted-trial/vps/compose.vps-org.yaml)

# The images the last pulling up ran, so a later reset-account (from cron, say) starts the same.
DEPLOYED=$(dirname "$ENV_FILE")/deployed-images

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
[ "$account" = true ] && APPS+=(prism-lite)

# The demo account's database, made once beside the trial's; reset-account drops and remakes it.
create_account_db() {
  printf '%s\n' "SELECT 'CREATE DATABASE relay_account OWNER relay' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'relay_account')\\gexec" |
    compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay >/dev/null ||
    die "couldn't make the demo account's database; see: deploy.sh logs"
}

# Prism-lite connects as prism_gateway, never as the owner (REQ-597). Made before prism-migrate
# runs, whose migration 0004 then grants it the Prism tables; the password is set on every up.
ensure_gateway_login() {
  printf '%s\n' \
    "SELECT 'CREATE ROLE prism_gateway NOLOGIN CONNECTION LIMIT 10' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'prism_gateway')\\gexec" \
    "ALTER ROLE prism_gateway LOGIN CONNECTION LIMIT 10 PASSWORD '$PRISM_GATEWAY_PASSWORD';" |
    compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay >/dev/null ||
    die "couldn't set Prism-lite's database login; see: deploy.sh logs"
}

# The demo account itself: an editor with a password, made by the api's own tool when absent.
# The password goes in on stdin; the tool's one line of output (an enrolment link the demo
# account never needs) is dropped.
ensure_account_user() {
  local found
  found=$(printf '%s\n' "SELECT count(*) FROM users WHERE lower(email) = lower(:'email');" |
    compose exec -T postgres psql -qtA -v ON_ERROR_STOP=1 -v "email=$RELAY_DEMO_ACCOUNT_EMAIL" -U relay -d relay_account) ||
    die "couldn't read the demo account's users; see: deploy.sh logs"
  [ "$found" = 0 ] || return 0
  printf '%s\n' "$RELAY_DEMO_ACCOUNT_PASSWORD" |
    compose exec -T account-api node dist/user-create.js --email "$RELAY_DEMO_ACCOUNT_EMAIL" \
      --name "Demo account" --org-role member --role editor >/dev/null ||
    die "couldn't make the demo account; see: deploy.sh logs"
  echo "Made the demo account $RELAY_DEMO_ACCOUNT_EMAIL; its password is in $ENV_FILE."
}

ACCOUNT_SERVICES=(account-mock-world account-chaos account-migrate account-secrets account-api account-worker)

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
      # A reset must restart what this up built, not the images an earlier pull named.
      rm -f "$DEPLOYED"
      set_db_password
      [ "$account" = true ] && create_account_db && ensure_gateway_login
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
      [ "$account" = true ] && create_account_db && ensure_gateway_login
      compose up -d --wait --remove-orphans --no-build
      printf 'RELAY_TRIAL_IMAGES=%s\nRELAY_TRIAL_TAG=%s\n' "$images" "$tag" >"$DEPLOYED"
    fi
    [ "$account" = true ] && ensure_account_user
    ready
    ;;
  reset-account)
    [ "$account" = true ] || die "the demo account is off; set RELAY_VPS_ACCOUNT=true in $ENV_FILE"
    if [ -f "$DEPLOYED" ]; then
      # shellcheck disable=SC1090
      . "$DEPLOYED"
      export RELAY_TRIAL_IMAGES RELAY_TRIAL_TAG
    fi
    # Sessions, workflows, runs and the mock services' record all go; the trial is untouched.
    compose stop "${ACCOUNT_SERVICES[@]}"
    printf '%s\n' 'DROP DATABASE IF EXISTS relay_account WITH (FORCE);' |
      compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay >/dev/null ||
      die "couldn't drop the demo account's database; see: deploy.sh logs"
    create_account_db
    compose up -d --wait --no-build --no-deps --force-recreate "${ACCOUNT_SERVICES[@]}"
    ensure_account_user
    echo "Reset the demo account at $(date -u +%Y-%m-%dT%H:%M:%SZ)."
    ;;
  install-reset)
    [ "$account" = true ] || die "the demo account is off; set RELAY_VPS_ACCOUNT=true in $ENV_FILE"
    command -v crontab >/dev/null || die "crontab is missing; run reset-account from the host's scheduler instead"
    # The paths go into the cron line inside single quotes, and cron reads % as a newline.
    case "$PWD$ENV_FILE" in
      *"'"* | *%*) die "the checkout or env file path has a ' or %; move it, or add the cron line by hand" ;;
    esac
    # 03:17 on the host's clock, logged beside the env file. Replaces an earlier line of ours.
    line="17 3 * * * cd '$PWD' && RELAY_VPS_ENV='$ENV_FILE' bash deploy/hosted-trial/vps/deploy.sh reset-account >>'$(dirname "$ENV_FILE")/reset.log' 2>&1 # relay-trial-reset"
    { crontab -l 2>/dev/null | grep -v '# relay-trial-reset$' || true; printf '%s\n' "$line"; } | crontab - ||
      die "couldn't install the cron line"
    echo "The demo account resets every night at 03:17 host time; log: $(dirname "$ENV_FILE")/reset.log"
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
    echo "usage: bash deploy/hosted-trial/vps/deploy.sh up [--tag TAG | --build]|status|logs|down|reset-account|install-reset" >&2
    exit 2
    ;;
esac
