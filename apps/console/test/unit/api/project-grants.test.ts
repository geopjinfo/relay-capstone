import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import {
  listProjectGrants,
  removeProjectGrant,
  setProjectGrant,
} from '../../../src/api/endpoints.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { fakeFetch, json, memoryStorage } from '../../support/fake-api.js';

describe('REQ-451: project grant calls', () => {
  it('REQ-451: list, set and remove never send a stored bearer token', async () => {
    const tokens = createTokenStore(memoryStorage());
    tokens.set('tok-123');
    const grant = { user_id: 'usr_ed', email: 'ed@example.com', role: 'viewer' };
    const fake = fakeFetch({
      'GET /projects/prj_a/grants': () => json(200, { grants: [grant] }),
      'PUT /projects/prj_a/grants/usr_ed': () => json(200, grant),
      'DELETE /projects/prj_a/grants/usr_ed': () => new Response(null, { status: 204 }),
    });
    const client = createApiClient({ fetch: fake.fetch, tokens });
    expect(await listProjectGrants(client, 'prj_a', new AbortController().signal)).toEqual([grant]);
    expect(await setProjectGrant(client, 'prj_a', 'usr_ed', 'viewer')).toEqual(grant);
    await removeProjectGrant(client, 'prj_a', 'usr_ed');
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /projects/prj_a/grants',
      'PUT /projects/prj_a/grants/usr_ed',
      'DELETE /projects/prj_a/grants/usr_ed',
    ]);
    expect(fake.calls[1]?.body).toBe(JSON.stringify({ role: 'viewer' }));
    for (const call of fake.calls) expect(call.headers.get('authorization')).toBeNull();
  });
});
