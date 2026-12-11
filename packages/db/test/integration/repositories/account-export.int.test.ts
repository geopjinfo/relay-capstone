import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createAccountExportRepository,
  createDb,
  createPool,
  type AccountExportRepository,
} from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login, so the functions run with the grants the api has (REQ-726, D-2407).
let db: TestDatabase;
let apiPool: pg.Pool;
let exports: AccountExportRepository;
const API_LOGIN = `relay_api_exp_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

const Doc = z.object({
  format: z.literal('relay.account_export'),
  version: z.literal(1),
  account: z.object({
    id: z.string(),
    email: z.string(),
    display_name: z.string().nullable(),
    has_password: z.boolean(),
    totp_enabled: z.boolean(),
  }),
  identities: z.array(z.object({ issuer: z.string(), email: z.string().nullable() })),
  terms_acceptances: z.array(z.object({ terms_version: z.string(), context: z.string() })),
  orgs: z.array(z.object({ org_id: z.string(), slug: z.string(), role: z.string() })),
  workspaces: z.array(z.object({ workspace_id: z.string(), org_id: z.string(), role: z.string() })),
  api_keys: z.array(z.record(z.string(), z.unknown())),
  sessions: z.array(z.record(z.string(), z.unknown())),
  approval_decisions: z.array(
    z.object({ id: z.string(), status: z.string(), workspace_id: z.string() }),
  ),
  approval_decisions_truncated: z.boolean(),
});

const pool = (url: string) =>
  createPool(
    {
      connectionString: url,
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );

async function newUser(): Promise<string> {
  const id = `usr_${randomUUID()}`;
  await db.pool.query('INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)', [
    id,
    `${id}@example.com`,
    'Mia',
  ]);
  return id;
}

const newId = () => `exp_${randomUUID()}`;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = pool(url.toString());
  exports = createAccountExportRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('export my data (REQ-726 part three, D-2407)', () => {
  it('REQ-726: an export gathers the account, links, terms, memberships, key metadata, sessions and decisions, without secrets', async () => {
    const me = await newUser();
    const other = await newUser();
    await db.pool.query(`
      INSERT INTO user_credentials (user_id, password_hash, totp_secret) VALUES ('${me}', '${HASH}', NULL);
      INSERT INTO user_identities (issuer, subject, user_id, email)
        VALUES ('https://accounts.google.com', 'g-${me}', '${me}', 'mia@gmail.test');
      INSERT INTO terms_acceptances (user_id, terms_version, context)
        VALUES ('${me}', '2026-12-01', 'signup');
      INSERT INTO organizations (id, name, slug, personal) VALUES ('org_x', 'X', 'xorg', false);
      INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_x', 'org_x', 'Main', 'main');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${me}', 'org_x', 'owner'),
        ('${other}', 'org_x', 'member');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_x', '${me}', 'owner'), ('ws_x', '${other}', 'approver');
      INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes, created_by_user_id)
        VALUES ('key_x_mine', 'ws_x', 'ci', 'rly_test_expkey01', decode(repeat('0a', 32), 'hex'),
                '{workflows:read}', '${me}'),
               ('key_x_other', 'ws_x', 'ci', 'rly_test_expkey02', decode(repeat('0b', 32), 'hex'),
                '{workflows:read}', '${other}');
      INSERT INTO sessions (id, token_sha256, user_id, method, expires_at, user_agent)
        VALUES ('ses_x_mine', decode(repeat('0c', 32), 'hex'), '${me}', 'local',
                now() + interval '1 day', 'Firefox');
    `);
    const wf = await insertWorkflow(db.pool, { workspaceId: 'ws_x' });
    for (const [who, node] of [
      [me, 'mine'],
      [other, 'theirs'],
    ] as const) {
      const run = newRunId();
      await db.pool.query(
        `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                           input, trace_id)
         SELECT $1, w.id, w.workspace_id, w.definition, 'running', 'manual', '{}', $2
           FROM workflows w WHERE w.id = $3`,
        [run, randomBytes(16).toString('hex'), wf],
      );
      await db.pool.query(
        `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
         VALUES ($1, 1, $2, 'approval', 'succeeded', 'ws_x')`,
        [run, node],
      );
      await db.pool.query(
        `INSERT INTO approvals (id, run_id, workspace_id, node_id, step_seq, message, status,
                                decided_by, decided_at, decided_via, decided_by_user_id,
                                decided_role, comment)
         VALUES ($1, $2, 'ws_x', $3, 1, 'm', 'approved', $4, now(), 'session', $4, 'owner', 'ok')`,
        [`apr_${node}`, run, node, who],
      );
    }

    const id = newId();
    expect(await exports.create(me, id)).toBe('created');
    const list = await exports.list(me);
    expect(list.map((e) => e.id)).toEqual([id]);
    const got = await exports.document(me, id);
    expect(got).not.toBeNull();
    const text = got?.text ?? '';
    expect(list[0]?.bytes).toBe(Buffer.byteLength(text, 'utf8'));
    const doc = Doc.parse(JSON.parse(text));
    expect(doc.account).toMatchObject({ id: me, has_password: true, totp_enabled: false });
    expect(doc.identities).toMatchObject([{ issuer: 'https://accounts.google.com' }]);
    expect(doc.terms_acceptances).toMatchObject([{ terms_version: '2026-12-01' }]);
    expect(doc.orgs).toMatchObject([{ org_id: 'org_x', slug: 'xorg', role: 'owner' }]);
    expect(doc.workspaces).toMatchObject([{ workspace_id: 'ws_x', role: 'owner' }]);
    expect(doc.api_keys.map((k) => k['id'])).toEqual(['key_x_mine']);
    expect(doc.sessions).toMatchObject([{ method: 'local', user_agent: 'Firefox' }]);
    expect(doc.approval_decisions.map((a) => a.id)).toEqual(['apr_mine']);
    expect(doc.approval_decisions_truncated).toBe(false);
    // No hash, token or secret column reaches the document.
    expect(text).not.toMatch(/argon2|secret_sha256|token_sha256|password_hash|totp_secret/);
  });

  it('REQ-726: one export an hour per person; an unknown or disabled user gets none', async () => {
    const me = await newUser();
    expect(await exports.create(me, newId())).toBe('created');
    expect(await exports.create(me, newId())).toBe('too_soon');
    await db.pool.query(
      `UPDATE account_exports SET created_at = now() - interval '61 minutes' WHERE user_id = $1`,
      [me],
    );
    expect(await exports.create(me, newId())).toBe('created');
    expect(await exports.list(me)).toHaveLength(2);
    expect(await exports.create(`usr_${randomUUID()}`, newId())).toBe('not_found');
    const gone = await newUser();
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [gone]);
    expect(await exports.create(gone, newId())).toBe('not_found');
  });

  it("REQ-726: nobody reads another person's export, and the api role can't read the table", async () => {
    const me = await newUser();
    const other = await newUser();
    const id = newId();
    expect(await exports.create(me, id)).toBe('created');
    expect(await exports.document(other, id)).toBeNull();
    expect(await exports.list(other)).toEqual([]);
    await expect(apiPool.query('SELECT id FROM account_exports')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('REQ-726: a lapsed export is neither listed nor served, and the next export deletes it', async () => {
    const me = await newUser();
    const old = newId();
    expect(await exports.create(me, old)).toBe('created');
    await db.pool.query(
      `UPDATE account_exports SET created_at = now() - interval '8 days',
                                  expires_at = now() - interval '1 day' WHERE id = $1`,
      [old],
    );
    expect(await exports.list(me)).toEqual([]);
    expect(await exports.document(me, old)).toBeNull();
    expect(await exports.create(me, newId())).toBe('created');
    const left = await db.pool.query('SELECT 1 FROM account_exports WHERE id = $1', [old]);
    expect(left.rowCount).toBe(0);
  });

  it('REQ-726: deleting the account through relay_delete_account deletes its exports, and the outbox takes the ready notice', async () => {
    const me = await newUser();
    expect(await exports.create(me, newId())).toBe('created');
    const { rows } = await apiPool.query<{ outcome: string }>(
      'SELECT relay_delete_account($1) AS outcome',
      [me],
    );
    expect(rows[0]?.outcome).toBe('deleted');
    const left = await db.pool.query('SELECT 1 FROM account_exports WHERE user_id = $1', [me]);
    expect(left.rowCount).toBe(0);
    await db.pool.query(
      `INSERT INTO email_outbox (id, template, to_address, subject, body_text)
       VALUES ($1, 'data_export', 'a@example.com', 's', 't')`,
      [`eml_${randomUUID()}`],
    );
  });

  it('REQ-726: an export and a deletion at once serialise on the user row, in either order', async () => {
    // Export first: the deletion waits, then its cascade removes the export.
    const first = await newUser();
    const a = await apiPool.connect();
    const b = await apiPool.connect();
    const bPid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    // True once b's backend is blocked on a lock; only b is looked at, so other tests can't count.
    const waitsOnLock = async (pid: number | undefined): Promise<boolean> => {
      for (let i = 0; i < 50; i += 1) {
        const r = await db.pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`,
          [pid],
        );
        if (r.rowCount === 1) return true;
        await new Promise((res) => setTimeout(res, 20));
      }
      return false;
    };
    try {
      await a.query('BEGIN');
      await a.query('SELECT relay_create_account_export($1, $2)', [first, newId()]);
      const deleting = b.query<{ outcome: string }>('SELECT relay_delete_account($1) AS outcome', [
        first,
      ]);
      expect(await waitsOnLock(bPid)).toBe(true);
      await a.query('COMMIT');
      expect((await deleting).rows[0]?.outcome).toBe('deleted');
      const left = await db.pool.query('SELECT 1 FROM account_exports WHERE user_id = $1', [first]);
      expect(left.rowCount).toBe(0);

      // Deletion first: the export waits, then finds no user.
      const second = await newUser();
      await a.query('BEGIN');
      expect(
        (await a.query<{ outcome: string }>('SELECT relay_delete_account($1) AS outcome', [second]))
          .rows[0]?.outcome,
      ).toBe('deleted');
      const exporting = b.query<{ outcome: string }>(
        'SELECT relay_create_account_export($1, $2) AS outcome',
        [second, newId()],
      );
      expect(await waitsOnLock(bPid)).toBe(true);
      await a.query('COMMIT');
      expect((await exporting).rows[0]?.outcome).toBe('not_found');
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      a.release(true);
      b.release(true);
    }
  });

  it('REQ-726: at most 5,000 decisions, newest first, with a flag when there were more', async () => {
    const me = await newUser();
    await db.pool.query(`
      INSERT INTO organizations (id, name, slug, personal) VALUES ('org_cap', 'Cap', 'capo', false);
      INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_cap', 'org_cap', 'Cap', 'cap');
    `);
    const wf = await insertWorkflow(db.pool, { workspaceId: 'ws_cap' });
    const run = newRunId();
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                         input, trace_id)
       SELECT $1, w.id, w.workspace_id, w.definition, 'running', 'manual', '{}', $2
         FROM workflows w WHERE w.id = $3`,
      [run, randomBytes(16).toString('hex'), wf],
    );
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
       SELECT $1, g, 'gate', 'approval', 'succeeded', 'ws_cap' FROM generate_series(1, 5001) g`,
      [run],
    );
    // Decision g was made g seconds after the first, so 5001 is the newest and 1 the oldest.
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, workspace_id, node_id, step_seq, message, status,
                              decided_by, decided_at, decided_via, decided_by_user_id,
                              decided_role)
       SELECT 'apr_cap_' || g, $1, 'ws_cap', 'gate', g, 'm', 'approved', $2,
              now() - interval '2 hours' + make_interval(secs => g), 'session', $2, 'owner'
         FROM generate_series(1, 5001) g`,
      [run, me],
    );
    const id = newId();
    expect(await exports.create(me, id)).toBe('created');
    const doc = Doc.parse(JSON.parse((await exports.document(me, id))?.text ?? '{}'));
    expect(doc.approval_decisions).toHaveLength(5000);
    expect(doc.approval_decisions[0]?.id).toBe('apr_cap_5001');
    expect(doc.approval_decisions.at(-1)?.id).toBe('apr_cap_2');
    expect(doc.approval_decisions_truncated).toBe(true);
  });

  it('REQ-726: the sweep deletes lapsed exports of anyone, up to its limit, and keeps live ones', async () => {
    const me = await newUser();
    const live = newId();
    expect(await exports.create(me, live)).toBe('created');
    const other = await newUser();
    const old = newId();
    expect(await exports.create(other, old)).toBe('created');
    await db.pool.query(
      `UPDATE account_exports SET created_at = now() - interval '8 days',
                                  expires_at = now() - interval '1 day' WHERE id = $1`,
      [old],
    );
    expect(await exports.purgeLapsed(0)).toBe(0);
    expect(await exports.purgeLapsed(100)).toBeGreaterThanOrEqual(1);
    const rows = await db.pool.query<{ id: string }>(
      'SELECT id FROM account_exports WHERE id = ANY($1)',
      [[live, old]],
    );
    expect(rows.rows.map((r) => r.id)).toEqual([live]);
  });
  it('REQ-726: the list is newest first and shows at most 20', async () => {
    const me = await newUser();
    const ids: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const id = newId();
      ids.push(id);
      expect(await exports.create(me, id)).toBe('created');
      // Each one an hour and a minute older than the next, so the hourly limit lets it through.
      await db.pool.query(
        `UPDATE account_exports SET created_at = created_at - make_interval(mins => 61 * (22 - $2))
          WHERE id = $1`,
        [id, i],
      );
    }
    const listed = await exports.list(me);
    expect(listed.map((e) => e.id)).toEqual(ids.slice(2).reverse());
  });
  it("REQ-726: the RUNBOOK's undo of 0200 runs cleanly, dry-run in a rolled-back transaction", async () => {
    const runbook = readFileSync(
      new URL('../../../../../docs/RUNBOOK.md', import.meta.url),
      'utf8',
    );
    const section = runbook.slice(runbook.indexOf('### Undoing 0200'));
    const undo = /```sql\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
    expect(undo).toContain('DROP TABLE account_exports;');
    const me = await newUser();
    expect(await exports.create(me, newId())).toBe('created');
    await db.pool.query(
      `INSERT INTO email_outbox (id, template, to_address, subject, body_text)
       VALUES ($1, 'data_export', 'b@example.com', 's', 't')`,
      [`eml_${randomUUID()}`],
    );
    const client = await db.pool.connect();
    try {
      await client.query(undo.replace(/^COMMIT;\s*$/m, ''));
      const left = await client.query(`SELECT to_regclass('account_exports') AS t`);
      expect(left.rows[0]).toEqual({ t: null });
      await client.query('ROLLBACK');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release(true);
    }
    expect((await exports.list(me)).length).toBe(1);
  });
});
