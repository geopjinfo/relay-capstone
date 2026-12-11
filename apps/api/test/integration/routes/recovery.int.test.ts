import { randomBytes } from 'node:crypto';
import {
  ProductionRunResponse,
  ProductionStep,
  RecoveryChild,
  RecoveryPreview,
  RunResponse,
  Step,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createJobRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  createAuditRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
} from '@relay/db';
import { recoveryCeilingFeature } from '@relay/engine';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkedFirstRecoverySource,
  failedRecoverySource,
  startRecoveryApi,
} from '../../support/recovery-fixture.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { worker } from '../../support/pause.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

let api: ApiHarness;
const environment = { RELAY_PROFILE: 'production', RELAY_RECOVERY: 'true' };
const recoveryFeatures = ['failed_run_recovery', recoveryCeilingFeature(1000)];

beforeAll(async () => {
  api = await startRecoveryApi({ env: environment });
});
afterAll(async () => {
  await api.close();
});

function recover(source: string, h = api, confirm: unknown = { confirm: true }) {
  return h.app.inject({
    method: 'POST',
    url: `/runs/${source}/recover`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify(confirm),
  });
}

describe('failed-run recovery', () => {
  it('REQ-581: re-run impact counts a carried send after two recoveries and ancestor erasure', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool, { gate: true });
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    await api.tdb.pool.query('DELETE FROM runs WHERE id = $1', [source]);
    await api.tdb.pool.query("UPDATE jobs SET state = 'done' WHERE run_id = $1", [child]);
    await api.tdb.pool.query(
      "UPDATE runs SET status = 'failed', steps_executed = 4, finished_at = now() WHERE id = $1",
      [child],
    );
    await api.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
       VALUES ($1, 4, 'gate', 'approval', 'failed', now())`,
      [child],
    );
    const grandchild = RecoveryChild.parse((await recover(child)).json()).run_id;
    await api.tdb.pool.query('DELETE FROM runs WHERE id = $1', [child]);
    await api.tdb.pool.query(
      "UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1",
      [grandchild],
    );
    const minted = mintApiKey('test');
    await createApiKeyRepository(api.db, DEFAULT_SCOPE).create({
      id: 'key_recovery_rerun_preview',
      name: 'Recovery re-run preview',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['runs:write'],
      createdByUserId: null,
      expiresAt: null,
    });
    const result = await api.app.inject({
      method: 'GET',
      url: `/runs/${grandchild}/rerun/preview`,
      headers: { authorization: `Bearer ${minted.key}` },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      already_happened: [{ node_id: 'first', step_seq: 1 }],
      may_repeat_up_to: 1,
    });
    expect(
      (
        await api.tdb.pool.query(
          'SELECT idempotency_key FROM steps WHERE run_id = $1 ORDER BY step_seq',
          [grandchild],
        )
      ).rows,
    ).toEqual(Array.from({ length: 3 }, () => ({ idempotency_key: null })));
  });

  it('REQ-581: two concurrent confirmations commit one child, prefix, ready job and audit event', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    const requests = [0, 1].map(() =>
      api.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: { ...AUTH, 'content-type': 'application/json' },
        payload: { confirm: true },
      }),
    );
    const responses = await Promise.all(requests);
    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 202]);
    const children = responses.map((res) => RecoveryChild.parse(res.json()));
    const child = children[0]?.run_id;
    if (child === undefined) throw new Error('missing recovery response');
    expect(children[1]?.run_id).toBe(child);
    const { rows } = await api.tdb.pool.query(
      `SELECT r.status, r.input, r.ai_tokens_used, r.workflow_version, r.steps_executed, s.attempt,
         s.idempotency_key, s.carried_from_run_id, s.output, j.state, count(a.*)::int AS audits
       FROM runs r JOIN steps s ON s.run_id = r.id JOIN jobs j ON j.run_id = r.id
       JOIN audit_events a ON a.target_id = r.id AND a.action = 'recovered'
       WHERE r.recovery_of = $1 GROUP BY r.id, s.id, j.run_id`,
      [source],
    );
    expect(rows).toEqual([
      {
        status: 'queued',
        input: { order: 7 },
        ai_tokens_used: 57,
        workflow_version: 1,
        steps_executed: 1,
        attempt: 1,
        idempotency_key: null,
        carried_from_run_id: source,
        output: { notification_id: 'from-first' },
        state: 'ready',
        audits: 1,
      },
    ]);
    const detail = await api.app.inject({ method: 'GET', url: `/runs/${source}`, headers: AUTH });
    expect(detail.json()).toMatchObject({ status: 'failed', recovery_child_id: child });
    const childDetail = await api.app.inject({
      method: 'GET',
      url: `/runs/${child}`,
      headers: AUTH,
    });
    expect(childDetail.json()).toMatchObject({
      recovery_of: source,
      steps: [{ carried_from: { run_id: source, step_seq: 1 }, attempt: 1 }],
    });
  });

  it('REQ-581: a recovered child stores its inherited tokens and /stats counts them once', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    const tokens = await api.tdb.pool.query(
      'SELECT ai_tokens_used, recovery_inherited_ai_tokens FROM runs WHERE id = $1',
      [child],
    );
    expect(tokens.rows).toEqual([{ ai_tokens_used: 57, recovery_inherited_ai_tokens: 57 }]);

    // The child's own model calls after recovery; a window of their own keeps other runs out.
    await api.tdb.pool.query('UPDATE runs SET ai_tokens_used = ai_tokens_used + 8 WHERE id = $1', [
      child,
    ]);
    await api.tdb.pool.query(
      "UPDATE runs SET created_at = '2020-06-01T10:00:00Z' WHERE id = ANY($1::text[])",
      [[source, child]],
    );
    const res = await api.app.inject({
      method: 'GET',
      url: '/stats?from=2020-06-01T00:00:00Z&to=2020-06-02T00:00:00Z',
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ runs: { total: 2 }, ai_tokens_used: 57 + 8 });
  });

  it('REQ-581: carried steps remain readable by the positive-attempt API schemas', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    await api.tdb.pool.query('UPDATE steps SET attempt = 2 WHERE run_id = $1 AND step_seq = 1', [
      source,
    ]);
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    const reader = await startApi({
      database: api.tdb,
      env: { ...environment, RELAY_RECOVERY: 'false' },
    });
    try {
      const read = (path: string) =>
        reader.app.inject({
          method: 'GET',
          url: `/runs/${child}${path}`,
          headers: AUTH,
        });
      const stepResponse = await read('/steps/1');
      expect(stepResponse.statusCode, stepResponse.body).toBe(200);
      const { carried_from, ...step } = ProductionStep.parse(stepResponse.json());
      expect(carried_from).toEqual({ run_id: source, step_seq: 1 });
      expect(Step.parse(step).attempt).toBe(2);
      for (const path of ['', '?steps=summary']) {
        const response = await read(path);
        expect(response.statusCode, response.body).toBe(200);
        const { recovery_of, recovery_child_id, steps, ...header } = ProductionRunResponse.parse(
          response.json(),
        );
        expect(recovery_of).toBe(source);
        expect(recovery_child_id).toBeUndefined();
        // Project the fields emitted by the API before recovery.
        const previousSteps = steps.map(({ carried_from: origin, ...row }) => {
          expect(origin).toEqual({ run_id: source, step_seq: 1 });
          return row;
        });
        expect(RunResponse.parse({ ...header, steps: previousSteps }).steps[0]?.attempt).toBe(2);
      }
    } finally {
      await reader.close();
    }
  });

  it('REQ-581: recovery requires a fresh worker announcement at the API ceiling', async () => {
    const h = await startApi({ env: environment });
    try {
      const { source } = await failedRecoverySource(h.tdb.pool, { gate: true, maxSteps: 60 });
      await h.tdb.pool.query(`UPDATE steps SET step_seq = 51 WHERE run_id = $1 AND step_seq = 4`, [
        source,
      ]);
      await h.tdb.pool.query(
        `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
         SELECT $1, seq, 'ordinary', 'condition', 'succeeded', now()
           FROM generate_series(4, 50) AS seq`,
        [source],
      );
      await h.tdb.pool.query('UPDATE runs SET steps_executed = 51 WHERE id = $1', [source]);
      const preview = () =>
        h.app.inject({
          method: 'GET',
          url: `/runs/${source}/recover`,
          headers: AUTH,
        });
      expect(RecoveryPreview.parse((await preview()).json())).toEqual({
        outcome: 'ineligible',
        reason: 'worker_step_ceiling_unverified',
      });
      await h.tdb.pool.query(
        `INSERT INTO worker_presence (owner, worker_version, features)
          VALUES ('low-worker', 'test', '{failed_run_recovery,failed_run_recovery_ceiling:51}')`,
      );
      const refused = await recover(source, h);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'worker_step_ceiling_unverified' } });
      const reservations = await h.tdb.pool.query('SELECT 1 FROM run_recoveries');
      expect(reservations.rowCount).toBe(0);
      await h.tdb.pool.query(
        `UPDATE worker_presence SET features = '{failed_run_recovery,failed_run_recovery_ceiling:1000}'`,
      );
      expect((await recover(source, h)).statusCode).toBe(202);
    } finally {
      await h.close();
    }
  });

  it('REQ-581: erases finished children and counts live children when only copied prompts match', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool, { gate: true });
    const subject = 'private-recovery@example.com';
    await api.tdb.pool.query('UPDATE approvals SET message = $2 WHERE run_id = $1', [
      source,
      subject,
    ]);
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    const erase = () =>
      api.app.inject({
        method: 'POST',
        url: '/data/erasure',
        headers: AUTH,
        payload: { subject, confirm: true },
      });
    await api.tdb.pool.query('UPDATE steps SET approval_message = NULL WHERE run_id = $1', [child]);
    const live = await erase();
    expect(live.statusCode, live.body).toBe(200);
    expect(live.json()).toEqual({ erased: 1, held: 0, live: 1, more: false });
    await api.tdb.pool.query(
      `UPDATE runs SET status = 'failed', finished_at = now(), recovery_continuation = NULL WHERE id = $1`,
      [child],
    );
    await api.tdb.pool.query("UPDATE jobs SET state = 'done' WHERE run_id = $1", [child]);
    await api.tdb.pool.query(
      'UPDATE steps SET approval_message = $2 WHERE run_id = $1 AND step_seq = 2',
      [child, subject],
    );
    expect((await erase()).json()).toEqual({ erased: 1, held: 0, live: 0, more: false });
  });

  it('REQ-581: one fresh worker must cover every feature required by a pinned child', async () => {
    const h = await startRecoveryApi({ env: environment });
    try {
      const { source } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(`UPDATE runs SET secret_pins = '{"TOKEN":7}' WHERE id = $1`, [source]);
      await h.tdb.pool.query(
        `INSERT INTO worker_presence (owner, worker_version, features, seen_at)
         VALUES ('secrets-only', 'test', $1, now()), ('all-features', 'test', $2, '-infinity')`,
        [
          [recoveryCeilingFeature(1000), 'secret_refs'],
          [...recoveryFeatures, 'secret_refs'],
        ],
      );
      const preview = () =>
        h.app.inject({ method: 'GET', url: `/runs/${source}/recover`, headers: AUTH });
      expect(RecoveryPreview.parse((await preview()).json())).toMatchObject({
        outcome: 'ineligible',
      });
      const refused = await recover(source, h);
      expect(refused.statusCode, refused.body).toBe(409);
      expect((await h.tdb.pool.query('SELECT 1 FROM run_recoveries')).rowCount).toBe(0);

      await h.tdb.pool.query(
        "UPDATE worker_presence SET seen_at = now() WHERE owner = 'all-features'",
      );
      expect(RecoveryPreview.parse((await preview()).json())).toMatchObject({
        outcome: 'eligible',
      });
      expect((await recover(source, h)).statusCode).toBe(202);
    } finally {
      await h.close();
    }
  });

  it('REQ-581: previews recovery from committed evidence without creating a child', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool, { gate: true });
    const preview = () =>
      api.app.inject({ method: 'GET', url: `/runs/${source}/recover`, headers: AUTH });
    await api.tdb.pool.query(
      `UPDATE steps SET idempotency_key = run_id || ':' || step_seq
       WHERE run_id = $1 AND status = 'failed'`,
      [source],
    );
    const notify = { support: 'honoured', source: 'node_type', by: 'notify' } as const;
    expect(RecoveryPreview.parse((await preview()).json())).toEqual({
      outcome: 'ineligible',
      reason: 'unknown_dispatch_outcome',
      impact: {
        carried: [{ node_id: 'first', step_seq: 1, badge: notify }],
        runs_again: [],
        gates_asked_again: [],
        blocked: [
          { node_id: 'retry', step_seq: 4, badge: notify, reason: 'unknown_dispatch_outcome' },
        ],
      },
    });
    await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1 AND step_seq = 4', [source]);
    await api.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
       VALUES ($1, 4, 'retry', 'notify', 'dispatching', $1 || ':4')`,
      [source],
    );
    await api.tdb.pool.query(
      `UPDATE steps SET status = 'failed', dispatch_state = 'no_effect', finished_at = now()
       WHERE run_id = $1 AND step_seq = 4`,
      [source],
    );
    const eligible = await preview();
    expect(eligible.headers['cache-control']).toBe('no-store');
    expect(RecoveryPreview.parse(eligible.json())).toEqual({
      outcome: 'eligible',
      restart: { node_id: 'retry', step_seq: 4 },
      gate: { node_id: 'gate', step_seq: 2, action: 'reask' },
      carried_step_count: 3,
      skipped_effects: [],
      remaining_steps: 3,
      impact: {
        carried: [{ node_id: 'first', step_seq: 1, badge: notify }],
        runs_again: [{ node_id: 'retry', step_seq: 4, badge: notify }],
        gates_asked_again: [{ node_id: 'gate', step_seq: 2, action: 'reask' }],
        blocked: [],
      },
    });
    expect(
      (await api.tdb.pool.query('SELECT 1 FROM run_recoveries WHERE source_run_id = $1', [source]))
        .rowCount,
    ).toBe(0);
  });

  it('REQ-582: a blocked step keeps recovery refused, and the refusal body carries no impact lists', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    await api.tdb.pool.query(
      `UPDATE steps SET idempotency_key = run_id || ':' || step_seq
       WHERE run_id = $1 AND status = 'failed'`,
      [source],
    );
    const preview = RecoveryPreview.parse(
      (
        await api.app.inject({ method: 'GET', url: `/runs/${source}/recover`, headers: AUTH })
      ).json(),
    );
    expect(preview).toMatchObject({
      outcome: 'ineligible',
      impact: { blocked: [{ node_id: 'retry', step_seq: 2, reason: 'unknown_dispatch_outcome' }] },
    });
    const refused = await recover(source);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toEqual({
      error: {
        code: 'unknown_dispatch_outcome',
        message: `Run ${source} is ineligible for recovery (unknown_dispatch_outcome)`,
      },
    });
    expect(
      (await api.tdb.pool.query('SELECT 1 FROM run_recoveries WHERE source_run_id = $1', [source]))
        .rowCount,
    ).toBe(0);
  });

  it('REQ-582: the preview badges a carried connection step with its current declaration', async () => {
    const h = await startRecoveryApi({
      env: {
        ...environment,
        RELAY_SECRETS: 'true',
        RELAY_CONNECTIONS: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      },
    });
    try {
      await h.tdb.pool.query(
        "UPDATE worker_presence SET features = array_append(features, 'connection_refs')",
      );
      const put = await h.app.inject({
        method: 'PUT',
        url: '/connections/CRM',
        headers: { ...AUTH, 'content-type': 'application/json' },
        payload: JSON.stringify({
          type: 'bearer',
          config: {},
          secrets: { token: 'tok_test_only' },
          allowed_origins: ['https://crm.example'],
          idempotency: 'not_honoured',
        }),
      });
      expect(put.statusCode, put.body).toBe(201);
      const { source } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(
        `UPDATE runs SET connection_pins = '{"CRM":1}', definition_snapshot = jsonb_set(
             definition_snapshot, '{nodes,0}',
             '{"id":"first","type":"http_request","next":"retry","params":{"method":"POST",
               "url":"https://crm.example/notes","headers":{"Authorization":{"$connection":"CRM"}}}}')
         WHERE id = $1`,
        [source],
      );
      await h.tdb.pool.query(
        "UPDATE steps SET node_type = 'http_request' WHERE run_id = $1 AND step_seq = 1",
        [source],
      );
      const preview = await h.app.inject({
        method: 'GET',
        url: `/runs/${source}/recover`,
        headers: AUTH,
      });
      expect(RecoveryPreview.parse(preview.json())).toMatchObject({
        outcome: 'eligible',
        impact: {
          carried: [
            {
              node_id: 'first',
              step_seq: 1,
              badge: { support: 'not_honoured', source: 'connection', by: 'CRM' },
            },
          ],
          runs_again: [{ node_id: 'retry', step_seq: 2 }],
          blocked: [],
        },
      });
    } finally {
      await h.close();
    }
  });

  it('REQ-581: a run holding a code step is recoverable only with the extension catalog and a worker declaring code_step', async () => {
    const withCode = await startRecoveryApi({ env: { ...environment, RELAY_EXT_CATALOG: 'true' } });
    try {
      const make = async (pool: typeof api.tdb.pool) => {
        const { source } = await failedRecoverySource(pool);
        // The carried first step becomes a code step, in the snapshot and in its recorded row.
        await pool.query(
          `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,0}',
             (definition_snapshot #> '{nodes,0}') || $2::jsonb)
           WHERE id = $1`,
          [
            source,
            JSON.stringify({
              type: 'code',
              params: {
                language: 'javascript',
                source: 'return { notification_id: "x" };',
                input: {},
                output_schema: { type: 'object' },
              },
            }),
          ],
        );
        await pool.query(
          `UPDATE steps SET node_type = 'code', idempotency_key = NULL
           WHERE run_id = $1 AND step_seq = 1`,
          [source],
        );
        return source;
      };
      const preview = async (h: ApiHarness, source: string) =>
        RecoveryPreview.parse(
          (
            await h.app.inject({ method: 'GET', url: `/runs/${source}/recover`, headers: AUTH })
          ).json(),
        );
      const source = await make(withCode.tdb.pool);
      // The fixture's worker can't run code steps, so no live worker could run the child (D-1222).
      expect(await preview(withCode, source)).toEqual({
        outcome: 'ineligible',
        reason: 'worker_step_ceiling_unverified',
      });
      await withCode.tdb.pool.query(
        `UPDATE worker_presence SET features = features || '{code_step}'::text[]
         WHERE owner = 'recovery-test-worker'`,
      );
      expect(await preview(withCode, source)).toMatchObject({
        outcome: 'eligible',
        restart: { node_id: 'retry', step_seq: 2 },
        carried_step_count: 1,
      });
      expect(await preview(api, await make(api.tdb.pool))).toEqual({
        outcome: 'ineligible',
        reason: 'invalid_boundary',
      });
    } finally {
      await withCode.close();
    }
  });

  it('REQ-581: refuses non-failed runs and requires explicit confirmation', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    await api.tdb.pool.query(`UPDATE runs SET status = 'succeeded' WHERE id = $1`, [source]);
    expect((await recover(source)).statusCode).toBe(409);
    expect((await recover(source, api, { confirm: false })).statusCode).toBe(400);
    expect((await recover(source, api, { confirm: true, input: {} })).statusCode).toBe(400);
  });

  it('REQ-581: a worker lacking the feature cannot claim or reclaim the child', async () => {
    const h = await startRecoveryApi({ env: environment });
    try {
      const { source } = await failedRecoverySource(h.tdb.pool);
      const child = RecoveryChild.parse((await recover(source, h)).json()).run_id;
      const jobs = createJobRepository(h.db);
      expect(await jobs.claimNext('old', 5_000, [])).toBeNull();
      expect(
        await jobs.claimNext('wrong-ceiling', 5_000, [
          'failed_run_recovery',
          recoveryCeilingFeature(51),
        ]),
      ).toBeNull();
      expect(await jobs.claimNext('capable', 5_000, recoveryFeatures)).toMatchObject({
        lease: { runId: child },
      });
      await h.tdb.pool.query(
        `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
        [child],
      );
      expect(await jobs.claimNext('old', 5_000, [])).toBeNull();
      expect(await jobs.claimNext('capable-again', 5_000, recoveryFeatures)).toMatchObject({
        lease: { runId: child, reclaimed: true },
      });
    } finally {
      await h.close();
    }
  });

  it('REQ-581: queue admission refuses a new child and returns an existing child at capacity', async () => {
    const h = await startRecoveryApi({ env: { ...environment, RELAY_MAX_READY_JOBS: '1' } });
    try {
      const first = await failedRecoverySource(h.tdb.pool);
      const second = await failedRecoverySource(h.tdb.pool);
      const initial = await recover(first.source, h);
      expect(initial.statusCode, initial.body).toBe(202);
      const refused = await recover(second.source, h);
      expect(refused.statusCode).toBe(503);
      expect(refused.headers['retry-after']).toBe('30');
      expect(refused.json()).toMatchObject({ error: { code: 'queue_full' } });
      const replay = await recover(first.source, h);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(initial.json());
      expect((await h.tdb.pool.query('SELECT 1 FROM run_recoveries')).rowCount).toBe(1);
      expect(await h.metrics.registry.getSingleMetricAsString('relay_queue_full_total')).toContain(
        'relay_queue_full_total{trigger_type="recovery"} 1',
      );
    } finally {
      await h.close();
    }
  });

  it('REQ-581: the claim drill leaves no worker lease that can veto later recoveries', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    const preview = await api.app.inject({
      method: 'GET',
      url: `/runs/${source}/recover`,
      headers: AUTH,
    });
    expect(RecoveryPreview.parse(preview.json())).toMatchObject({ outcome: 'eligible' });
  });

  it('REQ-581: child creation respects a concurrent edit that moves the workflow to draft', async () => {
    const { source, workflow } = await failedRecoverySource(api.tdb.pool);
    const edit = await api.tdb.pool.connect();
    try {
      await edit.query('BEGIN');
      const editPid = (await edit.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;
      await edit.query(
        `UPDATE workflows SET status = 'draft', published_version = NULL WHERE id = $1`,
        [workflow],
      );
      const request = recover(source);
      try {
        // Found as the child insert the edit blocks, by the statement's start, so its length
        // against the 1024-byte pg_stat_activity cut doesn't matter (#799).
        await expect
          .poll(
            async () =>
              (
                await api.tdb.pool.query(
                  `SELECT 1 FROM pg_stat_activity
                    WHERE $1::int = ANY (pg_blocking_pids(pid))
                      AND ltrim(query, E' \\n') LIKE 'INSERT INTO runs %'`,
                  [editPid],
                )
              ).rowCount,
            { timeout: 3_000 },
          )
          .toBe(1);
      } finally {
        await edit.query('COMMIT');
      }
      const refused = await request;
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'workflow_not_published' } });
      expect(
        (
          await api.tdb.pool.query('SELECT 1 FROM run_recoveries WHERE source_run_id = $1', [
            source,
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      edit.release();
    }
  });

  it('REQ-581: preview and confirmation require the source workflow trigger scope and workspace', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    await api.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_recovery_other', $1, 'Other')`,
      [DEFAULT_ORG_ID],
    );
    const other = await failedRecoverySource(api.tdb.pool, { workspaceId: 'ws_recovery_other' });
    const keys = createApiKeyRepository(api.db, DEFAULT_SCOPE);
    for (const [scope, expected] of [
      ['runs:read', 403],
      ['runs:write', 200],
    ] as const) {
      const minted = mintApiKey('test');
      await keys.create({
        id: `key_recovery_${scope}`,
        name: scope,
        prefix: minted.prefix,
        secretSha256: minted.secretSha256,
        scopes: [scope],
        createdByUserId: null,
        expiresAt: null,
      });
      const headers = { authorization: `Bearer ${minted.key}` };
      const preview = await api.app.inject({
        method: 'GET',
        url: `/runs/${source}/recover`,
        headers,
      });
      expect(preview.statusCode, preview.body).toBe(expected);
      const forbidden = await api.app.inject({
        method: 'POST',
        url: `/runs/${scope === 'runs:read' ? source : other.source}/recover`,
        headers,
        payload: { confirm: true },
      });
      expect(forbidden.statusCode, forbidden.body).toBe(scope === 'runs:read' ? 403 : 404);
    }
  });

  it('REQ-581: the snapshot, workflow version and secret pins come from the source', async () => {
    const h = await startRecoveryApi({ env: environment });
    try {
      await h.tdb.pool.query(
        "UPDATE worker_presence SET features = array_append(features, 'secret_refs')",
      );
      const { source, workflow } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(
        `UPDATE runs SET secret_pins = '{"TOKEN":7}', definition_snapshot =
             jsonb_set(definition_snapshot, '{nodes,1,params,headers}', '{"Authorization":{"$secret":"TOKEN"}}')
         WHERE id = $1`,
        [source],
      );
      await h.tdb.pool.query(
        `INSERT INTO workflow_versions (workflow_id, workspace_id, version, definition)
         SELECT id, workspace_id, 2, definition FROM workflows WHERE id = $1`,
        [workflow],
      );
      await h.tdb.pool.query('UPDATE workflows SET published_version = 2 WHERE id = $1', [
        workflow,
      ]);
      const result = await recover(source, h);
      expect(result.statusCode, result.body).toBe(202);
      const child = RecoveryChild.parse(result.json()).run_id;
      const { rows } = await h.tdb.pool.query(
        `SELECT dest.workflow_version, dest.secret_pins, dest.required_features,
           dest.definition_snapshot = src.definition_snapshot AS same_snapshot
         FROM runs dest JOIN runs src ON src.id = dest.recovery_of WHERE dest.id = $1`,
        [child],
      );
      expect(rows).toEqual([
        {
          workflow_version: 1,
          secret_pins: { TOKEN: 7 },
          same_snapshot: true,
          required_features: [...recoveryFeatures, 'secret_refs'],
        },
      ]);
    } finally {
      await h.close();
    }
  });

  it('REQ-416: route pins come from the source, so the child calls the route versions the source used', async () => {
    const h = await startRecoveryApi({ env: environment });
    try {
      const { source } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(`UPDATE runs SET route_pins = '{"smart":3}' WHERE id = $1`, [source]);
      const result = await recover(source, h);
      expect(result.statusCode, result.body).toBe(202);
      const child = RecoveryChild.parse(result.json()).run_id;
      const { rows } = await h.tdb.pool.query('SELECT route_pins FROM runs WHERE id = $1', [child]);
      expect(rows).toEqual([{ route_pins: { smart: 3 } }]);
    } finally {
      await h.close();
    }
  });

  it('REQ-384: a key for another tenant can’t preview or recover a tenant’s run; its own key can, and so can any key for an untenanted run', async () => {
    const h = await startRecoveryApi({
      env: {
        ...environment,
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 6).toString('base64'),
        RELAY_SECRET_BINDINGS: 'true',
      },
    });
    try {
      await h.tdb.pool.query(
        "UPDATE worker_presence SET features = features || ARRAY['secret_refs', 'secret_bindings']",
      );
      const { source } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(
        `UPDATE runs SET secret_binding = '{"tenant":"acme","aliases":{}}' WHERE id = $1`,
        [source],
      );
      const keys = createApiKeyRepository(h.db, DEFAULT_SCOPE);
      const headersFor = async (tenant: string) => {
        const minted = mintApiKey('test');
        await keys.create({
          id: `key_recovery_${tenant}`,
          name: tenant,
          prefix: minted.prefix,
          secretSha256: minted.secretSha256,
          scopes: ['runs:read', 'runs:write'],
          createdByUserId: null,
          expiresAt: null,
          tenant,
        });
        return { authorization: `Bearer ${minted.key}` };
      };
      const globex = await headersFor('globex');
      const acme = await headersFor('acme');
      // The preview is refused as the confirmation is, so its impact list stays unread.
      const otherPreview = await h.app.inject({
        method: 'GET',
        url: `/runs/${source}/recover`,
        headers: globex,
      });
      expect(otherPreview.statusCode, otherPreview.body).toBe(404);
      expect(otherPreview.json()).toMatchObject({ error: { code: 'not_found' } });
      const other = await h.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: globex,
        payload: { confirm: true },
      });
      expect(other.statusCode, other.body).toBe(404);
      const ownPreview = await h.app.inject({
        method: 'GET',
        url: `/runs/${source}/recover`,
        headers: acme,
      });
      expect(ownPreview.statusCode, ownPreview.body).toBe(200);
      expect(RecoveryPreview.parse(ownPreview.json())).toMatchObject({ outcome: 'eligible' });
      const own = await h.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: acme,
        payload: { confirm: true },
      });
      expect(own.statusCode, own.body).toBe(202);

      // An untenanted run stays recoverable by a tenant key (D-2903): the child keeps the
      // source's shared secrets and gains no tenant, as the source had none.
      const { source: shared } = await failedRecoverySource(h.tdb.pool);
      const sharedPreview = await h.app.inject({
        method: 'GET',
        url: `/runs/${shared}/recover`,
        headers: acme,
      });
      expect(sharedPreview.statusCode, sharedPreview.body).toBe(200);
      const recovered = await h.app.inject({
        method: 'POST',
        url: `/runs/${shared}/recover`,
        headers: acme,
        payload: { confirm: true },
      });
      expect(recovered.statusCode, recovered.body).toBe(202);
      const child = await h.tdb.pool.query<{ secret_binding: unknown }>(
        'SELECT secret_binding FROM runs WHERE recovery_of = $1',
        [shared],
      );
      expect(child.rows).toEqual([{ secret_binding: null }]);
    } finally {
      await h.close();
    }
  });

  it('REQ-384: a tenant’s secret binding comes from the source, and the child needs secret_bindings', async () => {
    const h = await startRecoveryApi({ env: environment });
    try {
      await h.tdb.pool.query(
        "UPDATE worker_presence SET features = features || ARRAY['secret_refs', 'secret_bindings']",
      );
      const { source } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(
        `UPDATE runs SET secret_pins = '{"TOKEN":7}',
           secret_binding = '{"tenant":"acme","aliases":{"TOKEN":"TOKEN_ACME"}}',
           required_features = ARRAY['secret_bindings', 'secret_refs'],
           definition_snapshot = jsonb_set(definition_snapshot, '{nodes,1,params,headers}',
             '{"Authorization":{"$secret":"TOKEN"}}')
         WHERE id = $1`,
        [source],
      );
      const result = await recover(source, h);
      expect(result.statusCode, result.body).toBe(202);
      const child = RecoveryChild.parse(result.json()).run_id;
      const { rows } = await h.tdb.pool.query<{
        secret_binding: unknown;
        required_features: string[];
      }>('SELECT secret_binding, required_features FROM runs WHERE id = $1', [child]);
      expect(rows[0]?.secret_binding).toEqual({ tenant: 'acme', aliases: { TOKEN: 'TOKEN_ACME' } });
      expect(rows[0]?.required_features).toEqual(
        expect.arrayContaining(['secret_bindings', 'secret_refs']),
      );
    } finally {
      await h.close();
    }
  });

  it('REQ-460: connection pins come from the source, and the child needs connection_refs', async () => {
    const h = await startRecoveryApi({ env: environment });
    try {
      await h.tdb.pool.query(
        "UPDATE worker_presence SET features = array_append(features, 'connection_refs')",
      );
      const { source } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(
        `UPDATE runs SET connection_pins = '{"crm":3}', definition_snapshot =
             jsonb_set(definition_snapshot, '{nodes,1,params,headers}', '{"Authorization":{"$connection":"crm"}}')
         WHERE id = $1`,
        [source],
      );
      const result = await h.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: AUTH,
        payload: { confirm: true },
      });
      expect(result.statusCode, result.body).toBe(202);
      const child = RecoveryChild.parse(result.json()).run_id;
      const { rows } = await h.tdb.pool.query(
        'SELECT connection_pins, required_features FROM runs WHERE id = $1',
        [child],
      );
      expect(rows).toEqual([
        {
          connection_pins: { crm: 3 },
          required_features: ['connection_refs', ...recoveryFeatures],
        },
      ]);
    } finally {
      await h.close();
    }
  });

  it.each(['oauth2_connections', 'oauth2_consent'])(
    'REQ-466: a child of a run that pinned an oauth2 version still needs %s',
    async (feature) => {
      const h = await startRecoveryApi({ env: environment });
      try {
        await h.tdb.pool.query(
          `UPDATE worker_presence SET features = features || '{connection_refs,${feature}}'`,
        );
        const { source } = await failedRecoverySource(h.tdb.pool);
        await h.tdb.pool.query(
          `UPDATE runs SET connection_pins = '{"crm":3}',
             required_features = '{connection_refs,${feature}}', definition_snapshot =
             jsonb_set(definition_snapshot, '{nodes,1,params,headers}', '{"Authorization":{"$connection":"crm"}}')
         WHERE id = $1`,
          [source],
        );
        const result = await h.app.inject({
          method: 'POST',
          url: `/runs/${source}/recover`,
          headers: AUTH,
          payload: { confirm: true },
        });
        expect(result.statusCode, result.body).toBe(202);
        const child = RecoveryChild.parse(result.json()).run_id;
        const { rows } = await h.tdb.pool.query(
          'SELECT required_features FROM runs WHERE id = $1',
          [child],
        );
        expect(rows).toEqual([
          {
            required_features: ['connection_refs', feature, ...recoveryFeatures].sort(),
          },
        ]);
      } finally {
        await h.close();
      }
    },
  );

  it('REQ-581: the recovering operator cannot approve the child fresh gate', async () => {
    const h = await startRecoveryApi({
      env: { ...environment, RELAY_NO_SELF_APPROVAL: 'true', RELAY_LOCAL_LOGIN: 'true' },
    });
    try {
      const { source } = await failedRecoverySource(h.tdb.pool, { gate: true });
      const users = createUserAdminService({
        uow: createUnitOfWork(h.db, (ex) => ({
          users: createUserRepository(ex),
          audit: createAuditRepository(ex),
        })),
        hasher: {
          hash: () => Promise.reject(new Error('unused')),
          verify: () => Promise.resolve(false),
        },
      });
      async function member(name: string) {
        const result = await users.createSsoOnly({
          email: `${name}@example.com`,
          displayName: null,
          orgId: DEFAULT_ORG_ID,
          orgRole: 'member',
          workspaceId: DEFAULT_SCOPE.workspaceId,
          workspaceRole: 'admin',
        });
        if (!result.ok) throw new Error(result.error.message);
        const minted = mintSessionToken();
        await createSessionRepository(h.db).create({
          id: `ses_recovery_${name}`,
          tokenSha256: hashSessionToken(minted.token),
          userId: result.value.userId,
          method: 'oidc',
          expiresAt: new Date(Date.now() + 60_000),
          userAgent: null,
        });
        return {
          id: result.value.userId,
          headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
        };
      }
      const starter = await member('starter');
      const recovering = await member('recovering');
      await h.tdb.pool.query('UPDATE runs SET triggered_by_user_id = $1 WHERE id = $2', [
        starter.id,
        source,
      ]);
      const result = await h.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: recovering.headers,
        payload: { confirm: true },
      });
      expect(result.statusCode, result.body).toBe(202);
      const child = RecoveryChild.parse(result.json()).run_id;
      const claim = await createJobRepository(h.db).claimNext('test', 60_000, recoveryFeatures);
      if (claim === null) throw new Error('child could not be claimed');
      await worker(h.db).pause(claim.lease, 'apr_recovery_no_self', 'gate', 4);
      const decide = (headers: Record<string, string>) =>
        h.app.inject({
          method: 'POST',
          url: '/approvals/apr_recovery_no_self/approve',
          headers,
          payload: {},
        });
      expect((await decide(recovering.headers)).statusCode).toBe(403);
      const parked = await h.tdb.pool.query(
        `SELECT a.status, j.state, r.triggered_by_user_id FROM approvals a
         JOIN jobs j ON j.run_id = a.run_id JOIN runs r ON r.id = a.run_id WHERE a.run_id = $1`,
        [child],
      );
      expect(parked.rows).toEqual([
        { status: 'pending', state: 'parked', triggered_by_user_id: recovering.id },
      ]);
      expect((await decide(starter.headers)).statusCode).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('REQ-581: copies a nonempty prefix under the production API role', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    const login = `relay_recovery_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await api.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
    const url = new URL(api.tdb.url);
    url.username = login;
    url.password = password;
    const roleApi = await startApi({
      database: api.tdb,
      purgeLogin: false,
      env: { ...environment, DATABASE_URL: url.toString() },
    });
    try {
      const response = await recover(source, roleApi);
      expect(response.statusCode, response.body).toBe(202);
      const child = RecoveryChild.parse(response.json()).run_id;
      expect(
        (
          await api.tdb.pool.query(
            `SELECT 1 FROM steps JOIN jobs USING (run_id) WHERE run_id = $1 AND carried_from_run_id = $2 AND state = 'ready'`,
            [child, source],
          )
        ).rowCount,
      ).toBe(1);
      await expect(
        roleApi.db.transaction().execute(async (tx) => {
          await sql`SELECT set_config('relay.workspace_id', 'ws_other', true)`.execute(tx);
          return sql`SELECT relay_copy_recovery_prefix(${source}, ${child})`.execute(tx);
        }),
      ).rejects.toThrow('invalid recovery prefix or destination');
      await expect(
        roleApi.db
          .insertInto('steps')
          .values({
            run_id: child,
            step_seq: 99,
            node_id: 'retry',
            node_type: 'notify',
            status: 'succeeded',
          })
          .execute(),
      ).rejects.toThrow('permission denied');
    } finally {
      await roleApi.close();
      await api.tdb.pool.query(`DROP ROLE ${login}`);
    }
  });

  it('REQ-581: a failed re-ask keeps the literal prompt and saved target after ancestor retention', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool, { gate: true });
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    await api.tdb.pool.query('DELETE FROM runs WHERE id = $1', [source]);
    await api.tdb.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id = $1`, [child]);
    await api.tdb.pool.query(
      `UPDATE runs SET status = 'failed', steps_executed = 4, finished_at = now() WHERE id = $1`,
      [child],
    );
    await api.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
       VALUES ($1, 4, 'gate', 'approval', 'failed', now())`,
      [child],
    );
    const preview = await api.app.inject({
      method: 'GET',
      url: `/runs/${child}/recover`,
      headers: AUTH,
    });
    expect(RecoveryPreview.parse(preview.json())).toMatchObject({
      outcome: 'eligible',
      gate: { action: 'restart', step_seq: 4, node_id: 'gate' },
      carried_step_count: 3,
      continuation_node_id: 'retry',
      remaining_steps: 3,
    });
    const again = RecoveryChild.parse((await recover(child)).json()).run_id;
    const { rows } = await api.tdb.pool.query(
      `SELECT r.recovery_continuation, s.carried_from_run_id, s.approval_message
       FROM runs r JOIN steps s ON s.run_id = r.id WHERE r.id = $1 AND s.step_seq = 2`,
      [again],
    );
    expect(rows).toEqual([
      {
        recovery_continuation: {
          gateStepSeq: 4,
          gateNodeId: 'gate',
          message: 'Approve {{literal}} for A',
          targetNodeId: 'retry',
        },
        carried_from_run_id: source,
        approval_message: 'Approve {{literal}} for A',
      },
    ]);
  });

  it('REQ-581: dispatch by an older worker invalidates prior no-effect evidence', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    // A worker from before recovery still uses the same dispatch and result checkpoints.
    // It leaves the evidence untouched when dispatching a retry and checkpointing its result.
    await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1 AND step_seq = 2', [source]);
    await api.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
       VALUES ($1, 2, 'retry', 'notify', 'dispatching', $1 || ':2')`,
      [source],
    );
    await api.tdb.pool.query(
      `UPDATE steps SET status = 'failed', dispatch_state = 'no_effect', finished_at = now()
       WHERE run_id = $1 AND step_seq = 2`,
      [source],
    );
    await api.tdb.pool.query(
      `UPDATE steps SET status = 'retry_wait', next_attempt_at = now() WHERE run_id = $1 AND step_seq = 2`,
      [source],
    );
    await api.tdb.pool.query(
      `UPDATE steps SET status = 'dispatching', attempt = 2 WHERE run_id = $1 AND step_seq = 2`,
      [source],
    );
    // The first lease may have sent. The replacement fails before it sends under attempt 2.
    await api.tdb.pool.query(
      `UPDATE steps SET status = 'failed', error = '{"code":"destination_blocked","message":"before send"}'
       WHERE run_id = $1 AND step_seq = 2`,
      [source],
    );
    const result = await recover(source);
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json()).toMatchObject({ error: { code: 'unknown_dispatch_outcome' } });
    expect(
      (await api.tdb.pool.query('SELECT 1 FROM run_recoveries WHERE source_run_id = $1', [source]))
        .rowCount,
    ).toBe(0);
  });

  it('REQ-581: dispatch evidence cannot be written onto an already failed step', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    await expect(
      api.db.transaction().execute(async (tx) => {
        await sql`SET LOCAL ROLE relay_api`.execute(tx);
        await sql`SELECT set_config('relay.workspace_id', 'ws_default', true)`.execute(tx);
        return sql`UPDATE steps SET dispatch_state = 'no_effect'
        WHERE run_id = ${source} AND status = 'failed'`.execute(tx);
      }),
    ).rejects.toThrow('invalid dispatch evidence transition');
  });

  it('REQ-581: prefix copy independently rejects a keyed boundary lacking no-effect proof', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    await api.tdb.pool.query('DELETE FROM jobs WHERE run_id = $1', [child]);
    await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1', [child]);
    await api.tdb.pool.query(
      `UPDATE steps SET idempotency_key = run_id || ':2' WHERE run_id = $1 AND step_seq = 2`,
      [source],
    );
    await expect(
      api.db.transaction().execute(async (tx) => {
        await sql`SELECT set_config('relay.workspace_id', 'ws_default', true)`.execute(tx);
        return sql`SELECT relay_copy_recovery_prefix(${source}, ${child})`.execute(tx);
      }),
    ).rejects.toThrow('invalid recovery prefix or destination');
  });

  it('REQ-581: dispatch and carried-step constraints are validated after migration', async () => {
    const { rows } = await api.tdb.pool.query(
      `SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'steps'::regclass
        AND conname IN ('steps_carried_check', 'steps_dispatch_state_check') ORDER BY conname`,
    );
    expect(rows).toEqual([
      { conname: 'steps_carried_check', convalidated: true },
      { conname: 'steps_dispatch_state_check', convalidated: true },
    ]);
  });

  it('REQ-581: retains origin across recovery chains and reserves a source after its child is purged', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool);
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    await api.tdb.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id = $1`, [child]);
    await api.tdb.pool.query(
      `UPDATE runs SET status = 'failed', steps_executed = 2, finished_at = now() WHERE id = $1`,
      [child],
    );
    await api.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
      VALUES ($1, 2, 'retry', 'notify', 'failed', now())`,
      [child],
    );
    const descendant = RecoveryChild.parse((await recover(child)).json()).run_id;
    await api.tdb.pool.query(`DELETE FROM runs WHERE id = $1`, [child]);
    expect((await recover(source)).statusCode).toBe(409);
    const { rows } = await api.tdb.pool.query(
      `SELECT carried_from_run_id, carried_from_step_seq FROM steps WHERE run_id = $1`,
      [descendant],
    );
    expect(rows).toEqual([{ carried_from_run_id: source, carried_from_step_seq: 1 }]);
  });
});

describe('REQ-481: recovery of a checked-first send', () => {
  const preview = (source: string) =>
    api.app.inject({ method: 'GET', url: `/runs/${source}/recover`, headers: AUTH });
  const copy = (source: string, child: string) =>
    api.db.transaction().execute(async (tx) => {
      await sql`SELECT set_config('relay.workspace_id', 'ws_default', true)`.execute(tx);
      return sql`SELECT relay_copy_recovery_prefix(${source}, ${child})`.execute(tx);
    });
  // A confirmed child, emptied again so the prefix copy can be re-run against altered evidence.
  async function emptiedChild(source: string): Promise<string> {
    const child = RecoveryChild.parse((await recover(source)).json()).run_id;
    await api.tdb.pool.query('DELETE FROM jobs WHERE run_id = $1', [child]);
    await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1', [child]);
    return child;
  }

  it('REQ-481: previews a restart at the lookup and lists the send as checked first', async () => {
    const { source } = await checkedFirstRecoverySource(api.tdb.pool);
    const response = await preview(source);
    expect(response.statusCode, response.body).toBe(200);
    const order = { support: 'honoured', source: 'node_type', by: 'order_action' } as const;
    expect(RecoveryPreview.parse(response.json())).toEqual({
      outcome: 'eligible',
      restart: { node_id: 'refund_lookup', step_seq: 2 },
      carried_step_count: 1,
      skipped_effects: [],
      gate: { node_id: 'gate', step_seq: 1, action: 'reask' },
      remaining_steps: 5,
      impact: {
        carried: [],
        runs_again: [
          { node_id: 'refund_lookup', step_seq: 2, badge: null },
          { node_id: 'refund_check', step_seq: 3, badge: null },
          { node_id: 'refund', step_seq: 4, badge: order, checked_first: true },
        ],
        gates_asked_again: [{ node_id: 'gate', step_seq: 1, action: 'reask' }],
        blocked: [],
      },
    });
  });

  it('REQ-481: the child carries the prefix before the lookup and re-asks the gate there', async () => {
    const { source } = await checkedFirstRecoverySource(api.tdb.pool);
    const response = await recover(source);
    expect(response.statusCode, response.body).toBe(202);
    const child = RecoveryChild.parse(response.json()).run_id;
    const run = await api.tdb.pool.query(
      `SELECT current_node_id, steps_executed, recovery_continuation FROM runs WHERE id = $1`,
      [child],
    );
    expect(run.rows).toEqual([
      {
        current_node_id: 'gate',
        steps_executed: 1,
        recovery_continuation: {
          gateStepSeq: 2,
          gateNodeId: 'gate',
          message: 'Refund?',
          targetNodeId: 'refund_lookup',
        },
      },
    ]);
    const steps = await api.tdb.pool.query(
      'SELECT step_seq, node_id, carried_from_step_seq FROM steps WHERE run_id = $1',
      [child],
    );
    expect(steps.rows).toEqual([{ step_seq: 1, node_id: 'gate', carried_from_step_seq: 1 }]);
    const link = await api.tdb.pool.query(
      'SELECT boundary_seq FROM run_recoveries WHERE source_run_id = $1',
      [source],
    );
    expect(link.rows).toEqual([{ boundary_seq: 2 }]);
  });

  it('REQ-481: prefix copy refuses a restart that is not a GET lookup and its check right before the failed send', async () => {
    // $1 is the source, $2 the emptied child. Snapshot edits apply to both, as the child copies it.
    const forged = [
      // The boundary moved to the check.
      `UPDATE run_recoveries SET boundary_seq = 3 WHERE source_run_id = $1 AND child_run_id = $2`,
      // The lookup is no longer a read.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,1,params,method}', '"POST"') WHERE id IN ($1, $2)`,
      // The lookup no longer leads to the condition.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,1,next}', '"done"') WHERE id IN ($1, $2)`,
      // The condition no longer leads to the failed send.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,2,on_true}', '"done"') WHERE id IN ($1, $2)`,
      // The condition sends on both branches.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,2,on_false}', '"refund"') WHERE id IN ($1, $2)`,
      // The condition names the lookup only as text, outside a template.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,2,params,left}', '"nodes.refund_lookup.output.body.status"') WHERE id IN ($1, $2)`,
      // The condition reads another node whose id starts with the lookup's.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,2,params,left}', '"{{nodes.refund_lookup2.output.body.status}}"') WHERE id IN ($1, $2)`,
      // The step at the boundary is not an HTTP request.
      `UPDATE steps SET node_type = 'notify' WHERE run_id = $1 AND step_seq = 2`,
      // The check before the send did not succeed.
      `UPDATE steps SET status = 'failed' WHERE run_id = $1 AND step_seq = 3`,
      // A later step exists after the failed send.
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
        VALUES ($1, 5, 'done', 'notify', 'failed', now())`,
      // The child's snapshot differs from the source's.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{name}', '"Other"') WHERE id = $2 AND recovery_of = $1`,
      // The re-asked gate continues to the send, not to the lookup.
      `UPDATE runs SET recovery_continuation = jsonb_set(recovery_continuation, '{targetNodeId}', '"refund"') WHERE id = $2 AND recovery_of = $1`,
      // The child starts at the send.
      `UPDATE runs SET current_node_id = 'refund', recovery_continuation = NULL WHERE id = $2 AND recovery_of = $1`,
      // The continuation names a step that isn't an approval, so the worker never follows it.
      `UPDATE runs SET current_node_id = 'refund', recovery_continuation = jsonb_set(recovery_continuation, '{gateNodeId}', '"refund"') WHERE id = $2 AND recovery_of = $1`,
      // The condition has a next of its own.
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{nodes,2,next}', '"done"') WHERE id IN ($1, $2)`,
    ];
    const accepted: string[] = [];
    for (const statement of forged) {
      const { source } = await checkedFirstRecoverySource(api.tdb.pool);
      const child = await emptiedChild(source);
      if (statement.includes('boundary_seq = 3')) {
        await api.tdb.pool.query('UPDATE runs SET steps_executed = 2 WHERE id = $1', [child]);
      }
      await api.tdb.pool.query(statement, statement.includes('$2') ? [source, child] : [source]);
      const refused = await copy(source, child).then(
        () => null,
        (err: unknown) => String(err),
      );
      if (refused?.includes('invalid recovery prefix or destination') !== true) {
        accepted.push(statement);
      }
    }
    expect(accepted).toEqual([]);
    // The untouched evidence copies, and so does a lookup read in `right` and a child that starts
    // at the lookup itself with no gate to re-ask.
    const allowed = [
      null,
      `UPDATE runs SET definition_snapshot = jsonb_set(jsonb_set(definition_snapshot,
          '{nodes,2,params,left}', '"refunded"'),
          '{nodes,2,params,right}', '"{{ nodes.refund_lookup.output.body.status }}"')
        WHERE id IN ($1, $2)`,
      `UPDATE runs SET current_node_id = 'refund_lookup', recovery_continuation = NULL
        WHERE id = $2 AND recovery_of = $1`,
    ];
    for (const statement of allowed) {
      const { source } = await checkedFirstRecoverySource(api.tdb.pool);
      const child = await emptiedChild(source);
      if (statement !== null) await api.tdb.pool.query(statement, [source, child]);
      await expect(copy(source, child), statement ?? 'untouched').resolves.toBeDefined();
    }
  });
});
