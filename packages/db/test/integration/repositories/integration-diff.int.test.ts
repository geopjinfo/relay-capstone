import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createIntegrationRepository,
  createUnitOfWork,
  type IntegrationRepository,
  type NewIntegrationOperation,
  PINNED_NAME_MAX,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let uow: UnitOfWork<{ integrations: IntegrationRepository }>;

/** Runs one read in its own transaction. */
async function read<T>(fn: (r: IntegrationRepository) => Promise<T>): Promise<T> {
  const res = await uow.transaction(async ({ integrations }) => ({
    ok: true as const,
    value: await fn(integrations),
  }));
  return res.value;
}

beforeAll(async () => {
  db = await createTestDatabase();
  uow = createUnitOfWork(createDb(db.pool), (ex) => ({
    integrations: createIntegrationRepository(ex, { workspaceId: 'ws_default' }),
  }));
});
afterAll(async () => {
  await db.drop();
});

const ref = (def: string) => ({ $ref: `#/$defs/${def}` });

function op(
  id: string,
  output: unknown,
  defNames: string[],
  path = `/${id}`,
  security: string[][] = [],
): NewIntegrationOperation {
  return {
    id,
    name: id,
    description: null,
    method: 'get',
    path,
    paramsSchema: { type: 'object', properties: {} },
    outputSchema: output,
    paramsCheck: {},
    outputCheck: {},
    defNames,
    tags: [],
    security,
  };
}

function store(
  name: string,
  sha: string,
  defs: Record<string, unknown>,
  operations: NewIntegrationOperation[],
) {
  return uow.transaction(async ({ integrations }) => {
    const r = await integrations.reserve(name);
    await integrations.addVersion({
      name,
      version: r.version,
      openapi: '3.1.0',
      title: 'T',
      apiVersion: '1',
      servers: [],
      specSha256: sha.repeat(64),
      sourceUrl: null,
      skipped: [],
      warnings: [],
      authSchemes: [],
      defs: new Map(Object.entries(defs)),
      operations,
    });
    return { ok: true as const, version: r.version };
  });
}

describe('IntegrationRepository.diffSides', () => {
  it('REQ-495: loads schemas only for operations whose schemas, endpoint, security or reached defs changed', async () => {
    const Pet = { type: 'object', properties: { name: { type: 'string' } } };
    const Tag = { type: 'string' };
    await store('Shop', 'a', { Pet, Tag }, [
      op('same', { type: 'string' }, []),
      op('viaDef', ref('Pet'), ['Pet']),
      op('moved', { type: 'string' }, []),
      op('ownSchema', { type: 'string' }, []),
      op('untouchedDef', ref('Tag'), ['Tag']),
      op('gone', { type: 'string' }, []),
      op('authMoved', { type: 'string' }, [], '/authMoved', [['key']]),
    ]);
    // Key order differs in the stored schema of `same`; jsonb compares by value.
    await store('Shop', 'b', { Pet: { ...Pet, required: ['name'] }, Tag }, [
      op('same', { type: 'string' }, []),
      op('viaDef', ref('Pet'), ['Pet']),
      op('moved', { type: 'string' }, [], '/v2/moved'),
      op('ownSchema', { type: 'integer' }, []),
      op('untouchedDef', ref('Tag'), ['Tag']),
      op('fresh', { type: 'string' }, []),
      op('authMoved', { type: 'string' }, [], '/authMoved', [['oauth']]),
    ]);

    const sides = await read((r) => r.diffSides('Shop', 1, 2));
    if (sides === null) throw new Error('both versions exist');
    const loaded = (s: typeof sides.after) =>
      s.operations.filter((o) => o.schemas !== null).map((o) => o.id);
    expect(sides.before.operations.map((o) => o.id)).toEqual([
      'same',
      'viaDef',
      'moved',
      'ownSchema',
      'untouchedDef',
      'gone',
      'authMoved',
    ]);
    expect(sides.after.operations.map((o) => o.id)).toContain('fresh');
    expect(loaded(sides.before)).toEqual(['viaDef', 'moved', 'ownSchema', 'authMoved']);
    expect(loaded(sides.after)).toEqual(['viaDef', 'moved', 'ownSchema', 'authMoved']);
    expect(sides.after.authKnown).toBe(true);
    expect(sides.after.operations.find((o) => o.id === 'authMoved')?.security).toEqual([['oauth']]);
    // Only the defs the loaded operations reach come back.
    expect([...sides.after.defs.keys()]).toEqual(['Pet']);
    expect(sides.after.defs.get('Pet')).toEqual({ ...Pet, required: ['name'] });
  });

  it('REQ-495: a version that is not stored gives null, and one version against itself loads nothing', async () => {
    await expect(read((r) => r.diffSides('Shop', 1, 9))).resolves.toBeNull();
    await expect(read((r) => r.diffSides('Nope', 1, 2))).resolves.toBeNull();
    const self = await read((r) => r.diffSides('Shop', 2, 2));
    expect(self?.after.operations.filter((o) => o.schemas !== null)).toEqual([]);
    expect(self?.after.defs.size).toBe(0);
    await expect(read((r) => r.currentVersion('Shop'))).resolves.toBe(2);
    await expect(read((r) => r.currentVersion('Nope'))).resolves.toBeNull();
  });
});

/** A published workflow serving `nodes` as its version 1, written as publish leaves it. */
async function publish(id: string, nodes: unknown[], status = 'published', ws = 'ws_default') {
  const definition = { id, name: id, trigger: { type: 'manual' }, entry: 'a', nodes };
  await db.pool.query(
    `WITH w AS (
       INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                              workspace_id)
       VALUES ($1, $1, $2, $3, CASE WHEN $2 = 'published' THEN now() END,
               CASE WHEN $2 = 'published' THEN 1 END, $4)
       RETURNING id, workspace_id, definition, status)
     INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     SELECT workspace_id, id, 1, definition FROM w WHERE status = 'published'`,
    [id, status, definition, ws],
  );
}

const call = (id: string, operation: string, version: unknown = 1, integration = 'Pins') => ({
  id,
  type: 'call_operation',
  params: { integration, version, operation, method: 'GET' },
});

describe('IntegrationRepository.pinnedSteps', () => {
  it('REQ-495: lists published call_operation steps pinned to the version on the named operations, by workflow then node order', async () => {
    await publish('wf_pin_b', [
      call('b1', 'getOrder'),
      { id: 'n', type: 'notify', params: { operation: 'getOrder' } },
      call('b2', 'refund'),
      call('b3', 'ping'),
    ]);
    await publish('wf_pin_a', [call('a1', 'refund'), call('a2', 'getOrder', 2)]);
    // Not counted: another integration, another version, a draft, another workspace, odd shapes.
    await publish('wf_pin_c', [
      call('c1', 'getOrder', 1, 'Other'),
      call('c2', 'getOrder', '1'),
      { id: 'c3', type: 'call_operation', params: 'getOrder' },
      'call_operation',
      { type: 'call_operation', params: { integration: 'Pins', version: 1, operation: 'refund' } },
    ]);
    await publish('wf_pin_d', [call('d1', 'getOrder')], 'draft');
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) SELECT 'ws_pins', org_id, 'pins' FROM workspaces WHERE id = 'ws_default'`,
    );
    await publish('wf_pin_e', [call('e1', 'getOrder')], 'published', 'ws_pins');

    const steps = await read((r) =>
      r.pinnedSteps('Pins', 1, ['getOrder', 'refund'], ['refund'], 10),
    );
    expect(steps).toEqual([
      {
        workflowId: 'wf_pin_a',
        workflowName: 'wf_pin_a',
        workflowVersion: 1,
        workflowBreaking: true,
        nodeId: 'a1',
        operation: 'refund',
      },
      {
        workflowId: 'wf_pin_b',
        workflowName: 'wf_pin_b',
        workflowVersion: 1,
        workflowBreaking: true,
        nodeId: 'b1',
        operation: 'getOrder',
      },
      {
        workflowId: 'wf_pin_b',
        workflowName: 'wf_pin_b',
        workflowVersion: 1,
        workflowBreaking: true,
        nodeId: 'b2',
        operation: 'refund',
      },
    ]);
    // The same operation pinned to the other version.
    expect(await read((r) => r.pinnedSteps('Pins', 2, ['getOrder'], [], 10))).toHaveLength(1);
    // Cut after b1, wf_pin_b still breaks through b2, which isn't listed.
    const cut = await read((r) => r.pinnedSteps('Pins', 1, ['getOrder', 'refund'], ['refund'], 2));
    expect(cut.map((s) => [s.nodeId, s.workflowBreaking])).toEqual([
      ['a1', true],
      ['b1', true],
    ]);
    expect(await read((r) => r.pinnedSteps('Pins', 1, [], [], 10))).toEqual([]);
  });

  it('REQ-495: cuts long workflow names and node ids, so the step limit also bounds the bytes', async () => {
    const long = 'x'.repeat(5000);
    await publish('wf_pin_long', [call(long, 'getOrder', 1, 'Long')]);
    await db.pool.query(`UPDATE workflows SET name = $1 WHERE id = 'wf_pin_long'`, [
      'n'.repeat(5000),
    ]);
    const [step] = await read((r) => r.pinnedSteps('Long', 1, ['getOrder'], [], 10));
    expect(step?.nodeId).toBe(`${'x'.repeat(PINNED_NAME_MAX - 1)}…`);
    expect(step?.workflowName).toBe(`${'n'.repeat(PINNED_NAME_MAX - 1)}…`);
    expect(step?.workflowBreaking).toBe(false);
  });
});
