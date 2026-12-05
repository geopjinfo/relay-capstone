import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createMembersController } from '../../../src/controllers/members-controller.js';
import { inviteAcceptanceRoute, membersRoutes } from '../../../src/routes/members-routes.js';

it('REQ-435: all four workspace writes document the required CSRF header', async () => {
  const accept = vi.fn();
  const controller = createMembersController(
    { list: vi.fn(), change: vi.fn(), issue: vi.fn(), accept },
    true,
  );
  const app = buildApi(
    loadApiConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://relay:relay@127.0.0.1:1/relay',
      RELAY_PROFILE: 'production',
      RELAY_API_KEYS: 'false',
      RELAY_LOCAL_LOGIN: 'true',
    }),
    {
      logger: pino({ level: 'silent' }),
      platformRoutes: [membersRoutes(controller)],
      publicRoutes: [inviteAcceptanceRoute(controller)],
      sessions: {
        find: () => Promise.resolve({ userId: 'usr_admin', sessionId: 'session' }),
        touch: () => undefined,
      },
      access: {
        workspaceId: 'home',
        accessOf: () => Promise.resolve({ role: 'admin', grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    },
  );
  try {
    await app.ready();
    const paths = app.swagger().paths;
    for (const operation of [
      paths?.['/workspace/members/{userId}']?.patch,
      paths?.['/workspace/members/{userId}']?.delete,
      paths?.['/workspace/invites']?.post,
      paths?.['/workspace/invites/accept']?.post,
    ]) {
      expect(operation?.parameters).toContainEqual({
        in: 'header',
        name: 'x-relay-csrf',
        required: true,
        schema: { type: 'string', enum: ['1'] },
      });
    }
    const refused = await app.inject({
      method: 'POST',
      url: '/workspace/invites/accept',
      payload: { token: `rly_inv_${'x'.repeat(43)}` },
    });
    expect(refused.statusCode).toBe(403);
    expect(accept).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
