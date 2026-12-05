import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { SessionView } from '@relay/contract';
import { createAuthController } from '../../../src/controllers/auth-controller.js';
import type { LoginService, SessionDetails } from '../../../src/services/login-service.js';

const details: SessionDetails = {
  id: 'ses_1',
  user: { id: 'usr_1', email: 'ana@example.com', displayName: null },
  method: 'local',
  createdAt: new Date('2026-12-05T10:00:00Z'),
  expiresAt: new Date('2026-12-05T22:00:00Z'),
  idleSeconds: 1800,
};

const service: LoginService = {
  login: () =>
    Promise.resolve({
      ok: true,
      value: { token: 'tok', sessionId: 'ses_1', session: details },
      accountRef: 'ref',
    }),
  current: () => Promise.resolve({ ok: true, value: details }),
  logout: () => Promise.resolve({ ok: true, value: null }),
};

const request = { ip: '127.0.0.1', userAgent: null, log: pino({ level: 'silent' }) };
const login = { email: 'ana@example.com', password: 'pw', code: '123456' };

describe('session role (REQ-359)', () => {
  it('REQ-359: sign-in and the session answer carry the member’s workspace role', async () => {
    const asked: string[] = [];
    const controller = createAuthController(
      service,
      { local: true, oidc: false },
      {
        roleOf: (userId) => {
          asked.push(userId);
          return Promise.resolve('viewer');
        },
      },
    );
    for (const res of [await controller.login(login, request), await controller.session('tok')]) {
      expect(SessionView.parse(res.body).workspace_role).toBe('viewer');
    }
    expect(asked).toEqual(['usr_1', 'usr_1']);
  });

  it('REQ-359: a signed-in non-member, or an api with no role lookup, sends no role', async () => {
    const none = createAuthController(
      service,
      { local: true, oidc: false },
      { roleOf: () => Promise.resolve(null) },
    );
    const bare = createAuthController(service, { local: true, oidc: false });
    for (const controller of [none, bare]) {
      const res = await controller.session('tok');
      expect(SessionView.parse(res.body)).not.toHaveProperty('workspace_role');
    }
  });
});
