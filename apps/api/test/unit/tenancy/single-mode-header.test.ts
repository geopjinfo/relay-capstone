import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_HEADER } from '@relay/contract';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { currentWorkspaceId, tenancyMode } from '../../../src/tenancy/request-tenant.js';

const TOKEN = 't'.repeat(43);

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('single mode and the workspace header', () => {
  it('REQ-710: single mode ignores X-Relay-Workspace; every request acts in ws_default', async () => {
    expect(tenancyMode()).toBe('single');
    app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_DEMO_TOKEN: TOKEN,
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [(a) => a.get('/runs', () => ({ ws: currentWorkspaceId() }))],
        publicRoutes: [],
      },
    );
    for (const header of [{}, { [WORKSPACE_HEADER]: 'ws_other' }, { [WORKSPACE_HEADER]: '!bad' }]) {
      const res = await app.inject({
        method: 'GET',
        url: '/runs',
        headers: { authorization: `Bearer ${TOKEN}`, ...header },
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ws: 'ws_default' });
    }
  });
});
