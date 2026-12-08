import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalPolicyList, ApprovalPreview, type WorkspaceRole } from '@relay/contract';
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

// REQ-439, D-1578: who a gate's policy would ask, before any run reaches it.

const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const GATE = 'finance_gate';
const url = `/workflows/${EXPENSE}/approval-policies/${GATE}/preview`;

interface Member {
  readonly id: string;
  readonly email: string;
  readonly headers: Record<string, string>;
}

/** A signed-in member with `role`, given a session row directly. */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Member> {
  const email = `preview-${randomUUID()}@example.com`;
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

describe('approval policy preview (production, RELAY_APPROVAL_POLICIES)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_APPROVAL_POLICIES: 'true',
        RELAY_NO_SELF_APPROVAL: 'true',
      },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const preview = async (
    body: Record<string, unknown> = {},
    headers: Record<string, string> = AUTH,
  ) => {
    const res = await h.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...JSON_TYPE },
      payload: JSON.stringify(body),
    });
    expect(res.statusCode, res.body).toBe(200);
    return ApprovalPreview.parse(JSON.parse(res.body));
  };
  const putPolicy = async (body: Record<string, unknown>) => {
    const list = await h.app.inject({
      method: 'GET',
      url: `/workflows/${EXPENSE}/approval-policies`,
      headers: AUTH,
    });
    const version =
      ApprovalPolicyList.parse(JSON.parse(list.body)).policies.find((p) => p.node_id === GATE)
        ?.version ?? 0;
    const res = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ version, ...body }),
    });
    expect(res.statusCode, res.body).toBe(200);
    return version + 1;
  };
  const disable = (id: string) =>
    h.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', id).execute();

  it('REQ-439: with no policy, everyone who may decide is listed, a workflow grant counts, and the starter is flagged', async () => {
    const approver = await member(h, 'approver');
    const viewer = await member(h, 'viewer');
    const granted = await member(h, 'viewer');
    const gone = await member(h, 'approver');
    await disable(gone.id);
    expect(
      await createAccessRepository(h.db, DEFAULT_SCOPE).grant(granted.id, EXPENSE, 'approver'),
    ).toBe('granted');
    // An editor capped to viewer in the workflow's project can't decide there.
    const capped = await member(h, 'editor');
    const { project_id } = await h.db
      .selectFrom('workflows')
      .select('project_id')
      .where('id', '=', EXPENSE)
      .executeTakeFirstOrThrow();
    await h.db
      .insertInto('project_grants')
      .values({
        workspace_id: DEFAULT_WORKSPACE_ID,
        project_id,
        user_id: capped.id,
        role: 'viewer',
        created_by: 'usr_test',
      })
      .execute();
    const auditsBefore = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM audit_events`.execute(h.db);

    const p = await preview({ started_by_user_id: approver.id });
    expect(p).toMatchObject({ policy_version: null, required_approvals: 1, assignee: null });
    expect(p.people.every((x) => x.source === 'member')).toBe(true);
    const byId = new Map(p.people.map((x) => [x.user_id, x]));
    expect(byId.get(approver.id)).toMatchObject({ role: 'approver', excluded: 'self_approval' });
    expect(byId.get(granted.id)).toMatchObject({ role: 'approver', excluded: null });
    // Not asked at all: a viewer can't decide and a disabled account can't sign in.
    expect(byId.has(viewer.id)).toBe(false);
    expect(byId.has(gone.id)).toBe(false);
    expect(byId.has(capped.id)).toBe(false);
    // A preview writes nothing, not even an audit row.
    const auditsAfter = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM audit_events`.execute(h.db);
    expect(auditsAfter.rows).toEqual(auditsBefore.rows);
    expect(p.can_decide).toBe(p.people.filter((x) => x.excluded === null).length);
    expect(p.enough).toBe(true);
    expect(p.truncated).toBe(false);
  });

  it('REQ-439: named approvers show who could not decide and why; escalation is listed apart and not counted', async () => {
    const ok = await member(h, 'approver');
    const viewer = await member(h, 'viewer');
    const gone = await member(h, 'editor');
    const backup = await member(h, 'admin');
    await disable(gone.id);
    const version = await putPolicy({
      required_approvals: 2,
      approver_user_ids: [ok.id, viewer.id, gone.id, 'usr_left_long_ago'],
      expires_after_seconds: 7_200,
      escalate_after_seconds: 3_600,
      escalation_user_ids: [backup.id],
    });
    const p = await preview();
    expect(p.policy_version).toBe(version);
    expect(p.required_approvals).toBe(2);
    expect(p.people.map((x) => [x.user_id, x.source, x.excluded])).toEqual(
      expect.arrayContaining([
        [ok.id, 'named', null],
        [viewer.id, 'named', 'role'],
        [gone.id, 'named', 'disabled'],
        ['usr_left_long_ago', 'named', 'not_member'],
        [backup.id, 'escalation', null],
      ]),
    );
    expect(p.people.at(-1)?.source).toBe('escalation');
    expect(p.can_decide).toBe(1);
    expect(p.enough).toBe(false);
  });

  it('REQ-439: a sample input resolves the assignee path the way the decision reads the run input', async () => {
    const fallback = await member(h, 'approver');
    const manager = await member(h, 'approver');
    await putPolicy({
      required_approvals: 1,
      approver_user_ids: [fallback.id],
      assignee_input_path: 'employee.managers.0',
    });
    const none = await preview();
    expect(none.assignee).toBeNull();
    expect(none.people.map((x) => x.user_id)).toEqual([fallback.id]);

    const found = await preview({
      input: { employee: { managers: [manager.email.toUpperCase()] } },
    });
    expect(found.assignee).toEqual({
      path: 'employee.managers.0',
      value: manager.email.toUpperCase(),
      user_id: manager.id,
    });
    expect(found.people.map((x) => [x.user_id, x.source])).toEqual([
      [fallback.id, 'named'],
      [manager.id, 'assignee'],
    ]);

    // Only a string names someone, and an email with no member names nobody.
    for (const managers of [[42], ['nobody@example.com'], []]) {
      const p = await preview({ input: { employee: { managers } } });
      expect(p.assignee?.user_id, JSON.stringify(managers)).toBeNull();
      expect(p.people.map((x) => x.user_id)).toEqual([fallback.id]);
    }
  });

  it('REQ-439: an unknown workflow or a step that is not a gate is 404; editors may preview, approvers may not', async () => {
    const missing = await h.app.inject({
      method: 'POST',
      url: `/workflows/wf_nope/approval-policies/${GATE}/preview`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: '{}',
    });
    expect(missing.statusCode).toBe(404);
    const notGate = await h.app.inject({
      method: 'POST',
      url: `/workflows/${EXPENSE}/approval-policies/no_such_step/preview`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: '{}',
    });
    expect(notGate.statusCode).toBe(404);
    const editor = await member(h, 'editor');
    await preview({}, editor.headers);
    const approver = await member(h, 'approver');
    const refused = await h.app.inject({
      method: 'POST',
      url,
      headers: { ...approver.headers, ...JSON_TYPE },
      payload: '{}',
    });
    expect(refused.statusCode).toBe(403);
  });

  it('REQ-439: past 200 people who might decide the list is cut, and enough stays true', async () => {
    await putPolicy({ required_approvals: 1, approver_user_ids: [] });
    await sql`INSERT INTO users (id, email)
              SELECT 'usr_bulk_' || n, 'bulk-' || n || '@example.com' FROM generate_series(1, 210) n`.execute(
      h.db,
    );
    await sql`INSERT INTO workspace_memberships (workspace_id, user_id, role)
              SELECT ${DEFAULT_WORKSPACE_ID}, 'usr_bulk_' || n, 'approver'
              FROM generate_series(1, 210) n`.execute(h.db);
    const p = await preview();
    expect(p.truncated).toBe(true);
    expect(p.people.length).toBeLessThanOrEqual(200);
    expect(p.enough).toBe(true);
  });
});

describe('approval policy preview (graded)', () => {
  it('REQ-439: the graded profile has no such route', async () => {
    const h = await startApi();
    try {
      const res = await h.app.inject({
        method: 'POST',
        url,
        headers: { ...AUTH, ...JSON_TYPE },
        payload: '{}',
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
