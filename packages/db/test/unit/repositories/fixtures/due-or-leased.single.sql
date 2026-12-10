SELECT count(*) FROM (SELECT 1 FROM jobs WHERE state = 'leased'
        OR (state = 'ready' AND run_at <= now()
        AND run_at + priority_ms * interval '1 millisecond' <= now())
        LIMIT 100000) AS work
