import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { RateLimiter, RateScope, RateVerdict } from '@relay/platform';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import type { SecurityEventSink } from '../../../src/observability/security-events.js';
import { sessionCookieRateLimit } from '../../../src/routes/rate-limit-hooks.js';
import {
  currentWorkspaceId,
  DEFAULT_TENANT,
  setTenancyMode,
} from '../../../src/tenancy/request-tenant.js';

// REQ-787, D-2625: the session limit on cookie routes outside the platform group.
const minted = mintSessionToken();
const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';

function harness(opts: {
  limiter: boolean;
  verdict?: RateVerdict;
  known?: boolean;
  lookupFails?: boolean;
}) {
  const finds: string[] = [];
  const checks: [RateScope, string][] = [];
  const events: string[] = [];
  const limiter: RateLimiter = {
    check(scope, id) {
      checks.push([scope, id]);
      return Promise.resolve(opts.verdict ?? { allowed: true });
    },
  };
  const sink: SecurityEventSink = {
    record(_req, event, fields) {
      events.push(`${event}:${fields.reason}`);
    },
  };
  const app = Fastify();
  app.addHook(
    'onRequest',
    sessionCookieRateLimit({
      sessions: {
        find(hash) {
          // The tenant it runs in is the one the session's lifetimes are read in.
          finds.push(currentWorkspaceId());
          if (opts.lookupFails === true) return Promise.reject(new Error('session store down'));
          const known = (opts.known ?? true) && hash.equals(minted.tokenSha256);
          return Promise.resolve(known ? { sessionId: 'ses_1', userId: 'usr_1' } : null);
        },
      },
      limiter: opts.limiter ? limiter : null,
      events: sink,
    }),
  );
  app.get('/me/orgs', () => ({ ok: true }));
  return { app, finds, checks, events };
}

afterEach(() => {
  setTenancyMode('single');
});

describe('sessionCookieRateLimit (REQ-787)', () => {
  it('REQ-787: counts a found session against its user in multi mode, under the default tenant', async () => {
    setTenancyMode('multi');
    const h = harness({ limiter: true });
    const res = await h.app.inject({ url: '/me/orgs', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(h.finds).toEqual([DEFAULT_TENANT.workspaceId]);
    expect(h.checks).toEqual([['session', 'usr_1']]);
  });

  it('REQ-787: over the limit answers 429 with Retry-After and no-store and records the event', async () => {
    setTenancyMode('multi');
    const h = harness({ limiter: true, verdict: { allowed: false, retryAfterSeconds: 17 } });
    const res = await h.app.inject({ url: '/me/orgs', headers: { cookie } });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('17');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(h.events).toEqual(['rate_limited:session']);
  });

  it('REQ-787: a request without a cookie is not looked up or counted', async () => {
    setTenancyMode('multi');
    const h = harness({ limiter: true });
    expect((await h.app.inject({ url: '/me/orgs' })).statusCode).toBe(200);
    expect(h.finds).toEqual([]);
    expect(h.checks).toEqual([]);
  });

  it('REQ-787: a cookie that finds no session is left to the controller and not counted', async () => {
    setTenancyMode('multi');
    const h = harness({ limiter: true, known: false });
    expect((await h.app.inject({ url: '/me/orgs', headers: { cookie } })).statusCode).toBe(200);
    expect(h.checks).toEqual([]);
  });

  it('REQ-787: with rate limits off nothing is looked up', async () => {
    setTenancyMode('multi');
    const h = harness({ limiter: false });
    await h.app.inject({ url: '/me/orgs', headers: { cookie } });
    expect(h.finds).toEqual([]);
  });

  it('REQ-787: single mode is not counted', async () => {
    setTenancyMode('single');
    const h = harness({ limiter: true });
    await h.app.inject({ url: '/me/orgs', headers: { cookie } });
    expect(h.finds).toEqual([]);
    expect(h.checks).toEqual([]);
  });

  it('REQ-787: a failed session lookup fails the request closed, as sessionAuth does', async () => {
    setTenancyMode('multi');
    const h = harness({ limiter: true, lookupFails: true });
    const res = await h.app.inject({ url: '/me/orgs', headers: { cookie } });
    expect(res.statusCode).toBe(500);
    expect(h.checks).toEqual([]);
  });
});
