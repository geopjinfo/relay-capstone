import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { expect, it } from 'vitest';
import { useDbRoleStack } from '../../../../test/e2e/support/db-role-stack.js';
import { createPrismPool, PRISM_POOL_MAX } from '../../src/database.js';
import { hashKey } from '../../src/domain/keys.js';
import { migratePrism } from '../../src/migrate.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';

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

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));

/** Runs the real gateway entry point until it exits, or kills it after `ms`. */
function runGateway(env: Record<string, string>, ms: number) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--conditions=@relay/source', 'src/main.ts'],
    {
      cwd: APP_DIR,
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: ms,
      killSignal: 'SIGKILL',
    },
  );
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
  return new Promise<{ code: number | null; signal: string | null; out: string }>((resolve) => {
    child.once('close', (code, signal) => {
      resolve({ code, signal, out });
    });
  });
}

it('REQ-521: a production gateway exits before listening while any showcase key exists', async () => {
  const db = database();
  await migratePrism({ databaseUrl: db.url });
  await createKeyRepository(db.pool).upsert({
    id: 'team-alpha',
    keyHash: hashKey('prism-team-alpha'),
    allowedModels: ['fast'],
    rpmLimit: 60,
    monthlyBudgetMicros: 1_000_000n,
    policy: { origin: 'showcase', maxRetries: 2, semanticCache: true, stream: true },
  });
  await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  try {
    const gateway = await runGateway(
      {
        RELAY_PROFILE: 'production',
        NODE_ENV: 'production',
        PRISM_DATABASE_URL: urlAs('prism_gateway'),
        PRISM_PORT: '18091',
      },
      20_000,
    );
    expect(gateway.signal, gateway.out).toBeNull();
    expect(gateway.code, gateway.out).toBe(1);
    expect(gateway.out).toContain('showcase keys exist in prism.keys');
    expect(gateway.out).not.toContain('Server listening');
  } finally {
    await db.pool.query(`DELETE FROM prism.keys WHERE id = 'team-alpha'`);
    await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
  }
}, 30_000);

it('REQ-411: refuses startup without the workspace schema and checks enabled provider grants', async () => {
  const db = database();
  await migratePrism({ databaseUrl: db.url });
  await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  const start = (enabled: boolean) =>
    createPrismPool(urlAs('prism_gateway'), enabled).then((pool) => pool.end());
  try {
    await db.pool.query(
      'ALTER TABLE prism.keys RENAME COLUMN workspace_id TO missing_workspace_id',
    );
    try {
      await expect(start(false)).rejects.toThrow(/0013_provider_connections/);
    } finally {
      await db.pool.query(
        'ALTER TABLE prism.keys RENAME COLUMN missing_workspace_id TO workspace_id',
      );
    }
    await expect(start(true)).resolves.toBeUndefined();
    for (const [table, privilege] of [
      ['provider_credentials', 'SELECT'],
      ['provider_credentials', 'INSERT'],
      ['provider_connections', 'SELECT'],
      ['provider_connections', 'INSERT'],
      ['provider_connections', 'UPDATE (enabled)'],
      ['provider_connections', 'UPDATE (secret_ref)'],
      ['provider_connections', 'UPDATE (key_last_four)'],
      ['provider_connections', 'UPDATE (key_fingerprint)'],
      ['provider_credentials', 'UPDATE (revoked_at)'],
      ['provider_credentials', 'UPDATE (last_error)'],
      ['provider_credentials', 'UPDATE (last_error_at)'],
      ['workspace_routes', 'SELECT'],
      ['workspace_routes', 'INSERT'],
    ] as const) {
      await db.pool.query(`REVOKE ${privilege} ON prism.${table} FROM prism_gateway`);
      try {
        await expect(start(false)).resolves.toBeUndefined();
        await expect(start(true)).rejects.toThrow(/provider.*grants/i);
      } finally {
        await db.pool.query(`GRANT ${privilege} ON prism.${table} TO prism_gateway`);
      }
    }
  } finally {
    await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
  }
}, 30_000);

it('REQ-415: needs the routes table only with provider connections on', async () => {
  const db = database();
  await migratePrism({ databaseUrl: db.url });
  await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  const start = (enabled: boolean) =>
    createPrismPool(urlAs('prism_gateway'), enabled).then((pool) => pool.end());
  try {
    await db.pool.query('ALTER TABLE prism.workspace_routes RENAME TO missing_workspace_routes');
    try {
      await expect(start(false)).resolves.toBeUndefined();
      await expect(start(true)).rejects.toThrow(/0018_workspace_routes/);
    } finally {
      await db.pool.query('ALTER TABLE prism.missing_workspace_routes RENAME TO workspace_routes');
    }
  } finally {
    await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
  }
}, 30_000);

it('REQ-423: the gateway login writes keys only through the two key functions, and startup checks them when on', async () => {
  const db = database();
  await migratePrism({ databaseUrl: db.url });
  await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  const start = (external: boolean) =>
    createPrismPool(urlAs('prism_gateway'), true, external).then((pool) => pool.end());
  const gateway = new pg.Client({ connectionString: urlAs('prism_gateway') });
  await gateway.connect();
  const ws = 'ws_role_check';
  const mint = (id: string, n: number) =>
    gateway.query<{ ok: boolean }>(
      `SELECT prism.mint_external_key($1, $2, $3, 'app', '{c1/m1}', 60, 1000) AS ok`,
      [id, hashKey(`prism_role_${String(n)}`), ws],
    );
  try {
    const grants = await db.pool.query<{ what: string; can: boolean }>(`
      SELECT 'insert' AS what, has_table_privilege('prism_gateway', 'prism.keys', 'INSERT') AS can
      UNION ALL SELECT 'update ' || c, has_column_privilege('prism_gateway', 'prism.keys', c, 'UPDATE')
        FROM unnest(ARRAY['enabled', 'revoked_at', 'key_hash', 'allowed_models', 'origin']) AS c`);
    expect(grants.rows.filter((r) => r.can)).toEqual([]);
    await expect(
      gateway.query(
        `INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros)
         VALUES ('k_rogue', $1, '{c1/m1}', 1, 1)`,
        [hashKey('prism_rogue')],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    expect((await mint('ext_role_1', 1)).rows[0]?.ok).toBe(true);
    // Only external keys: the function refuses an id that isn't one.
    await expect(mint('k_relay_lookalike', 2)).rejects.toMatchObject({ code: '22023' });
    const revoke = await gateway.query<{ found: boolean }>(
      `SELECT prism.revoke_external_key($1, 'ext_role_1') AS found`,
      [ws],
    );
    expect(revoke.rows[0]?.found).toBe(true);
    // A revoked key can't be brought back by the gateway login.
    await expect(
      gateway.query(
        `UPDATE prism.keys SET enabled = true, revoked_at = NULL WHERE id = 'ext_role_1'`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const row = await db.pool.query<{ enabled: boolean; revoked: boolean }>(
      `SELECT enabled, revoked_at IS NOT NULL AS revoked FROM prism.keys WHERE id = 'ext_role_1'`,
    );
    expect(row.rows).toEqual([{ enabled: false, revoked: true }]);

    await expect(start(true)).resolves.toBeUndefined();
    for (const fn of [
      'prism.mint_external_key(text, text, text, text, text[], integer, bigint)',
      'prism.revoke_external_key(text, text)',
    ]) {
      await db.pool.query(`REVOKE EXECUTE ON FUNCTION ${fn} FROM prism_gateway`);
      try {
        await expect(start(false)).resolves.toBeUndefined();
        await expect(start(true)).rejects.toThrow(/0020_external_keys/);
      } finally {
        await db.pool.query(`GRANT EXECUTE ON FUNCTION ${fn} TO prism_gateway`);
      }
    }
  } finally {
    await gateway.end();
    await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
  }
}, 30_000);
