import type { WorkflowDefinition } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  RepositoryError,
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
      max: 2,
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
function definition(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_repo_${String(seq)}`,
    name: 'Repo test',
    trigger: { type: 'webhook', secret: 'shh' },
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#t', message: 'hi' } }],
    ...overrides,
  };
}

const run = <T>(fn: (r: Repositories) => Promise<T>): Promise<T> =>
  uow.transaction(async (r) => ({ ok: true, v: await fn(r) })).then((x) => x.v);

describe('workflow repository', () => {
  it('REQ-002: create stores a draft verbatim, secret included, and a second create with the id is a duplicate', async () => {
    const def = definition({ description: 'desc' });
    const created = await run((r) => r.workflows.create(def));
    expect(created).toMatchObject({
      kind: 'created',
      workflow: {
        id: def.id,
        name: 'Repo test',
        description: 'desc',
        status: 'draft',
        publishedAt: null,
      },
    });
    expect((await run((r) => r.workflows.get(def.id)))?.definition).toEqual(def);
    expect(await run((r) => r.workflows.create(def))).toEqual({ kind: 'duplicate' });
  });

  it('REQ-002: publish freezes the draft it validated; a definition changed since is not published', async () => {
    const def = definition();
    await run((r) => r.workflows.create(def));
    const edited = { ...def, name: 'Edited' };
    await run((r) => r.workflows.update(def.id, edited));
    expect(await run((r) => r.workflows.publish(def.id, def))).toEqual({ kind: 'changed' });
    const published = await run((r) => r.workflows.publish(def.id, edited));
    expect(published).toMatchObject({
      kind: 'published',
      workflow: { status: 'published', name: 'Edited' },
    });
    expect(await run((r) => r.workflows.publish('wf_missing', def))).toEqual({ kind: 'not_found' });
  });

  it('REQ-002: updating a published workflow replaces its definition and moves it back to draft (D-024)', async () => {
    const def = definition();
    await run((r) => r.workflows.create(def));
    await run((r) => r.workflows.publish(def.id, def));
    const next = { ...def, limits: { max_steps: 9 } };
    const updated = await run((r) => r.workflows.update(def.id, next));
    expect(updated).toMatchObject({
      kind: 'updated',
      workflow: { status: 'draft', publishedAt: null },
    });
    expect((await run((r) => r.workflows.get(def.id)))?.definition.limits.max_steps).toBe(9);
    expect(
      await run((r) => r.workflows.update('wf_missing', { ...next, id: 'wf_missing' })),
    ).toEqual({ kind: 'not_found' });
  });

  it('REQ-001: insertPublishedIfAbsent publishes a new id and never overwrites an existing one', async () => {
    const def = definition();
    expect(await run((r) => r.workflows.insertPublishedIfAbsent(def))).toBe(true);
    expect(await run((r) => r.workflows.get(def.id))).toMatchObject({ status: 'published' });
    await run((r) => r.workflows.update(def.id, { ...def, name: 'Edited by API' }));
    expect(await run((r) => r.workflows.insertPublishedIfAbsent(def))).toBe(false);
    expect(await run((r) => r.workflows.get(def.id))).toMatchObject({
      name: 'Edited by API',
      status: 'draft',
    });
  });

  it('REQ-002: list returns every workflow, newest first, and get misses return null', async () => {
    const older = definition();
    const newer = definition();
    await run((r) => r.workflows.create(older));
    await new Promise((res) => setTimeout(res, 5));
    await run((r) => r.workflows.create(newer));
    const ids = (await run((r) => r.workflows.list())).map((w) => w.id);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
    expect(ids.indexOf(newer.id)).toBeGreaterThanOrEqual(0);
    expect(await run((r) => r.workflows.get('wf_nope'))).toBeNull();
  });

  it('REQ-002: publish matches the stored draft whatever the key order of the validated copy (D-064)', async () => {
    const def = definition();
    await run((r) => r.workflows.create(def));
    // Same content, keys inserted in reverse: jsonb equality is structural.
    const reordered: WorkflowDefinition = {
      nodes: def.nodes,
      limits: def.limits,
      entry: def.entry,
      trigger: def.trigger,
      name: def.name,
      id: def.id,
    };
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(def));
    expect(await run((r) => r.workflows.publish(def.id, reordered))).toMatchObject({
      kind: 'published',
    });
  });

  it('REQ-002: update refuses a definition whose id is not the row it updates', async () => {
    const def = definition();
    await run((r) => r.workflows.create(def));
    await expect(run((r) => r.workflows.update(def.id, definition()))).rejects.toBeInstanceOf(
      RepositoryError,
    );
    expect(await run((r) => r.workflows.get(def.id))).toMatchObject({ definition: def });
  });

  it('REQ-045: getForUpdate holds the row, so a second edit waits for the first to commit (D-132)', async () => {
    const def = definition();
    await run((r) => r.workflows.create(def));
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const first = run(async (r) => {
      await r.workflows.getForUpdate(def.id);
      locked();
      await gate;
      return r.workflows.update(def.id, { ...def, name: 'First' });
    });
    await holding;
    let secondRead: string | undefined;
    const second = run(async (r) => {
      secondRead = (await r.workflows.getForUpdate(def.id))?.name;
      return secondRead;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(secondRead).toBeUndefined();
    release();
    await first;
    expect(await second).toBe('First');
    expect(await run((r) => r.workflows.getForUpdate('wf_missing'))).toBeNull();
  });
});

