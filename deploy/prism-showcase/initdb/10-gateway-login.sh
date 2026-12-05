#!/bin/sh
# Runs once, when the showcase database is first created. Migration 0004 finds the role, keeps
# its limit and grants it the Prism tables; the gateway then passes its startup role check.
set -eu
case "${PRISM_GATEWAY_PASSWORD:-}" in
  '' | *[!A-Za-z0-9]*)
    echo 'PRISM_GATEWAY_PASSWORD must be letters and digits only: it goes into a URL' >&2
    exit 1
    ;;
esac
psql -v ON_ERROR_STOP=1 -v pw="$PRISM_GATEWAY_PASSWORD" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
CREATE ROLE prism_gateway LOGIN CONNECTION LIMIT 10 PASSWORD :'pw';
SQL
