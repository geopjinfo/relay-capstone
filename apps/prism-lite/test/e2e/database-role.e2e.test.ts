import pg from 'pg';
import { expect, it } from 'vitest';
import { useDbRoleStack } from '../../../../test/e2e/support/db-role-stack.js';
import { createPrismPool, PRISM_POOL_MAX } from '../../src/database.js';
import { migratePrism } from '../../src/migrate.js';

const { api, database, parkedRun, password, urlAs, waitForRun } = useDbRoleStack();

it('REQ-597: a full Prism login cannot read runs or steps and Relay can still complete a run', async () => {
  const db = database();
  await migratePrism({ databaseUrl: db.url });
  await expect(createPrismPool(db.url)).rejects.toThrow(/prism_gateway/);
  await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  const loginUrl = urlAs('prism_gateway');
  const clients: pg.Client[] = [];
  try {
    const prism = await createPrismPool(loginUrl);
    const pooled = await prism.connect();
    try {
      expect(prism.options.max).toBe(PRISM_POOL_MAX);
      await expect(pooled.query('SELECT * FROM public.runs')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(pooled.query('SELECT * FROM public.steps')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(pooled.query('SELECT * FROM prism.keys')).resolves.toMatchObject({
        rowCount: 0,
      });

      for (let i = 1; i < PRISM_POOL_MAX; i += 1) {
        const client = new pg.Client({ connectionString: loginUrl });
        clients.push(client);
        await client.connect();
      }
      const extra = new pg.Client({ connectionString: loginUrl });
      clients.push(extra);
      await expect(extra.connect()).rejects.toMatchObject({ code: '53300' });

      const { runId, approvalId } = await parkedRun('ord_2001');
      expect((await api('POST', `/approvals/${approvalId}/approve`)).status).toBe(200);
      expect((await waitForRun(runId, 'succeeded')).status).toBe('succeeded');
    } finally {
      pooled.release();
      await prism.end();
    }
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()));
    await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
  }
}, 90_000);

it('REQ-597: refuses startup when a required Prism privilege is missing', async () => {
  const db = database();
  await migratePrism({ databaseUrl: db.url });
  await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  try {
    for (const [privilege, table] of [
      ['SELECT', 'keys'],
      ['INSERT', 'usage'],
      ['UPDATE', 'reservations'],
      ['INSERT', 'rate'],
      ['INSERT', 'requests'],
      ['DELETE', 'cache'],
      ['SELECT', 'requests'],
      ['SELECT', 'capture_settings'],
      ['INSERT', 'request_bodies'],
      ['SELECT', 'model_prices'],
      ['SELECT', 'routes'],
    ] as const) {
      await db.pool.query(`REVOKE ${privilege} ON prism.${table} FROM prism_gateway`);
      try {
        const startup = createPrismPool(urlAs('prism_gateway')).then((pool) => pool.end());
        await expect(startup).rejects.toThrow(/prism_gateway/);
      } finally {
        await db.pool.query(`GRANT ${privilege} ON prism.${table} TO prism_gateway`);
      }
    }
    const pool = await createPrismPool(urlAs('prism_gateway'));
    await pool.end();
  } finally {
    await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
  }
}, 30_000);
