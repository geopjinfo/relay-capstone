import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createIntegrationRepository,
  createOperationReader,
  createPool,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  type IntegrationRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-494 part three, D-1514: the worker reads a pinned operation as its own role, so the
// column grants and the select-only policies of 0080 are what's tested.
let db: TestDatabase;
let workerPool: pg.Pool;
const LOGIN = `relay_worker_login_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
const WS = DEFAULT_WORKSPACE_ID;
const signal = new AbortController().signal;

const paramsCheck = {
  type: 'object',
  properties: { path: { type: 'object', properties: { id: { type: 'string' } } } },
};
const outputCheck = { type: 'object', properties: { id: { type: 'string' } } };

beforeAll(async () => {
  db = await createTestDatabase();
  const uow = createUnitOfWork(createDb(db.pool), (ex) => ({
    integrations: createIntegrationRepository(ex, { workspaceId: WS }),
  }));
  await uow.transaction(async ({ integrations }: { integrations: IntegrationRepository }) => {
    const r = await integrations.reserve('Shop');
    await integrations.addVersion({
      name: 'Shop',
      version: r.version,
      openapi: '3.1.0',
      title: 'Shop',
      apiVersion: '1',
      servers: ['https://shop.example.test/v1', 'https://backup.example.test'],
      specSha256: 'a'.repeat(64),
      sourceUrl: null,
      authSchemes: [],
      skipped: [],
      warnings: [],
      defs: new Map(),
      operations: [
        {
          id: 'get_order',
          name: 'Get an order',
          description: null,
          method: 'get',
          path: '/orders/{id}',
          paramsSchema: { type: 'object' },
          outputSchema: {},
          paramsCheck,
          outputCheck,
          defNames: [],
          tags: [],
          security: [],
        },
        {
          id: 'refund_order',
          name: 'Refund an order',
          description: null,
          method: 'patch',
          path: '/orders/{id}/refund',
          paramsSchema: { type: 'object' },
          outputSchema: {},
          paramsCheck: { type: 'object' },
          outputCheck: {},
          defNames: [],
          tags: [],
          security: [],
        },
      ],
    });
    return { ok: true as const };
  });
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`);
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  workerPool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await workerPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${LOGIN}`);
  await db.drop();
});

describe('worker operation reads (REQ-494 part three)', () => {
  it('REQ-494: the worker role reads a pinned operation with its method upper-cased, the servers and both checks', async () => {
    const reader = createOperationReader(createDb(workerPool), () => WS);
    const ref = { workspaceId: WS, integration: 'Shop', version: 1 };
    expect(await reader.get({ ...ref, operation: 'get_order' }, signal)).toEqual({
      method: 'GET',
      path: '/orders/{id}',
      servers: ['https://shop.example.test/v1', 'https://backup.example.test'],
      paramsCheck,
      outputCheck,
    });
    expect((await reader.get({ ...ref, operation: 'refund_order' }, signal))?.method).toBe('PATCH');
  });

  it('REQ-494: another workspace, version or operation reads as null', async () => {
    const reader = createOperationReader(createDb(workerPool), () => WS);
    const ref = { workspaceId: WS, integration: 'Shop', version: 1, operation: 'get_order' };
    expect(await reader.get({ ...ref, workspaceId: 'ws_other' }, signal)).toBeNull();
    expect(await reader.get({ ...ref, version: 2 }, signal)).toBeNull();
    expect(await reader.get({ ...ref, operation: 'GET_ORDER' }, signal)).toBeNull();
    expect(await reader.get({ ...ref, integration: 'shop' }, signal)).toBeNull();
  });

  it('REQ-494: the worker role reads only the columns a call needs and writes nothing', async () => {
    const refused = [
      'SELECT openapi FROM integration_versions',
      'SELECT params_schema FROM integration_operations',
      'SELECT title FROM integration_operations',
      'SELECT * FROM integration_defs',
      'SELECT * FROM integrations',
      `UPDATE integration_operations SET path = '/x'`,
      `DELETE FROM integration_operations`,
    ];
    for (const statement of refused) {
      await expect(workerPool.query(statement), statement).rejects.toThrow(/permission denied/);
    }
  });
});
