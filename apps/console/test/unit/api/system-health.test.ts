import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { getSystemHealth } from '../../../src/api/system-health.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { fakeFetch, json, memoryStorage } from '../../support/fake-api.js';

describe('REQ-433: System health call', () => {
  it('REQ-433: reads /ops/health on the session and never sends a stored bearer token', async () => {
    const tokens = createTokenStore(memoryStorage());
    tokens.set('tok-123');
    const body = { status: 'ok', checked_at: '2026-12-05T12:00:00.000Z', checks: [] };
    const fake = fakeFetch({ 'GET /ops/health': () => json(200, body) });
    const client = createApiClient({ fetch: fake.fetch, tokens });
    expect(await getSystemHealth(client, new AbortController().signal)).toEqual(body);
    expect(fake.calls.map((c) => c.path)).toEqual(['/ops/health']);
    expect(fake.calls[0]?.headers.get('authorization')).toBeNull();
  });
});
