import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const run = promisify(execFile);
const API_DIR = fileURLToPath(new URL('../../..', import.meta.url));
const TSX = fileURLToPath(new URL('../../../../../node_modules/.bin/tsx', import.meta.url));

async function keyCreate(
  databaseUrl: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const out = await run(TSX, ['--conditions=@relay/source', 'src/key-create.ts', ...args], {
      cwd: API_DIR,
      env: { PATH: process.env['PATH'] ?? '', DATABASE_URL: databaseUrl, NODE_ENV: 'test' },
      timeout: 60_000,
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    // execFile's error carries the exit code and both streams.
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

describe('production without the demo token (REQ-276)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    // The production default, which the harness otherwise turns back on for other tests.
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN_DISABLED: 'true' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-276: the demo token is refused, and the operator tool makes the first key, printed once and audited as the system', async () => {
    const demo = await h.app.inject({ method: 'GET', url: '/workflows', headers: AUTH });
    expect(demo.statusCode).toBe(401);

    const made = await keyCreate(h.tdb.url, [
      '--name',
      'deploy',
      '--scope',
      'workflows:read,runs:read',
    ]);
    expect(made.code, made.stderr).toBe(0);
    expect(made.stderr).toContain('a test key');
    const key = /^\s+(rly_test_\S+)$/m.exec(made.stdout)?.[1];
    expect(key).toBeDefined();
    const list = await h.app.inject({
      method: 'GET',
      url: '/workflows',
      headers: { authorization: `Bearer ${String(key)}` },
    });
    expect(list.statusCode).toBe(200);
    // No key can manage keys, so the first one cannot mint more (REQ-212).
    const write = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { authorization: `Bearer ${String(key)}` },
      payload: { name: 'more', scopes: ['runs:read'] },
    });
    expect(write.statusCode).toBe(403);

    const rows = await h.db
      .selectFrom('audit_events')
      .select(['actor_type', 'actor_id', 'channel', 'summary'])
      .where('area', '=', 'api_keys')
      .where('action', '=', 'created')
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_type: 'system', actor_id: null, channel: 'cli' });
    expect(JSON.stringify(rows[0]?.summary)).not.toContain(String(key).slice(-8));
  });

  it('REQ-276: the tool refuses bad arguments with usage and makes nothing', async () => {
    const bad = await keyCreate(h.tdb.url, ['--name', 'x', '--scope', 'keys:write']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('usage: key-create');
    const unknown = await keyCreate(h.tdb.url, ['--name', 'x', '--scope', 'runs:read', '--admin']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('usage: key-create');
    const count = await h.db
      .selectFrom('api_keys')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('name', '=', 'x')
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(0);
  });
});
