
          WITH due AS (
            SELECT r.id FROM eval_runs r
             WHERE (r.state = 'queued'
                OR (r.state = 'running' AND r.lease_expires_at <= now()))
               AND ($1 OR r.route IS NULL)
             ORDER BY r.created_at
             LIMIT 1
               FOR UPDATE SKIP LOCKED
          ), leased AS (
            UPDATE eval_runs r
               SET state = 'running',
                   started_at = coalesce(r.started_at, now()),
                   lease_owner = $2,
                   lease_expires_at = now() + make_interval(secs => $3)
              FROM due
             WHERE r.id = due.id
            RETURNING r.id, r.workspace_id, r.suite_name, r.suite_version, r.model, r.route,
                      r.route_version
          )
          SELECT l.id, l.workspace_id, l.model, l.route, l.route_version, s.prompt, s.output_schema, s.cases,
                 coalesce((SELECT array_agg(e.case_index) FROM eval_results e WHERE e.run_id = l.id),
                          '{}') AS done
            FROM leased l
            JOIN eval_suites s ON s.workspace_id = l.workspace_id AND s.name = l.suite_name
                              AND s.version = l.suite_version
