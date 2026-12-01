import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CancelResponse, ErrorBody, Run, RunEventMessage, TriggerResponse } from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../src/lib/session-token.js';
import { createUserAdminService } from '../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';

// REQ-262 (D-402): two api replicas on one database, as two processes behind a load balancer
// that sends each request wherever it likes. Everything a client relies on between requests
// lives in Postgres, so a request on one replica sees what the other did. Both harnesses share
// this process's module state, so this proves shared database state; a module-level cache would
// still pass here (D-402).

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const EXPENSE_SECRET = 'whsec_expense_774';
const CAP = 3;
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_RATE_WINDOW_SECONDS: '60',
  RELAY_RATE_HOOK_IP: '3',
  RELAY_MAX_READY_JOBS: String(CAP),
};
const STREAM = { pollMs: 25, recheckMs: 200, heartbeatMs: 60_000 };

let a: ApiHarness;
let b: ApiHarness;
let baseA: string;
let baseB: string;

const runIdOf = (body: string): string => TriggerResponse.parse(JSON.parse(body)).run_id;

function trigger(h: ApiHarness, key?: string) {
  return h.app.inject({
    method: 'POST',
    url: '/workflows/wf_slow_fulfillment/trigger',
    headers: key === undefined ? JSON_HEADERS : { ...JSON_HEADERS, 'idempotency-key': key },
    payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
  });
}

function hook(h: ApiHarness, ip: string) {
  return h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    remoteAddress: ip,
    headers: { 'content-type': 'application/json', 'x-relay-secret': EXPENSE_SECRET },
    payload: JSON.stringify({
      employee_email: 'dev1@example.com',
      amount_usd: 25,
      description: 'x',
    }),
  });
}

/** Every job taken, as if workers had drained the queue, so admission never interferes. */
async function drain(): Promise<void> {
  await sql`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`.execute(
    a.db,
  );
}

/** A signed-in viewer's session cookie, with its session row written directly. */
async function viewerCookie(): Promise<string> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(a.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `replica-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'viewer',
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(a.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return `__Host-relay_session=${minted.token}`;
}

interface Frame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

/** `GET /events` on a real socket; frames arrive in `frames` until `close`. */
async function openStream(base: string, headers: Record<string, string>) {
  const ctl = new AbortController();
  const res = await fetch(`${base}/events`, { headers, signal: ctl.signal });
  const frames: Frame[] = [];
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
            const lines = text.slice(0, cut).split('\n');
            text = text.slice(cut + 2);
            const field = (name: string) =>
              lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
            const event = field('event');
            const id = field('id');
            if (event !== undefined) {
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
    })();
  }
  const runs = () =>
    frames.filter((f) => f.event === 'run').map((f) => RunEventMessage.parse(JSON.parse(f.data)));
  return {
    status: res.status,
    frames,
    runs,
    until: async (pred: () => boolean) => {
      const deadline = Date.now() + 30_000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`stream frames: ${JSON.stringify(frames)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    close: () => {
      ctl.abort();
    },
  };
}

beforeAll(async () => {
  a = await startApi({ env: ENV, eventStream: STREAM });
  b = await startApi({ env: ENV, eventStream: STREAM, database: a.tdb });
  await a.seed();
  baseA = await a.app.listen({ host: '127.0.0.1', port: 0 });
  baseB = await b.app.listen({ host: '127.0.0.1', port: 0 });
});
beforeEach(async () => {
  await drain();
});
afterAll(async () => {
  // The borrowed database goes with the harness that made it, so the borrower closes first.
  await b.close();
  await a.close();
});

describe('two api replicas on one database (REQ-262)', () => {
  it('REQ-262: an Idempotency-Key used on one replica replays the same run on the other', async () => {
    const first = await trigger(a, 'replica-key-1');
    expect(first.statusCode).toBe(202);
    const replay = await trigger(b, 'replica-key-1');
    expect(replay.statusCode).toBe(202);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(runIdOf(replay.body)).toBe(runIdOf(first.body));
  });

  it('REQ-262: a rate limit is one budget across replicas, not one per replica', async () => {
    const ip = '192.0.2.62';
    // The limit (3) is checked in onRequest, before queue admission (also 3), so the fourth hook
    // is refused by the limit even though three runs are now waiting.
    expect((await hook(a, ip)).statusCode).toBe(202);
    expect((await hook(b, ip)).statusCode).toBe(202);
    expect((await hook(a, ip)).statusCode).toBe(202);
    const limited = await hook(b, ip);
    expect(limited.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(limited.body)).error.code).toBe('rate_limited');
  });

  it('REQ-262: queue admission counts the backlog both replicas wrote', async () => {
    for (const h of [a, b, a]) expect((await trigger(h)).statusCode).toBe(202);
    const refused = await trigger(b);
    expect(refused.statusCode).toBe(503);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error.code).toBe('queue_full');
  });

  it('REQ-262: a session works on either replica, and signing out on one ends it on both', async () => {
    const cookie = await viewerCookie();
    for (const h of [a, b]) {
      const res = await h.app.inject({ method: 'GET', url: '/auth/session', headers: { cookie } });
      expect(res.statusCode).toBe(200);
    }
    const out = await a.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie, 'x-relay-csrf': '1' },
    });
    expect(out.statusCode).toBe(204);
    const after = await b.app.inject({ method: 'GET', url: '/runs', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('REQ-262: a run started on one replica is cancelled through the other', async () => {
    const started = await trigger(a);
    const runId = runIdOf(started.body);
    const res = await b.app.inject({
      method: 'POST',
      url: `/runs/${runId}/cancel`,
      headers: JSON_HEADERS,
    });
    expect(res.statusCode).toBe(200);
    expect(CancelResponse.parse(JSON.parse(res.body)).status).toBe('cancelled');
    const read = await a.app.inject({ method: 'GET', url: `/runs/${runId}`, headers: AUTH });
    expect(Run.parse(JSON.parse(read.body)).status).toBe('cancelled');
  });

  it('REQ-262: a stream on one replica sees runs started on the other, and resumes on it from Last-Event-ID', async () => {
    const onA = await openStream(baseA, AUTH);
    expect(onA.status).toBe(200);
    const first = runIdOf((await trigger(b)).body);
    await onA.until(() => onA.runs().some((m) => m.run_id === first));
    const lastId = onA.frames.findLast((f) => f.event === 'run')?.id ?? '';
    expect(lastId).toMatch(/^[0-9]+-[0-9]+$/);
    onA.close();
    await drain();
    // Written while no stream is open, on both replicas.
    const missed = [runIdOf((await trigger(a)).body), runIdOf((await trigger(b)).body)];
    // The client reconnects and the balancer sends it to the other replica.
    const onB = await openStream(baseB, { ...AUTH, 'last-event-id': lastId });
    expect(onB.status).toBe(200);
    await onB.until(() => missed.every((r) => onB.runs().some((m) => m.run_id === r)));
    expect(onB.runs().map((m) => m.run_id)).toEqual(missed);
    onB.close();
  });
});
