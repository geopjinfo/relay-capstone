import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunEventMessage, TriggerResponse } from '@relay/contract';
import { randomUUID } from 'node:crypto';
import {
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  type ApiKeyRepository,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-235 part two: GET /events over a real socket, since inject can't hold a stream open.

const JSON_TYPE = { 'content-type': 'application/json' };

interface Frame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

/** An open stream: its frames so far, and a way to wait for more. */
async function openStream(
  base: string,
  headers: Record<string, string>,
  query = '',
): Promise<{
  status: number;
  headers: Headers;
  frames: Frame[];
  done: () => boolean;
  until: (pred: (f: Frame[]) => boolean) => Promise<void>;
  close: () => void;
}> {
  const ctl = new AbortController();
  const res = await fetch(`${base}/events${query}`, { headers, signal: ctl.signal });
  const frames: Frame[] = [];
  let ended = false;
  if (res.status === 200 && res.body !== null) {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
          let cut = text.indexOf('\n\n');
          while (cut >= 0) {
            const block = text.slice(0, cut);
            text = text.slice(cut + 2);
            const field = (name: string) =>
              block
                .split('\n')
                .find((l) => l.startsWith(`${name}: `))
                ?.slice(name.length + 2);
            const event = field('event');
            if (event !== undefined) {
              const id = field('id');
              frames.push({
                event,
                data: field('data') ?? '',
                ...(id === undefined ? {} : { id }),
              });
            }
            cut = text.indexOf('\n\n');
          }
        }
      } catch {
        // aborted
      }
      ended = true;
    })();
  } else {
    ended = true;
  }
  return {
    status: res.status,
    headers: res.headers,
    frames,
    done: () => ended,
    until: async (pred) => {
      const deadline = Date.now() + 30_000;
      while (!pred(frames)) {
        if (Date.now() > deadline) throw new Error(`stream frames: ${JSON.stringify(frames)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    close: () => {
      ctl.abort();
    },
  };
}

const runsOf = (frames: Frame[]) =>
  frames.filter((f) => f.event === 'run').map((f) => RunEventMessage.parse(JSON.parse(f.data)));

describe('GET /events (production)', () => {
  let h: ApiHarness;
  let base: string;
  let keys: ApiKeyRepository;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
      eventStream: { pollMs: 25, recheckMs: 200, heartbeatMs: 60_000, maxStreams: 4 },
    });
    await h.seed();
    keys = createApiKeyRepository(h.db, DEFAULT_SCOPE);
    base = await h.app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterAll(async () => {
    await h.close();
  });

  async function trigger(): Promise<string> {
    const res = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_slow_fulfillment/trigger',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
    });
    return TriggerResponse.parse(JSON.parse(res.body)).run_id;
  }

  let n = 0;
  async function key(scopes: string[]): Promise<{ id: string; key: string }> {
    const minted = mintApiKey('test');
    const id = `key_sse${String(++n).padStart(5, '0')}`;
    await keys.create({
      id,
      name: 'sse',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes,
      createdByUserId: null,
      expiresAt: null,
    });
    return { id, key: minted.key };
  }

  it('REQ-235: a stream delivers a new run as it happens, with an id to resume from', async () => {
    const s = await openStream(base, AUTH);
    expect(s.status).toBe(200);
    expect(s.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    // The security headers the request hooks set survive the hand-over to the raw socket.
    expect(s.headers.get('x-frame-options')).toBe('DENY');
    const runId = await trigger();
    await s.until((f) => runsOf(f).some((m) => m.run_id === runId));
    const got = runsOf(s.frames).find((m) => m.run_id === runId);
    expect(got).toMatchObject({ seq: 1, from_status: null, to_status: 'queued' });
    expect(s.frames.at(-1)?.id).toMatch(/^[0-9]+-[0-9]+$/);
    s.close();
  });

  it('REQ-235: Last-Event-ID resumes after that event with nothing missed or repeated', async () => {
    const s = await openStream(base, AUTH);
    const first = await trigger();
    await s.until((f) => runsOf(f).some((m) => m.run_id === first));
    const lastId = s.frames.at(-1)?.id ?? '';
    s.close();
    // Written while no stream is open.
    const missed = [await trigger(), await trigger()];
    const resumed = await openStream(base, { ...AUTH, 'last-event-id': lastId });
    await resumed.until((f) => missed.every((r) => runsOf(f).some((m) => m.run_id === r)));
    const later = await trigger();
    await resumed.until((f) => runsOf(f).some((m) => m.run_id === later));
    expect(runsOf(resumed.frames).map((m) => m.run_id)).toEqual([...missed, later]);
    // The query parameter works the same for clients that can't set the header.
    const viaQuery = await openStream(
      base,
      AUTH,
      `?last_event_id=${lastId}&run_id=${missed[1] ?? ''}`,
    );
    await viaQuery.until((f) => runsOf(f).length >= 1);
    expect(runsOf(viaQuery.frames).map((m) => m.run_id)).toEqual([missed[1]]);
    resumed.close();
    viaQuery.close();
  });

  /** A signed-in viewer's cookie, with its session row given directly. */
  async function viewer(): Promise<{ cookie: string; sessionId: string }> {
    const made = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: {
        hash: () => Promise.reject(new Error('unused')),
        verify: () => Promise.resolve(false),
      },
    }).createSsoOnly({
      email: `sse${String(++n)}@example.com`,
      displayName: null,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'viewer',
    });
    if (!made.ok) throw new Error(made.error.message);
    const minted = mintSessionToken();
    const sessionId = `ses_${randomUUID()}`;
    await createSessionRepository(h.db).create({
      id: sessionId,
      tokenSha256: hashSessionToken(minted.token),
      userId: made.value.userId,
      method: 'oidc',
      expiresAt: new Date(Date.now() + 3_600_000),
      userAgent: null,
    });
    return { cookie: `__Host-relay_session=${minted.token}`, sessionId };
  }

  it('REQ-235: the console session cookie opens a stream, which ends when the session does', async () => {
    const { cookie, sessionId } = await viewer();
    const s = await openStream(base, { cookie });
    expect(s.status).toBe(200);
    const runId = await trigger();
    await s.until((f) => runsOf(f).some((m) => m.run_id === runId));
    await h.tdb.pool.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
    await s.until((f) => f.some((x) => x.event === 'revoked'));
    await expect.poll(() => s.done(), { timeout: 5_000 }).toBe(true);
  });

  it('REQ-235: a revoked key loses its stream within the re-check interval', async () => {
    const { id, key: secret } = await key(['runs:read']);
    const s = await openStream(base, { authorization: `Bearer ${secret}` });
    expect(s.status).toBe(200);
    expect(await keys.revoke(id)).toBe('revoked');
    await s.until((f) => f.some((x) => x.event === 'revoked'));
    await expect.poll(() => s.done(), { timeout: 5_000 }).toBe(true);
  });

  it('REQ-235: a key without runs:read, a bad Last-Event-ID and one stream too many are refused', async () => {
    const { key: secret } = await key(['workflows:read']);
    expect((await openStream(base, { authorization: `Bearer ${secret}` })).status).toBe(403);
    expect((await openStream(base, { ...AUTH, 'last-event-id': 'nope' })).status).toBe(400);
    // Twenty digits, but past xid8's range: refused up front, not a 200 that ends at once.
    expect(
      (await openStream(base, { ...AUTH, 'last-event-id': '99999999999999999999-1' })).status,
    ).toBe(400);
    const unknown = await openStream(base, { ...AUTH, 'last-event-id': '1-1' });
    await unknown.until((f) => f.some((x) => x.event === 'reset'));
    unknown.close();
    expect((await openStream(base, {})).status).toBe(401);
    const open = await Promise.all([1, 2, 3, 4].map(() => openStream(base, AUTH)));
    expect(open.map((s) => s.status)).toEqual([200, 200, 200, 200]);
    const extra = await openStream(base, AUTH);
    expect(extra.status).toBe(429);
    for (const s of open) s.close();
  });
});

describe('GET /events (graded)', () => {
  it('REQ-235: the graded profile has no event stream', async () => {
    const h = await startApi();
    try {
      const res = await h.app.inject({ method: 'GET', url: '/events', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
