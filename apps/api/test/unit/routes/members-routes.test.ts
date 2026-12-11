import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createMembersController } from '../../../src/controllers/members-controller.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import type {
  SecurityEvent,
  SecurityEventSink,
} from '../../../src/observability/security-events.js';
import { inviteAcceptanceRoute, membersRoutes } from '../../../src/routes/members-routes.js';
import type { MembersService } from '../../../src/services/members-service.js';
import { fail } from '../../../src/services/result.js';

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

it('REQ-435: invitation acceptance records its auth failures as security events (REQ-216)', async () => {
  const recorded: { event: SecurityEvent; reason: string }[] = [];
  const events: SecurityEventSink = {
    record: (_req, event, fields) => {
      recorded.push({ event, reason: fields.reason });
    },
  };
  const accept = vi.fn<MembersService['accept']>();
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
      platformRoutes: [],
      publicRoutes: [inviteAcceptanceRoute(controller, { events })],
      sessions: { find: () => Promise.resolve(null), touch: () => undefined },
      access: {
        workspaceId: 'home',
        accessOf: () => Promise.resolve(null),
        workflowOf: () => Promise.resolve(null),
      },
    },
  );
  const cookie = sessionCookie(mintSessionToken().token, 60).split(';')[0] ?? '';
  const post = (headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/workspace/invites/accept',
      headers,
      payload: { token: `rly_inv_${'x'.repeat(43)}` },
    });
  const signedIn = { cookie, 'x-relay-csrf': '1' };
  const take = () => recorded.splice(0);
  try {
    expect((await post({ cookie })).statusCode).toBe(403);
    expect(take()).toEqual([{ event: 'csrf_rejected', reason: 'invite_accept' }]);
    expect((await post({ authorization: 'Bearer x', 'x-relay-csrf': '1' })).statusCode).toBe(403);
    expect(take()).toEqual([{ event: 'bearer_rejected', reason: 'invite_accept' }]);
    // No credential at all is a plain 401, as on every other route.
    expect((await post({ 'x-relay-csrf': '1' })).statusCode).toBe(401);
    expect(take()).toEqual([]);
    const malformed = { cookie: '__Host-relay_session=bad', 'x-relay-csrf': '1' };
    expect((await post(malformed)).statusCode).toBe(401);
    expect(take()).toEqual([{ event: 'session_rejected', reason: 'malformed_cookie' }]);
    accept.mockResolvedValueOnce(fail('unauthorized', 'Missing or invalid session'));
    expect((await post(signedIn)).statusCode).toBe(401);
    expect(take()).toEqual([{ event: 'session_rejected', reason: 'no_active_session' }]);
    accept.mockResolvedValueOnce(
      fail('forbidden', 'Sign in with the verified email on the invitation'),
    );
    expect((await post(signedIn)).statusCode).toBe(403);
    expect(take()).toEqual([{ event: 'session_forbidden', reason: 'invite_email_unverified' }]);
    accept.mockResolvedValueOnce(fail('sso_required', 'Use SSO'));
    expect((await post(signedIn)).statusCode).toBe(403);
    expect(take()).toEqual([{ event: 'session_forbidden', reason: 'sso_required' }]);
    // An unknown or spent token is not an auth failure.
    accept.mockResolvedValueOnce(fail('not_found', 'Invitation is invalid or expired'));
    expect((await post(signedIn)).statusCode).toBe(404);
    expect(take()).toEqual([]);
  } finally {
    await app.close();
  }
});
