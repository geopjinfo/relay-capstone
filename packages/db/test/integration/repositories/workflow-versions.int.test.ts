import type { WorkflowDefinition } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

let seq = 0;
function definition(message = 'hi', id?: string): WorkflowDefinition {
  seq += 1;
  return {
    id: id ?? `wf_ver_${String(seq)}`,
    name: 'Versions',
    trigger: { type: 'webhook', secret: 'shh' },
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#t', message } }],
  };
}

const run = <T>(fn: (r: Repositories) => Promise<T>): Promise<T> =>
  uow.transaction(async (r) => ({ ok: true, v: await fn(r) })).then((x) => x.v);

async function versions(workflowId: string): Promise<{ version: number; message: string }[]> {
  const res = await db.pool.query<{ version: number; message: string }>(
    `SELECT version, definition #>> '{nodes,0,params,message}' AS message
     FROM workflow_versions WHERE workflow_id = $1 ORDER BY version`,
    [workflowId],
  );
  return res.rows;
}

async function created(def: WorkflowDefinition): Promise<void> {
  await run((r) => r.workflows.create(def));
}

describe('workflow versions', () => {
  it('REQ-220: each publish of a changed draft freezes the next version; publishing again adds none', async () => {
    const v1 = definition('one');
    await created(v1);
    const first = await run((r) => r.workflows.publish(v1.id, v1));
    expect(first).toMatchObject({ kind: 'published', newVersion: true });
    expect(first.kind === 'published' && first.workflow.publishedVersion).toBe(1);
    const again = await run((r) => r.workflows.publish(v1.id, v1));
    expect(again).toMatchObject({ kind: 'published', newVersion: false });

    const v2 = definition('two', v1.id);
    await run((r) => r.workflows.update(v1.id, v2));
    const second = await run((r) => r.workflows.publish(v1.id, v2));
    expect(second.kind === 'published' && second.workflow.publishedVersion).toBe(2);
    expect(await versions(v1.id)).toEqual([
      { version: 1, message: 'one' },
      { version: 2, message: 'two' },
    ]);
  });

  it('REQ-221: versions read back newest first in keyset pages, and one by number', async () => {
    const v1 = definition('one');
    await created(v1);
    await run((r) => r.workflows.publish(v1.id, v1));
    for (const message of ['two', 'three']) {
      const next = definition(message, v1.id);
      await run((r) => r.workflows.update(v1.id, next));
      await run((r) => r.workflows.publish(v1.id, next));
    }
    const first = await run((r) => r.workflows.listVersions(v1.id, { limit: 2 }));
    expect([first.versions.map((v) => v.version), first.nextBefore]).toEqual([[3, 2], 2]);
    const rest = await run((r) => r.workflows.listVersions(v1.id, { limit: 2, before: 2 }));
    expect([rest.versions.map((v) => v.version), rest.nextBefore]).toEqual([[1], null]);
    const one = await run((r) => r.workflows.getVersion(v1.id, 2));
    expect(one).toMatchObject({ workflowId: v1.id, version: 2 });
    expect(one?.definition.nodes).toMatchObject([{ params: { message: 'two' } }]);
    expect(await run((r) => r.workflows.getVersion(v1.id, 4))).toBeNull();
    expect(await run((r) => r.workflows.getVersion('wf_ver_none', 1))).toBeNull();
  });

  it('REQ-220: under D-024 an edit clears the serving version; an unchanged republish serves it again', async () => {
    const def = definition();
    await created(def);
    await run((r) => r.workflows.publish(def.id, def));
    const edited = await run((r) => r.workflows.update(def.id, def));
    expect(edited.kind === 'updated' && edited.workflow).toMatchObject({
      status: 'draft',
      publishedVersion: null,
      publishedAt: null,
    });
    expect(await run((r) => r.workflows.getTriggerTarget(def.id))).toMatchObject({
      status: 'draft',
      version: null,
    });
    const back = await run((r) => r.workflows.publish(def.id, def));
    expect(back).toMatchObject({ kind: 'published', newVersion: false });
    expect(back.kind === 'published' && back.workflow.publishedVersion).toBe(1);
  });

  it('REQ-220: with keepPublished an edit changes only the draft; triggers still read the published version', async () => {
    const v1 = definition('live');
    await created(v1);
    await run((r) => r.workflows.publish(v1.id, v1));
    const draft = definition('draft', v1.id);
    const res = await run((r) => r.workflows.update(v1.id, draft, { keepPublished: true }));
    expect(res.kind === 'updated' && res.workflow).toMatchObject({
      status: 'published',
      publishedVersion: 1,
      definition: draft,
    });
    expect(res.kind === 'updated' && res.workflow.publishedAt).not.toBeNull();
    const target = await run((r) => r.workflows.getTriggerTarget(v1.id));
    expect(target).toMatchObject({ status: 'published', version: 1, definition: v1 });
    await run((r) => r.workflows.publish(v1.id, draft));
    expect(await run((r) => r.workflows.getTriggerTarget(v1.id))).toMatchObject({
      version: 2,
      definition: draft,
    });
  });

  it('REQ-220: a run records the version it started from, and a version that stopped serving refuses the insert', async () => {
    const v1 = definition('a');
    await created(v1);
    await run((r) => r.workflows.publish(v1.id, v1));
    const runOf = (version: number, id: string) =>
      run((r) =>
        r.runs.createQueued({
          runId: id,
          workflowId: v1.id,
          snapshot: v1,
          workflowVersion: version,
          triggerType: 'manual',
          input: {},
          traceId: 'a'.repeat(32),
          traceParent: null,
        }),
      );
    expect((await runOf(1, `run_ver_${String(seq)}_a`)).kind).toBe('created');
    const stored = await db.pool.query<{ workflow_version: number }>(
      'SELECT workflow_version FROM runs WHERE id = $1',
      [`run_ver_${String(seq)}_a`],
    );
    expect(stored.rows[0]?.workflow_version).toBe(1);
    const v2 = definition('b', v1.id);
    await run((r) => r.workflows.update(v1.id, v2, { keepPublished: true }));
    // A live edit doesn't move the serving version, so version 1 still triggers.
    expect((await runOf(1, `run_ver_${String(seq)}_b`)).kind).toBe('created');
    await run((r) => r.workflows.publish(v1.id, v2));
    expect((await runOf(1, `run_ver_${String(seq)}_c`)).kind).toBe('changed');
  });

  it('REQ-220: concurrent publishes of one draft make one version', async () => {
    const def = definition();
    await created(def);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => run((r) => r.workflows.publish(def.id, def))),
    );
    expect(results.filter((r) => r.kind === 'published' && r.newVersion)).toHaveLength(1);
    expect(await versions(def.id)).toHaveLength(1);
  });

  it('REQ-220: seeds publish as version 1', async () => {
    const def = definition('seed');
    expect(await run((r) => r.workflows.insertPublishedIfAbsent(def))).toBe(true);
    expect(await run((r) => r.workflows.insertPublishedIfAbsent(def))).toBe(false);
    expect(await versions(def.id)).toEqual([{ version: 1, message: 'seed' }]);
    expect(await run((r) => r.workflows.getTriggerTarget(def.id))).toMatchObject({ version: 1 });
  });

  it('REQ-220: the database refuses to change a version, or to publish without one', async () => {
    const def = definition();
    await created(def);
    await run((r) => r.workflows.publish(def.id, def));
    await expect(
      db.pool.query(`UPDATE workflow_versions SET definition = '{}' WHERE workflow_id = $1`, [
        def.id,
      ]),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      db.pool.query(`UPDATE workflows SET published_version = NULL WHERE id = $1`, [def.id]),
    ).rejects.toMatchObject({ constraint: 'workflows_published_has_version' });
    await expect(
      db.pool.query(`UPDATE workflows SET published_version = 9 WHERE id = $1`, [def.id]),
    ).rejects.toMatchObject({ constraint: 'workflows_published_version_fkey' });
  });
});
