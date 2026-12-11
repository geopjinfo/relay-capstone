#!/usr/bin/env bash
# Shared database role defaults reapplied after restores.

RELAY_DB_GROUP_ROLES=(relay_api relay_worker relay_purge)
RELAY_DB_ROLE_IDLE_TX_TIMEOUT='30s'

relay_db_role_values_sql() {
  local first=1 role
  for role in "${RELAY_DB_GROUP_ROLES[@]}"; do
    if ((first)); then
      first=0
    else
      printf ',\n'
    fi
    printf "    ('%s')" "$role"
  done
}

relay_db_role_defaults_sql() {
  cat <<SQL
DO \$\$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM (VALUES
$(relay_db_role_values_sql)
  ) AS relay_roles(rolname) LOOP
    EXECUTE format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', r, '$RELAY_DB_ROLE_IDLE_TX_TIMEOUT');
  END LOOP;
END
\$\$;
SQL
}

relay_db_role_defaults_check_sql() {
  cat <<SQL
DO \$\$
DECLARE missing text;
BEGIN
  SELECT string_agg(roles.rolname, ', ' ORDER BY roles.rolname) INTO missing
  FROM (VALUES
$(relay_db_role_values_sql)
  ) AS roles(rolname)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_db_role_setting s
    JOIN pg_roles g ON g.oid = s.setrole
    WHERE g.rolname = roles.rolname
      AND s.setdatabase = 0
      AND 'idle_in_transaction_session_timeout=$RELAY_DB_ROLE_IDLE_TX_TIMEOUT' = ANY (s.setconfig)
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'missing idle_in_transaction_session_timeout defaults for roles: %', missing;
  END IF;
END
\$\$;
SQL
}
