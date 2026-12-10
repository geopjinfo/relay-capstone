import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErrorBody, LimitsList, SettingsList, type ApiKeyScope } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const url = '/settings/limits';
let keys = 0;

async function keyWith(h: ApiHarness, scope: ApiKeyScope): Promise<Record<string, string>> {
  keys += 1;
  const id = `key_limits_${String(keys)}`;
  const k = mintApiKey('test');
  await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
    id,
    name: id,
    prefix: k.prefix,
    secretSha256: k.secretSha256,
    scopes: [scope],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${k.key}` };
}

describe('limits in production', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_RATE_API_KEY: '42',
        RELAY_MAX_READY_JOBS: '500',
      },
    });
  });
  afterAll(async () => h.close());

  it('REQ-442: lists each limit with its effective value, source, env name and whether it is enforced', async () => {
    const headers = await keyWith(h, 'settings:manage');
    const response = await h.app.inject({ method: 'GET', url, headers });
    expect(response.statusCode, response.body).toBe(200);
    const { limits } = LimitsList.parse(response.json());
    const byKey = new Map(limits.map((limit) => [limit.key, limit]));
    expect([...byKey.keys()]).toEqual([
      'hook_ip',
      'hook_workflow',
      'api_key',
      'rate_window_seconds',
      'max_ready_jobs',
      'max_body_bytes',
    ]);
    expect(byKey.get('api_key')).toEqual({
      key: 'api_key',
      value: 42,
      unit: 'requests',
      source: 'env',
      env: 'RELAY_RATE_API_KEY',
      flag: 'RELAY_RATE_LIMITS',
      enforced: true,
      // Env wins, so a stored value would change nothing.
      editable: false,
    });
    expect(byKey.get('hook_workflow')).toMatchObject({
      value: 600,
      source: 'default',
      enforced: true,
      editable: true,
    });
    expect(byKey.get('rate_window_seconds')).toMatchObject({
      unit: 'seconds',
      source: 'default',
      env: 'RELAY_RATE_WINDOW_SECONDS',
      editable: false,
    });
    expect(byKey.get('max_ready_jobs')).toEqual({
      key: 'max_ready_jobs',
      value: 500,
      unit: 'jobs',
      source: 'env',
      env: 'RELAY_MAX_READY_JOBS',
      flag: 'RELAY_QUEUE_ADMISSION',
      enforced: true,
      editable: false,
    });
    expect(byKey.get('max_body_bytes')).toEqual({
      key: 'max_body_bytes',
      value: 1_048_576,
      unit: 'bytes',
      source: 'default',
      env: null,
      flag: null,
      enforced: true,
      editable: false,
    });
  });

  it('REQ-442: a rate limit shows the same value and source as the runtime settings list', async () => {
    const headers = await keyWith(h, 'settings:manage');
    const [limits, settings] = await Promise.all([
      h.app.inject({ method: 'GET', url, headers }),
      h.app.inject({ method: 'GET', url: '/settings/runtime', headers }),
    ]);
    const listed = SettingsList.parse(settings.json());
    const compared = LimitsList.parse(limits.json()).limits.flatMap((limit) => {
      const setting = listed.find((s) => s.key === limit.key);
      return setting === undefined
        ? []
        : [
            [
              { value: limit.value, source: limit.source },
              { value: setting.value, source: setting.source },
            ],
          ];
    });
    // The three rate limits and their window are in both lists.
    expect(compared).toHaveLength(4);
    for (const [limit, setting] of compared) expect(limit).toEqual(setting);
  });

  it('REQ-787: single mode limits no session and has no org request limit, so the list carries neither', async () => {
    const headers = await keyWith(h, 'settings:manage');
    const response = await h.app.inject({ method: 'GET', url, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(Object.keys(z.record(z.string(), z.unknown()).parse(response.json()))).toEqual([
      'limits',
    ]);
  });

  it('REQ-442: a key without settings:manage is refused', async () => {
    const headers = await keyWith(h, 'runs:read');
    const response = await h.app.inject({ method: 'GET', url, headers });
    expect(response.statusCode).toBe(403);
    expect(ErrorBody.parse(response.json()).error.message).toContain(
      'lacks the settings:manage scope',
    );
  });
});

describe('limits with the flags off', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_RATE_LIMITS: 'false',
        RELAY_QUEUE_ADMISSION: 'false',
      },
    });
  });
  afterAll(async () => h.close());

  it('REQ-442: a limit whose flag is off still shows the value it would use, marked not enforced', async () => {
    const headers = await keyWith(h, 'settings:manage');
    const response = await h.app.inject({ method: 'GET', url, headers });
    expect(response.statusCode, response.body).toBe(200);
    const byKey = new Map(LimitsList.parse(response.json()).limits.map((l) => [l.key, l]));
    expect(byKey.get('hook_ip')).toMatchObject({ value: 300, enforced: false });
    expect(byKey.get('max_ready_jobs')).toMatchObject({
      value: 10_000,
      source: 'default',
      enforced: false,
    });
    expect(byKey.get('max_body_bytes')).toMatchObject({ enforced: true });
  });
});
