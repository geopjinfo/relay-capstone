#!/bin/sh
# Migration 0004 finds this role, keeps its limit and grants it the Prism tables (REQ-597).
set -eu
pw=${PRISM_GATEWAY_PASSWORD:-}
case "$pw" in
  *[!A-Za-z0-9]*) ok=no ;;
  *) [ "${#pw}" -ge 16 ] && ok=yes || ok=no ;;
esac
if [ "$ok" != yes ]; then
  # Letters and digits only: the password goes into the gateway's database URL.
  echo 'PRISM_GATEWAY_PASSWORD must be 16+ letters and digits; set it, then down -v and up again' >&2
  exit 1
fi
psql -v ON_ERROR_STOP=1 -v pw="$pw" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
CREATE ROLE prism_gateway LOGIN CONNECTION LIMIT 10 PASSWORD :'pw';
SQL
