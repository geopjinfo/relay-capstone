
        WITH RECURSIVE walk(org_id, n, spent) AS (
          (SELECT f.org_id, c.n, c.n + 1
             FROM (SELECT org_id FROM jobs WHERE state = 'ready' ORDER BY org_id LIMIT 1) f
             CROSS JOIN LATERAL (SELECT count(*) AS n FROM (
               SELECT 1 FROM jobs j
                WHERE j.state = 'ready' AND j.org_id = f.org_id AND j.run_at <= now()
                  AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()
                LIMIT LEAST(10000, 100000 - 1)) d) c)
          UNION ALL
          SELECT nx.org_id, c.n, w.spent + c.n + 1
            FROM walk w
            CROSS JOIN LATERAL (SELECT j.org_id FROM jobs j
                                 WHERE j.state = 'ready' AND j.org_id > w.org_id
                                 ORDER BY j.org_id LIMIT 1) nx
            CROSS JOIN LATERAL (SELECT count(*) AS n FROM (
              SELECT 1 FROM jobs j
               WHERE j.state = 'ready' AND j.org_id = nx.org_id AND j.run_at <= now()
                 AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()
               LIMIT LEAST(10000, 100000 - w.spent - 1)) d) c
           WHERE w.spent < 100000
        ), ranked AS (
          SELECT org_id, n, row_number() OVER (ORDER BY n DESC, org_id) AS rank
            FROM walk WHERE n > 0
        ), used AS (
          SELECT coalesce(max(spent), 0) >= 100000 AS partial FROM walk
        )
        SELECT r.org_id, r.n, u.partial
          FROM used u LEFT JOIN (
            SELECT CASE WHEN rank <= $1 THEN org_id END AS org_id, sum(n) AS n
              FROM ranked GROUP BY 1) r ON true
