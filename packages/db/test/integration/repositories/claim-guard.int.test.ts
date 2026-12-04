import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  createWorkerPresenceRepository,
  type Repositories,
  type UnitOfWork,
  type WorkerPresenceRepository,
} from '@relay/db';
import {
  insertQueuedRun,
  insertWorkflow,
  newRunId,
  readJob,
} from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let presence: WorkerPresenceRepository;
let wf: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const kysely = createDb(pool);
  uow = createUnitOfWork(kysely, createRepositories);
  presence = createWorkerPresenceRepository(kysely);
  wf = await insertWorkflow(db.pool);
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  await db.pool.query('DELETE FROM worker_presence');
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const claim = (owner: string, features?: readonly string[]): Promise<string | null> =>
  uow
    .transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext(owner, 60_000, features),
    }))
    .then((x) => x.c?.lease.runId ?? null);

async function queuedNeeding(features: readonly string[]): Promise<string> {
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query('UPDATE runs SET required_features = $2 WHERE id = $1', [runId, features]);
  return runId;
}

describe('rolling-deploy guard (REQ-223b)', () => {
  it('REQ-223b: a worker never claims a run that needs a feature it lacks; one that declares it does', async () => {
    const runId = await queuedNeeding(['secret_refs']);
    expect(await claim('step-one')).toBeNull();
    expect(await claim('step-one', ['other'])).toBeNull();
    expect((await readJob(db.pool, runId)).state).toBe('ready');
    expect(await claim('capable', ['secret_refs'])).toBe(runId);
  });

  it('REQ-223b: an expired lease on a run that needs a feature is reclaimed only by a worker that declares it', async () => {
    const runId = await queuedNeeding(['secret_refs']);
    expect(await claim('capable', ['secret_refs'])).toBe(runId);
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    expect(await claim('step-one')).toBeNull();
    expect(await claim('capable-2', ['secret_refs'])).toBe(runId);
  });

  it('REQ-580: claim and reclaim both require every feature recorded on the run', async () => {
    const recovery = 'failed_run_recovery';
    const required = [recovery, 'secret_refs'];
    const runId = await queuedNeeding(required);
    expect(await claim('old', ['secret_refs'])).toBeNull();
    expect(await claim('without-secrets', [recovery])).toBeNull();
    expect(await claim('capable', required)).toBe(runId);

    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    expect(await claim('old', ['secret_refs'])).toBeNull();
    expect(await claim('without-secrets', [recovery])).toBeNull();
    expect(await claim('capable-2', required)).toBe(runId);
  });

  it('REQ-223b: a run that needs nothing is claimed by any worker, so v1 and graded runs keep the v1 claim', async () => {
    const runId = await queuedNeeding([]);
    expect(await claim('step-one')).toBe(runId);
  });

  it('REQ-223b: a skipped run does not hide the next one behind it', async () => {
    await queuedNeeding(['secret_refs']);
    const plain = await queuedNeeding([]);
    expect(await claim('step-one')).toBe(plain);
  });

  it('REQ-238: an old worker skips a queued run whose snapshot names a failure handler', async () => {
    const runId = newRunId();
    await uow.transaction(async (r) => {
      const target = await r.workflows.getTriggerTarget(wf);
      if (target === null) throw new Error('no workflow');
      const created = await r.runs.createQueued({
        runId,
        workflowId: wf,
        snapshot: { ...target.definition, on_failure: { workflow_id: 'wf_handler' } },
        workflowVersion: 1,
        triggerType: 'manual',
        input: {},
        traceId: 'a'.repeat(32),
        traceParent: null,
      });
      if (created.kind !== 'created') throw new Error(created.kind);
      await r.jobs.enqueue(runId);
      return { ok: true };
    });
    const old = ['secret_refs', 'enforced_limits', 'priority_credit'];
    expect(await claim('old', old)).toBeNull();
    expect((await readJob(db.pool, runId)).state).toBe('ready');
    expect(await claim('capable', [...old, 'failure_routing'])).toBe(runId);
  });

  it('REQ-223b: a queued run records secret_refs exactly when the trigger pinned secrets', async () => {
    const pinned = await uow.transaction(async (r) => {
      const target = await r.workflows.getTriggerTarget(wf);
      if (target === null) throw new Error('no workflow');
      const ids = [newRunId(), newRunId()];
      for (const [i, id] of ids.entries()) {
        const created = await r.runs.createQueued({
          runId: id,
          workflowId: wf,
          snapshot: target.definition,
          workflowVersion: 1,
          triggerType: 'manual',
          input: {},
          traceId: 'a'.repeat(32),
          traceParent: null,
          ...(i === 0 ? { secretPins: { API_TOKEN: 2 } } : {}),
        });
        if (created.kind !== 'created') throw new Error(created.kind);
      }
      return { ok: true, ids };
    });
    const rows = await db.pool.query<{ id: string; required_features: string[] }>(
      'SELECT id, required_features FROM runs WHERE id = ANY($1)',
      [pinned.ids],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r.required_features]));
    expect(byId.get(pinned.ids[0] ?? '')).toEqual(['secret_refs']);
    expect(byId.get(pinned.ids[1] ?? '')).toEqual([]);
  });

  it('REQ-223b: lacking() names fresh workers without the feature, skips stale and capable ones, and leave() removes a row', async () => {
    await presence.announce({ owner: 'old', workerVersion: 'claim-features/1', features: [] });
    await presence.announce({
      owner: 'new',
      workerVersion: 'claim-features/1',
      features: ['secret_refs'],
    });
    await presence.announce({ owner: 'gone', workerVersion: 'claim-features/1', features: [] });
    await db.pool.query(
      `UPDATE worker_presence SET seen_at = now() - interval '5 minutes' WHERE owner = 'gone'`,
    );
    expect(await presence.lacking('secret_refs', 60)).toEqual([
      { owner: 'old', workerVersion: 'claim-features/1' },
    ]);
    await presence.leave('old');
    expect(await presence.lacking('secret_refs', 60)).toEqual([]);
  });

  it('REQ-223b: a worker holding a live lease with no presence row counts as a pre-guard worker', async () => {
    await queuedNeeding([]);
    expect(await claim('v1-worker')).not.toBeNull();
    expect(await presence.lacking('secret_refs', 60)).toEqual([
      { owner: 'v1-worker', workerVersion: null },
    ]);
    // Once it announces with the feature, its lease no longer counts against it.
    await presence.announce({
      owner: 'v1-worker',
      workerVersion: 'claim-features/1',
      features: ['secret_refs'],
    });
    expect(await presence.lacking('secret_refs', 60)).toEqual([]);
  });

  it('REQ-223b: the api role can ask lacking() across workspaces but cannot write presence', async () => {
    await queuedNeeding([]);
    expect(await claim('v1-worker')).not.toBeNull();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query(`SELECT set_config('relay.workspace_id', 'ws_other', true)`);
      const seen = await client.query<{ owner: string }>(
        `SELECT owner FROM relay_workers_lacking('secret_refs', 60)`,
      );
      expect(seen.rows.map((r) => r.owner)).toEqual(['v1-worker']);
      await expect(
        client.query(`INSERT INTO worker_presence (owner, worker_version) VALUES ('fake', 'x')`),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
