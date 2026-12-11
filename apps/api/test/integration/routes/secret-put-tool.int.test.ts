import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const run = promisify(execFile);
const API_DIR = fileURLToPath(new URL('../../..', import.meta.url));
const TSX = fileURLToPath(new URL('../../../../../node_modules/.bin/tsx', import.meta.url));
const KEK = Buffer.alloc(32, 5).toString('base64');
const VALUE = 'Bearer demo-github-token-never-printed';

async function secretPut(
  databaseUrl: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const out = await run(TSX, ['--conditions=@relay/source', 'src/secret-put.ts', ...args], {
      cwd: API_DIR,
      env: { PATH: process.env['PATH'] ?? '', DATABASE_URL: databaseUrl, NODE_ENV: 'test', ...env },
      timeout: 60_000,
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    const field = (name: string): unknown =>
      typeof err === 'object' && err !== null ? Reflect.get(err, name) : undefined;
    const code = field('code');
    const text = (name: string): string => {
      const v = field(name);
      return typeof v === 'string' ? v : '';
    };
    return {
      code: typeof code === 'number' ? code : -1,
      stdout: text('stdout'),
      stderr: text('stderr'),
    };
  }
}

// Each case spawns the tool through tsx, a few seconds a run on a loaded machine.
describe('secret-put tool (REQ-509 part three)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_SECRETS: 'true', RELAY_SECRETS_KEK: KEK },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-509: stores a secret the api lists, keeps it with --if-absent, and never prints the value', async () => {
    const env = { RELAY_SECRETS_KEK: KEK, RELAY_SECRET_VALUE: VALUE };
    const first = await secretPut(h.tdb.url, ['--name', 'GITHUB_TOKEN', '--if-absent'], env);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toBe('Stored GITHUB_TOKEN version 1.\n');
    const again = await secretPut(h.tdb.url, ['--name', 'GITHUB_TOKEN', '--if-absent'], env);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toBe('Kept GITHUB_TOKEN: version 1 is active.\n');
    // Without --if-absent it adds the next version, as a PUT on the api does.
    const next = await secretPut(h.tdb.url, ['--name', 'GITHUB_TOKEN'], env);
    expect(next.stdout).toBe('Stored GITHUB_TOKEN version 2.\n');
    for (const out of [first, again, next]) expect(out.stdout + out.stderr).not.toContain(VALUE);

    const listed = await h.app.inject({
      method: 'GET',
      url: '/secrets/GITHUB_TOKEN',
      headers: AUTH,
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.body).toContain('"current_version":2');
    expect(listed.body).not.toContain(VALUE);

    const audit = await h.tdb.pool.query<{ actor_type: string; channel: string; summary: unknown }>(
      `SELECT actor_type, channel, summary FROM audit_events
        WHERE area = 'secrets' AND target_id = 'GITHUB_TOKEN' ORDER BY id`,
    );
    expect(audit.rows.map((r) => [r.actor_type, r.channel])).toEqual([
      ['system', 'cli'],
      ['system', 'cli'],
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(VALUE);
  }, 60_000);

  it('REQ-509: refuses a bad name, an empty value or a missing KEK before touching the database', async () => {
    const bad = await secretPut('postgres://nobody@127.0.0.1:1/none', ['--name', '1BAD'], {
      RELAY_SECRETS_KEK: KEK,
      RELAY_SECRET_VALUE: VALUE,
    });
    expect([bad.code, bad.stderr]).toEqual([2, expect.stringContaining('a valid --name')]);
    const empty = await secretPut('postgres://nobody@127.0.0.1:1/none', ['--name', 'X'], {
      RELAY_SECRETS_KEK: KEK,
    });
    expect([empty.code, empty.stderr]).toEqual([2, expect.stringContaining('RELAY_SECRET_VALUE')]);
    const noKek = await secretPut('postgres://nobody@127.0.0.1:1/none', ['--name', 'X'], {
      RELAY_SECRET_VALUE: VALUE,
    });
    expect(noKek.code).toBe(2);
    expect(noKek.stderr).toContain('RELAY_SECRETS_KEK');
  }, 60_000);
  it('REQ-509: reads the value from RELAY_SECRET_VALUE_FILE first, and stores again once every version is revoked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-put-'));
    try {
      const file = join(dir, 'value');
      writeFileSync(file, 'Bearer from-the-file\n');
      const env = {
        RELAY_SECRETS_KEK: KEK,
        RELAY_SECRET_VALUE: 'ignored',
        RELAY_SECRET_VALUE_FILE: file,
      };
      const made = await secretPut(h.tdb.url, ['--name', 'FILE_TOKEN', '--if-absent'], env);
      expect(made.stdout, made.stderr).toBe('Stored FILE_TOKEN version 1.\n');
      const sealed = await h.tdb.pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM secrets WHERE name = 'FILE_TOKEN'",
      );
      expect(sealed.rows[0]?.n).toBe('1');
      const revoke = await h.app.inject({
        method: 'POST',
        url: '/secrets/FILE_TOKEN/versions/1/revoke',
        headers: AUTH,
      });
      expect(revoke.statusCode, revoke.body).toBe(200);
      const again = await secretPut(h.tdb.url, ['--name', 'FILE_TOKEN', '--if-absent'], env);
      expect(again.stdout, again.stderr).toBe('Stored FILE_TOKEN version 2.\n');

      const missing = await secretPut(h.tdb.url, ['--name', 'FILE_TOKEN'], {
        RELAY_SECRETS_KEK: KEK,
        RELAY_SECRET_VALUE_FILE: join(dir, 'nope'),
      });
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('ENOENT');
      writeFileSync(file, 'x'.repeat(16_385));
      const big = await secretPut(h.tdb.url, ['--name', 'FILE_TOKEN'], env);
      expect([big.code, big.stderr]).toEqual([2, expect.stringContaining('longer than 16384')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('REQ-719: --workspace stores the secret in that workspace with its audit row there, and refuses an unknown or malformed one writing nothing', async () => {
    await h.tdb.pool.query(`
      INSERT INTO organizations (id, name) VALUES ('org_sp_trial', 'Demo') ON CONFLICT DO NOTHING;
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_sp_trial', 'org_sp_trial', 'Demo')
        ON CONFLICT DO NOTHING;
    `);
    const env = { RELAY_SECRETS_KEK: KEK, RELAY_SECRET_VALUE: VALUE };
    const args = ['--name', 'GH_TRIAL', '--workspace', 'ws_sp_trial', '--if-absent'];
    const made = await secretPut(h.tdb.url, args, env);
    expect(made.stdout, made.stderr).toBe('Stored GH_TRIAL version 1.\n');
    const kept = await secretPut(h.tdb.url, args, env);
    expect(kept.stdout, kept.stderr).toBe('Kept GH_TRIAL: version 1 is active.\n');
    const rows = await h.tdb.pool.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM secrets WHERE name = 'GH_TRIAL'",
    );
    expect(rows.rows).toEqual([{ workspace_id: 'ws_sp_trial' }]);
    const audit = await h.tdb.pool.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM audit_events WHERE area = 'secrets' AND target_id = 'GH_TRIAL'",
    );
    expect(audit.rows).toEqual([{ workspace_id: 'ws_sp_trial' }]);

    const unknown = await secretPut(
      h.tdb.url,
      ['--name', 'GH_NOWHERE', '--workspace', 'ws_nowhere'],
      env,
    );
    expect([unknown.code, unknown.stderr]).toEqual([
      1,
      expect.stringContaining('workspace ws_nowhere does not exist'),
    ]);
    const malformed = await secretPut(h.tdb.url, ['--name', 'GH_NOWHERE', '--workspace', 'x'], env);
    expect([malformed.code, malformed.stderr]).toEqual([2, expect.stringContaining('--workspace')]);
    const none = await h.tdb.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM secrets WHERE name = 'GH_NOWHERE'",
    );
    expect(none.rows[0]?.n).toBe('0');
    const noAudit = await h.tdb.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM audit_events WHERE target_id = 'GH_NOWHERE'",
    );
    expect(noAudit.rows[0]?.n).toBe('0');
  }, 60_000);
});
