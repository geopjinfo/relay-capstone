import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditEventList,
  CreatedApiKey,
  ErrorBody,
  OrgAuditEvent,
  OrgAuditEventList,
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
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-767: the org's audit, across its workspaces, for org owners and admins.

let seq = 0;
const SECOND = 'ws_org_audit_second';
const OTHER_ORG = 'org_org_audit_other';
const OTHER = 'ws_org_audit_other';

/** A signed-in person: owner of the default workspace, with `orgRole` in its org. */
async function person(
  h: ApiHarness,
  orgRole: 'owner' | 'admin' | 'member',
): Promise<{ id: string; headers: Record<string, string> }> {
  seq += 1;
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `orgaudit${String(seq)}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole,
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'owner',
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
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

describe('org audit API (production)', () => {
  let h: ApiHarness;
  let owner: Awaited<ReturnType<typeof person>>;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
    await h.seed();
    owner = await person(h, 'owner');
    await h.tdb.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Other')`, [
      OTHER_ORG,
    ]);
    await h.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, 'Second'), ($3, $4, 'Other')`,
      [SECOND, DEFAULT_ORG_ID, OTHER, OTHER_ORG],
    );
    for (const [ws, action] of [
      [DEFAULT_WORKSPACE_ID, 'org_probe_default'],
      [SECOND, 'org_probe_second'],
      [OTHER, 'org_probe_other'],
    ] as const) {
      await h.tdb.pool.query(
        `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
         VALUES ($1, 'system', 'system', 'platform', $2, 'success')`,
        [ws, action],
      );
    }
  });
  afterAll(async () => {
    await h.close();
  });

  const get = (url: string, headers: Record<string, string> = owner.headers) =>
    h.app.inject({ method: 'GET', url, headers });
  const list = async (query: string, headers?: Record<string, string>) => {
    const res = await get(`/org/audit-events${query}`, headers);
    expect(res.statusCode, res.body).toBe(200);
    return OrgAuditEventList.parse(JSON.parse(res.body));
  };

  it("REQ-767: an org owner or admin reads every workspace of the org, and no other org's events", async () => {
    const admin = await person(h, 'admin');
    for (const who of [owner, admin]) {
      const page = await list('?area=platform&limit=200', who.headers);
      const seen = page.events.map((e) => [e.workspace_id, e.action]);
      expect(seen).toContainEqual([DEFAULT_WORKSPACE_ID, 'org_probe_default']);
      expect(seen).toContainEqual([SECOND, 'org_probe_second']);
      expect(seen.some(([ws]) => ws === OTHER)).toBe(false);
    }
    // The workspace filter narrows to one; another org's workspace matches nothing.
    const second = await list(`?workspaceId=${SECOND}`);
    expect(second.events.map((e) => e.workspace_id)).toEqual([SECOND]);
    expect((await list(`?workspaceId=${OTHER}`)).events).toEqual([]);
  });

  it('REQ-767: the org list pages by its own cursor, and refuses a workspace list cursor', async () => {
    const first = await list('?action=org_probe_second&limit=1');
    expect(first.next_cursor).toBeNull();
    const two = await list('?area=platform&limit=1');
    expect(two.next_cursor).not.toBeNull();
    const rest = await list(`?area=platform&limit=1&cursor=${two.next_cursor ?? ''}`);
    expect(rest.events).toHaveLength(1);
    const [a, b] = [two.events[0], rest.events[0]];
    // The second page starts strictly after the first, newest first by (time, id).
    expect(
      a !== undefined &&
        b !== undefined &&
        (b.occurred_at < a.occurred_at ||
          (b.occurred_at === a.occurred_at && BigInt(b.id) < BigInt(a.id))),
    ).toBe(true);
    const ws = await get('/audit-events?limit=1');
    const wsCursor = AuditEventList.parse(JSON.parse(ws.body)).next_cursor;
    expect(wsCursor).not.toBeNull();
    const refused = await get(`/org/audit-events?cursor=${wsCursor ?? ''}`);
    expect(refused.statusCode).toBe(400);
  });

  it('REQ-767: a workspace owner who is only an org member, an owner of another org, an API key and the demo token get 403', async () => {
    const plain = await person(h, 'member');
    // The same person reads their workspace's own trail; only the org's is refused.
    expect((await get('/audit-events', plain.headers)).statusCode).toBe(200);
    // Owning some other org gives nothing in this one: the role is read for this workspace's org.
    const elsewhere = await person(h, 'member');
    await h.tdb.pool.query(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`,
      [elsewhere.id, OTHER_ORG],
    );
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'org-auditor', scopes: ['runs:read'] }),
    });
    const bearer = { authorization: `Bearer ${CreatedApiKey.parse(JSON.parse(made.body)).key}` };
    for (const [who, headers] of [
      ['org member', plain.headers],
      ['other org owner', elsewhere.headers],
      ['api key', bearer],
      ['demo token', AUTH],
    ] as const) {
      for (const url of ['/org/audit-events', '/org/audit-events/export']) {
        const res = await get(url, headers);
        expect(res.statusCode, `${who} ${url}`).toBe(403);
        expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('forbidden');
      }
    }
    // A bad cursor from someone refused is still the refusal, not a cursor error.
    expect((await get('/org/audit-events?cursor=bogus', plain.headers)).statusCode).toBe(403);
  });

  it('REQ-767: an org admin also needs a workspace role that reads the audit, as every audit route does', async () => {
    const viewer = await person(h, 'admin');
    await h.tdb.pool.query(`UPDATE workspace_memberships SET role = 'viewer' WHERE user_id = $1`, [
      viewer.id,
    ]);
    expect((await get('/org/audit-events', viewer.headers)).statusCode).toBe(403);
  });

  it('REQ-767: the org export answers JSON Lines or CSV with the workspace, and records the export in the caller workspace', async () => {
    const jsonl = await get('/org/audit-events/export?area=platform');
    expect(jsonl.statusCode, jsonl.body).toBe(200);
    expect(jsonl.headers['content-disposition']).toBe(
      'attachment; filename="org-audit-events.jsonl"',
    );
    const events = jsonl.body
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => OrgAuditEvent.parse(JSON.parse(l)));
    expect(new Set(events.map((e) => e.workspace_id))).toEqual(
      new Set([DEFAULT_WORKSPACE_ID, SECOND]),
    );
    const csv = await get(`/org/audit-events/export?format=csv&workspaceId=${SECOND}`);
    expect(csv.statusCode).toBe(200);
    const rows = csv.body.split('\r\n');
    expect(rows[0]).toBe(
      'id,occurred_at,actor_type,actor_id,channel,area,action,target_type,target_id,outcome,summary,request_id,trace_id,sealed,workspace_id',
    );
    expect(rows[1]?.endsWith(`,${SECOND}`)).toBe(true);
    // A formula-looking cell is still defused in the org export.
    await h.tdb.pool.query(
      `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, target_type, target_id, outcome)
       VALUES ($1, 'system', 'system', 'platform', 'org_probe_formula', 'run', '=HYPERLINK(1)', 'success')`,
      [SECOND],
    );
    const formula = await get('/org/audit-events/export?format=csv&action=org_probe_formula');
    expect(formula.body.split('\r\n')[1]).toContain(",'=HYPERLINK(1),");
    const recorded = await get('/audit-events?area=data&action=org_audit_exported&limit=3');
    const audit = AuditEventList.parse(JSON.parse(recorded.body)).events;
    expect(audit.map((e) => [e.actor_id, e.target_id])).toEqual([
      [owner.id, DEFAULT_WORKSPACE_ID],
      [owner.id, DEFAULT_WORKSPACE_ID],
      [owner.id, DEFAULT_WORKSPACE_ID],
    ]);
    expect(audit[1]?.summary).toEqual({ format: 'csv', rows: 1, filter: { workspaceId: SECOND } });
  });
});
