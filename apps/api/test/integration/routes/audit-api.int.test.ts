import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditEvent,
  AuditEventList,
  AuditVerifyResult,
  CreatedApiKey,
  ErrorBody,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  sealAuditEvents,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
let seq = 0;

const userUow = (h: ApiHarness) =>
  createUnitOfWork(h.db, (ex) => ({
    users: createUserRepository(ex),
    access: createAccessRepository(ex, DEFAULT_SCOPE),
    audit: createAuditRepository(ex),
  }));

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(
  h: ApiHarness,
  role: WorkspaceRole,
): Promise<{ id: string; email: string; headers: Record<string, string> }> {
  seq += 1;
  const email = `auditapi${String(seq)}@example.com`;
  const made = await createUserAdminService({
    uow: userUow(h),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return {
    id: made.value.userId,
    email,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

/** Seals until none of this workspace's rows is left; another file's transaction can delay it. */
async function sealAll(h: ApiHarness): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    await sealAuditEvents(h.db);
    const left = await h.tdb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE workspace_id = $1
          AND tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals
                         WHERE workspace_id = $1)`,
      [DEFAULT_WORKSPACE_ID],
    );
    if (left.rows[0]?.n === 0) return;
    await sleep(25);
  }
  throw new Error('audit rows stayed unsealed');
}

describe('audit API (production)', () => {
  let h: ApiHarness;
  let owner: Awaited<ReturnType<typeof member>>;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
    await h.seed();
    owner = await member(h, 'owner');
  });
  afterAll(async () => {
    await h.close();
  });

  const get = (url: string, headers: Record<string, string> = owner.headers) =>
    h.app.inject({ method: 'GET', url, headers });
  const list = async (query: string) => {
    const res = await get(`/audit-events${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return AuditEventList.parse(JSON.parse(res.body));
  };

  it('REQ-215b: owners and admins read the trail; editors, viewers and every API key get 403', async () => {
    const admin = await member(h, 'admin');
    expect((await get('/audit-events', admin.headers)).statusCode).toBe(200);
    // The demo token keeps its v1 reach (D-291).
    expect((await get('/audit-events', AUTH)).statusCode).toBe(200);
    for (const role of ['editor', 'approver', 'viewer'] as const) {
      const m = await member(h, role);
      for (const url of ['/audit-events', '/audit-events/verify', '/audit-events/export'])
        expect((await get(url, m.headers)).statusCode, `${role} ${url}`).toBe(403);
    }
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'auditor', scopes: ['runs:read', 'workflows:read'] }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const bearer = { authorization: `Bearer ${key.key}` };
    for (const url of ['/audit-events', '/audit-events/verify', '/audit-events/export'])
      expect((await get(url, bearer)).statusCode, url).toBe(403);
    expect((await h.app.inject({ method: 'GET', url: '/audit-events' })).statusCode).toBe(401);
  });

  it('REQ-215b: the list is newest first, pages by cursor, and filters combine', async () => {
    // Three user creations through the operator tool: system, cli, members.
    const made = [await member(h, 'viewer'), await member(h, 'viewer'), await member(h, 'viewer')];
    const all = await list('?area=members&action=user_created&limit=200');
    const ids = made.map((m) => m.id);
    expect(
      all.events.filter((e) => ids.includes(e.target_id ?? '')).map((e) => e.target_id),
    ).toEqual([...ids].reverse());
    expect(all.events.every((e) => e.actor_type === 'system' && e.channel === 'cli')).toBe(true);

    const first = await list('?area=members&action=user_created&limit=2');
    expect(first.events).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();
    const second = await list(
      `?area=members&action=user_created&limit=2&cursor=${first.next_cursor ?? ''}`,
    );
    expect(second.events[0]?.id).not.toBe(first.events[1]?.id);
    expect(BigInt(second.events[0]?.id ?? '0')).toBeLessThan(BigInt(first.events[1]?.id ?? '0'));

    const one = await list(`?targetType=user&targetId=${ids[0] ?? ''}&action=user_created`);
    expect(one.events.map((e) => e.target_id)).toEqual([ids[0]]);
    expect((await list('?outcome=denied')).events).toEqual([]);
    const future = await list('?from=2999-01-01T00:00:00Z');
    expect(future).toEqual({ events: [], next_cursor: null });
  });

  it.each([
    ['a cursor the api never issued', '?cursor=bm90LW91cnM'],
    [
      'another list’s cursor',
      `?cursor=${Buffer.from(JSON.stringify(['approvals', 'x', 'y', 'z'])).toString('base64url')}`,
    ],
    ['an unknown filter', '?who=me'],
    ['a local time', '?from=2026-01-01T00:00:00'],
    ['a limit over 200', '?limit=201'],
    ['an unknown area', '?area=everything'],
  ])('REQ-215b: %s is a 400', async (_label, query) => {
    const res = await get(`/audit-events${query}`);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-215b: verify is pending until the sealer runs, then verified, and every listed event is sealed', async () => {
    await member(h, 'viewer');
    const before = AuditVerifyResult.parse(JSON.parse((await get('/audit-events/verify')).body));
    expect(before.events_unsealed).toBeGreaterThan(0);
    await sealAll(h);
    const res = await get('/audit-events/verify?from=2000-01-01T00:00:00Z');
    expect(res.statusCode, res.body).toBe(200);
    const after = AuditVerifyResult.parse(JSON.parse(res.body));
    expect(after).toMatchObject({
      status: 'verified',
      from: '2000-01-01T00:00:00Z',
      to: null,
      events_unsealed: 0,
      seals_retired: 0,
      first_seq: 1,
      broken: null,
    });
    expect(after.events_checked).toBeGreaterThan(0);
    expect((await list('?limit=200')).events.every((e) => e.sealed)).toBe(true);
    expect(
      AuditVerifyResult.parse(
        JSON.parse((await get('/audit-events/verify?to=2000-01-01T00:00:00Z')).body),
      ).status,
    ).toBe('empty');
  });

  it('REQ-215b REQ-276: export answers JSON Lines (with a charset) or CSV as a file, and records who exported what', async () => {
    const jsonl = await get('/audit-events/export?area=members');
    expect(jsonl.statusCode, jsonl.body).toBe(200);
    expect(jsonl.headers['content-type']).toBe('application/x-ndjson; charset=utf-8');
    expect(jsonl.headers['content-disposition']).toBe('attachment; filename="audit-events.jsonl"');
    expect(jsonl.headers['cache-control']).toBe('no-store');
    const lines = jsonl.body.split('\n').filter((l) => l !== '');
    const events = lines.map((l) => AuditEvent.parse(JSON.parse(l)));
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.area === 'members')).toBe(true);

    const csv = await get('/audit-events/export?format=csv&area=members&action=user_created');
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    const rows = csv.body.split('\r\n');
    expect(rows[0]).toBe(
      'id,occurred_at,actor_type,actor_id,channel,area,action,target_type,target_id,outcome,summary,request_id,trace_id,sealed',
    );

    const exported = await list('?area=data&action=audit_exported&limit=2');
    expect(exported.events.map((e) => [e.actor_type, e.actor_id, e.channel, e.target_id])).toEqual([
      ['user', owner.id, 'console', DEFAULT_WORKSPACE_ID],
      ['user', owner.id, 'console', DEFAULT_WORKSPACE_ID],
    ]);
    expect(exported.events[0]?.summary).toEqual({
      format: 'csv',
      rows: rows.length - 2,
      filter: { area: 'members', action: 'user_created' },
    });
    expect(exported.events[1]?.summary).toMatchObject({ format: 'jsonl', rows: events.length });
    // A refused export leaves no record.
    const viewer = await member(h, 'viewer');
    const start = (await list('?area=data&limit=1')).events[0]?.id;
    expect((await get('/audit-events/export', viewer.headers)).statusCode).toBe(403);
    expect((await list('?area=data&limit=1')).events[0]?.id).toBe(start);
  });
});

describe('audit API under graded', () => {
  it('REQ-215b: the routes do not exist, so the v1 route set is unchanged', async () => {
    const h = await startApi();
    try {
      for (const url of ['/audit-events', '/audit-events/verify', '/audit-events/export'])
        expect((await h.app.inject({ method: 'GET', url, headers: AUTH })).statusCode, url).toBe(
          404,
        );
    } finally {
      await h.close();
    }
  });
});
