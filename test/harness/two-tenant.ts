import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';

// The two-tenant fixture (REQ-704): one factory that every leak and isolation test seeds from, so
// "tenant B has rows of every kind" means the same thing in every suite. It writes through the
// owner pool, below RLS, as a migration would.

/** A key as the api stores it: the token is shown once, only its hash and prefix are kept. */
export interface SeedApiKey {
  readonly token: string;
  readonly prefix: string;
  readonly secretSha256: Buffer;
}

export interface TenantSeed {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly userEmail: string;
  readonly apiKeyId: string;
  /** Usable only when the caller passed `mintApiKey`; otherwise a token no api accepts. */
  readonly apiKeyToken: string;
  /** A published workflow with a run parked on its approval gate. */
  readonly workflowId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly secretName: string;
  readonly connectionName: string;
}

export interface TwoTenants {
  readonly a: TenantSeed;
  readonly b: TenantSeed;
}

export interface TwoTenantOptions {
  /**
   * `default` puts tenant A in `org_default`/`ws_default`, the one workspace single mode serves,
   * so api tests can call as A with the demo token. `fresh` gives A its own org too.
   */
  readonly a?: 'default' | 'fresh';
  /** The api's minting, so the keys authenticate; the fixture stays free of api code. */
  readonly mintApiKey?: () => SeedApiKey;
}

const ALL_SCOPES = [
  'workflows:read',
  'workflows:write',
  'runs:read',
  'runs:write',
  'approvals:read',
  'approvals:decide',
  'settings:manage',
];

/** A row the table accepts and no api does: the body is one character short of a key's 36. */
function inertKey(): SeedApiKey {
  const token = `rly_test_${randomBytes(18).toString('hex').slice(0, 35)}`;
  return {
    token,
    prefix: token.slice(0, 17),
    secretSha256: createHash('sha256').update(token).digest(),
  };
}

const shortId = (): string => randomUUID().replaceAll('-', '').slice(0, 12);

async function seedTenant(
  c: pg.PoolClient,
  label: 'a' | 'b',
  where: { orgId: string; workspaceId: string; fresh: boolean },
  mint: () => SeedApiKey,
): Promise<TenantSeed> {
  const tag = `${label}${shortId()}`;
  const { orgId, workspaceId } = where;
  if (where.fresh) {
    await c.query(`INSERT INTO organizations (id, name) VALUES ($1, $2)`, [
      orgId,
      `Org ${label.toUpperCase()}`,
    ]);
    await c.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $3)`, [
      workspaceId,
      orgId,
      `Workspace ${label.toUpperCase()}`,
    ]);
    // A real org always has a plan row (relay_create_org); empty limits mean none are set.
    await c.query(`INSERT INTO org_plans (org_id, plan_key) VALUES ($1, 'free')`, [orgId]);
  }
  const userId = `usr_${tag}`;
  const userEmail = `${tag}@tenant-${label}.example`;
  await c.query(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)`, [
    userId,
    userEmail,
    `User ${label.toUpperCase()}`,
  ]);
  await c.query(`INSERT INTO org_memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [
    userId,
    orgId,
  ]);
  await c.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [workspaceId, userId],
  );

  const key = mint();
  const apiKeyId = `key_${tag}`;
  await c.query(
    `INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [apiKeyId, workspaceId, `Key ${label}`, key.prefix, key.secretSha256, ALL_SCOPES, userId],
  );

  const workflowId = `wf_${tag}`;
  const definition = {
    id: workflowId,
    name: `Tenant ${label.toUpperCase()} flow`,
    trigger: { type: 'manual' },
    entry: 'gate',
    limits: { max_steps: 5 },
    nodes: [
      { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'done' },
      { id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } },
    ],
  };
  await c.query(
    `INSERT INTO workflows (id, name, status, definition, published_at, published_version, workspace_id)
     VALUES ($1, $2, 'published', $3, now(), 1, $4)`,
    [workflowId, definition.name, definition, workspaceId],
  );
  await c.query(
    `INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     VALUES ($1, $2, 1, $3)`,
    [workspaceId, workflowId, definition],
  );

  // A run parked on its gate: a run, its step, its pending approval and a parked job.
  const runId = `run_${randomUUID()}`;
  const approvalId = `apr_${tag}`;
  await c.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, workspace_id, input)
     VALUES ($1, $2, $3, 'waiting_approval', 'manual', $4, $5)`,
    [runId, workflowId, definition, workspaceId, { tenant: label }],
  );
  await c.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
     VALUES ($1, 1, 'gate', 'approval', 'waiting', $2)`,
    [runId, workspaceId],
  );
  await c.query(
    `INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
     VALUES ($1, $2, 'gate', 1, 'ok?', $3)`,
    [approvalId, runId, workspaceId],
  );

  // Secrets and connections hang off the workspace's data key. The ciphertext is a placeholder:
  // isolation tests look for names and ids, never decrypt.
  await c.query(
    `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key)
     VALUES ($1, '0123456789abcdef', '\\x00') ON CONFLICT DO NOTHING`,
    [workspaceId],
  );
  const secretName = `SECRET_${label.toUpperCase()}_${shortId()}`;
  await c.query(
    `INSERT INTO secrets (workspace_id, name, version, ciphertext) VALUES ($1, $2, 1, '\\x00')`,
    [workspaceId, secretName],
  );
  const connectionName = `Conn_${label.toUpperCase()}_${shortId()}`;
  // One statement, so the deferred pointer from the connection to its version holds at commit.
  await c.query(
    `WITH conn AS (
       INSERT INTO connections (workspace_id, name, type, current_version) VALUES ($1, $2, 'bearer', 1)
     )
     INSERT INTO connection_versions
       (workspace_id, name, version, type, config, allowed_origins, secrets_from, ciphertext)
     VALUES ($1, $2, 1, 'bearer', '{}', ARRAY['https://tenant-${label}.example:443'], 1, '\\x00')`,
    [workspaceId, connectionName],
  );
  // A workspace-scope AI budget, keyed by the workspace id.
  await c.query(
    `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
     VALUES ($1, 'workspace', '', 5000000) ON CONFLICT DO NOTHING`,
    [workspaceId],
  );

  return {
    orgId,
    workspaceId,
    userId,
    userEmail,
    apiKeyId,
    apiKeyToken: key.token,
    workflowId,
    runId,
    approvalId,
    secretName,
    connectionName,
  };
}

/**
 * Seeds tenant A and tenant B with one row of each kind the leak suites probe. Ids are fresh on
 * every call, so a test file may call it more than once. Tenant B always gets its own org and
 * workspace, so anything that crosses from A to B crosses an org boundary too.
 */
export async function seedTwoTenants(
  pool: pg.Pool,
  options: TwoTenantOptions = {},
): Promise<TwoTenants> {
  const mint = options.mintApiKey ?? inertKey;
  const fresh = (label: 'a' | 'b') => {
    const id = `${label}${shortId()}`;
    return { orgId: `org_${id}`, workspaceId: `ws_${id}`, fresh: true };
  };
  const whereA =
    options.a === 'fresh'
      ? fresh('a')
      : { orgId: 'org_default', workspaceId: 'ws_default', fresh: false };
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const a = await seedTenant(c, 'a', whereA, mint);
    const b = await seedTenant(c, 'b', fresh('b'), mint);
    await c.query('COMMIT');
    return { a, b };
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}
