import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, IntegrationDiff } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const ENV = { RELAY_PROFILE: 'production', RELAY_OPENAPI_IMPORT: 'true' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const Order = {
  type: 'object',
  required: ['id', 'status'],
  properties: {
    id: { type: 'string' },
    status: { type: 'string', enum: ['open', 'paid'] },
  },
};
const json = (schema: unknown) => ({ 'application/json': { schema } });

function shop(order: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Shop', version: '1' },
    paths: {
      '/orders/{id}': {
        get: {
          operationId: 'getOrder',
          summary: 'Get an order',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'ok', content: json({ $ref: '#/components/schemas/Order' }) },
          },
        },
      },
      '/ping': { get: { operationId: 'ping', responses: { '204': { description: 'up' } } } },
      ...extra,
    },
    components: { schemas: { Order: order } },
  });
}

const refunds = {
  '/refunds': {
    post: {
      operationId: 'refund',
      requestBody: { required: true, content: json({ type: 'object' }) },
      responses: { '200': { description: 'ok' } },
    },
  },
};

async function put(h: ApiHarness, name: string, spec: string): Promise<void> {
  const res = await h.app.inject({
    method: 'PUT',
    url: `/integrations/${name}`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({ spec }),
  });
  expect(res.statusCode, res.body).toBe(201);
}

const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

describe('GET /integrations/{name}/diff (production profile, RELAY_OPENAPI_IMPORT on)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: ENV });
    await put(h, 'Shop', shop(Order, refunds));
    // v2: refund gone, a new status value in the shared Order def, ping untouched.
    await put(
      h,
      'Shop',
      shop({
        ...Order,
        properties: {
          ...Order.properties,
          status: { type: 'string', enum: ['open', 'paid', 'void'] },
        },
      }),
    );
    await put(h, 'Solo', shop(Order));
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-495: by default compares the current version with the one before, flagging breaking changes', async () => {
    const res = await get(h, '/integrations/Shop/diff');
    expect(res.statusCode, res.body).toBe(200);
    expect(IntegrationDiff.parse(JSON.parse(res.body))).toEqual({
      integration: 'Shop',
      from_version: 1,
      to_version: 2,
      breaking: true,
      added: [],
      removed: [{ id: 'refund', name: 'refund', method: 'post', path: '/refunds', tags: [] }],
      changed: [
        {
          id: 'getOrder',
          name: 'Get an order',
          method: 'get',
          path: '/orders/{id}',
          tags: [],
          breaking: true,
          truncated: false,
          changes: [
            {
              where: 'output',
              def: 'Order',
              pointer: '/properties/status',
              kind: 'values_changed',
              breaking: true,
              message: 'Order.status adds "void"',
            },
          ],
        },
      ],
      workflows: [],
      workflows_truncated: false,
    });
  });

  it('REQ-495: flags the published workflows whose steps pin the older version on a removed or changed operation', async () => {
    const step = (id: string, operation: string, version = 1) => ({
      id,
      type: 'call_operation',
      params: { integration: 'Shop', version, operation, method: 'GET' },
    });
    const publish = async (id: string, nodes: unknown[]) => {
      const definition = { id, name: `Flow ${id}`, trigger: { type: 'manual' }, entry: 'a', nodes };
      await h.tdb.pool.query(
        `WITH w AS (
           INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                                  workspace_id)
           VALUES ($1, $2, 'published', $3, now(), 1, 'ws_default')
           RETURNING id, workspace_id, definition)
         INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
         SELECT workspace_id, id, 1, definition FROM w`,
        [id, `Flow ${id}`, definition],
      );
    };
    await publish('wf_diff_orders', [step('look', 'getOrder'), step('up', 'ping')]);
    await publish('wf_diff_refunds', [step('pay', 'refund'), step('check', 'getOrder')]);
    // Already on version 2: moving from 1 to 2 doesn't touch it.
    await publish('wf_diff_current', [step('look', 'getOrder', 2)]);

    const diff = IntegrationDiff.parse(JSON.parse((await get(h, '/integrations/Shop/diff')).body));
    expect(diff.workflows).toEqual([
      {
        id: 'wf_diff_orders',
        name: 'Flow wf_diff_orders',
        version: 1,
        breaking: true,
        steps: [{ node_id: 'look', operation: 'getOrder', breaking: true }],
      },
      {
        id: 'wf_diff_refunds',
        name: 'Flow wf_diff_refunds',
        version: 1,
        breaking: true,
        steps: [
          { node_id: 'pay', operation: 'refund', breaking: true },
          { node_id: 'check', operation: 'getOrder', breaking: true },
        ],
      },
    ]);
    expect(diff.workflows_truncated).toBe(false);

    // Back from 2 to 1: the getOrder change isn't breaking that way, and nothing pins 2 on refund.
    const back = IntegrationDiff.parse(
      JSON.parse((await get(h, '/integrations/Shop/diff?from=2&to=1')).body),
    );
    expect(back.workflows).toEqual([
      {
        id: 'wf_diff_current',
        name: 'Flow wf_diff_current',
        version: 1,
        breaking: false,
        steps: [{ node_id: 'look', operation: 'getOrder', breaking: false }],
      },
    ]);
  });

  it('REQ-495: lists at most 1,000 steps, marks the cut, and a workflow cut short still says it breaks', async () => {
    const wide = {
      ...Order,
      properties: {
        ...Order.properties,
        status: { type: 'string', enum: ['open', 'paid', 'void'] },
      },
    };
    await put(h, 'Bulk', shop(wide, refunds));
    // v2 narrows getOrder's output (not breaking) and removes refund (breaking).
    await put(h, 'Bulk', shop(Order));
    const nodes = [
      ...Array.from({ length: 1000 }, (_, i) => ({
        id: `s${String(i).padStart(4, '0')}`,
        type: 'call_operation',
        params: { integration: 'Bulk', version: 1, operation: 'getOrder', method: 'GET' },
      })),
      {
        id: 'last',
        type: 'call_operation',
        params: { integration: 'Bulk', version: 1, operation: 'refund', method: 'POST' },
      },
    ];
    const definition = {
      id: 'wf_bulk',
      name: 'Bulk',
      trigger: { type: 'manual' },
      entry: 's0000',
      nodes,
    };
    await h.tdb.pool.query(
      `WITH w AS (
         INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                                workspace_id)
         VALUES ('wf_bulk', 'Bulk', 'published', $1, now(), 1, 'ws_default')
         RETURNING id, workspace_id, definition)
       INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
       SELECT workspace_id, id, 1, definition FROM w`,
      [definition],
    );

    const diff = IntegrationDiff.parse(JSON.parse((await get(h, '/integrations/Bulk/diff')).body));
    expect(diff.workflows_truncated).toBe(true);
    expect(diff.workflows).toHaveLength(1);
    const [bulk] = diff.workflows;
    expect(bulk?.steps).toHaveLength(1000);
    expect(bulk?.steps.every((s) => s.operation === 'getOrder' && !s.breaking)).toBe(true);
    // The breaking step past the cut still marks the workflow.
    expect(bulk?.breaking).toBe(true);
  });

  it('REQ-495: compares any two stored versions either way, and a version with itself is empty', async () => {
    const back = IntegrationDiff.parse(
      JSON.parse((await get(h, '/integrations/Shop/diff?from=2&to=1')).body),
    );
    expect(back.added.map((o) => o.id)).toEqual(['refund']);
    expect(back.removed).toEqual([]);
    // Going back drops a value the output had: nothing a step reads becomes new, so not breaking.
    expect(back.changed[0]?.changes[0]).toMatchObject({ kind: 'values_changed', breaking: false });
    expect(back.breaking).toBe(false);

    const same = IntegrationDiff.parse(
      JSON.parse((await get(h, '/integrations/Shop/diff?from=2&to=2')).body),
    );
    expect(same).toMatchObject({ breaking: false, added: [], removed: [], changed: [] });
  });

  it('REQ-495: the first version has nothing to compare with, and unknown names or versions are 404', async () => {
    const first = await get(h, '/integrations/Solo/diff');
    expect(first.statusCode).toBe(400);
    expect(errorOf(first.body)).toMatchObject({
      code: 'invalid_request',
      message: 'version 1 has no earlier version to compare',
    });
    const missingVersion = await get(h, '/integrations/Shop/diff?from=1&to=7');
    expect(missingVersion.statusCode).toBe(404);
    expect(errorOf(missingVersion.body).code).toBe('not_found');
    expect((await get(h, '/integrations/Nope/diff')).statusCode).toBe(404);
  });

  it('REQ-495: refuses versions that are not whole numbers from 1', async () => {
    for (const q of ['from=0', 'to=abc', 'from=1.5', 'extra=1']) {
      const res = await get(h, `/integrations/Shop/diff?${q}`);
      expect(res.statusCode, q).toBe(400);
    }
  });

  it('REQ-495: one diff runs at a time per api process; another meanwhile answers 429', async () => {
    const holder = await h.tdb.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE integration_defs IN ACCESS EXCLUSIVE MODE');
      const first = get(h, '/integrations/Shop/diff');
      // The first diff is parked on the lock once a session waits for it.
      for (let i = 0; i < 200; i += 1) {
        const waiting = await h.tdb.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if ((waiting.rows[0]?.n ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const second = await get(h, '/integrations/Shop/diff');
      expect(second.statusCode).toBe(429);
      expect(second.headers['retry-after']).toBe('5');
      await holder.query('COMMIT');
      expect((await first).statusCode).toBe(200);
    } finally {
      holder.release();
    }
  });

  it('REQ-495: the diff route is absent unless RELAY_OPENAPI_IMPORT is on', async () => {
    const off = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      expect((await get(off, '/integrations/Shop/diff')).statusCode).toBe(404);
    } finally {
      await off.close();
    }
  });
});
