import { describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE } from '@relay/contract';
import { UNLIMITED_PLAN } from '@relay/engine';
import { pino } from 'pino';
import { createMembersController } from '../../../src/controllers/members-controller.js';
import { auditSourceOf } from '../../../src/lib/audit-source.js';
import { mintSessionToken } from '../../../src/lib/session-token.js';
import type { Actor } from '../../../src/lib/permissions.js';
import { createMembersService, memberChangeDenied } from '../../../src/services/members-service.js';

it('REQ-435: only owners can assign or change ownership', () => {
  expect(memberChangeDenied('admin', null, 'owner', 2)).toBe('forbidden');
  expect(memberChangeDenied('admin', 'owner', 'editor', 2)).toBe('forbidden');
  expect(memberChangeDenied('admin', 'owner', null, 2)).toBe('forbidden');
  expect(memberChangeDenied('owner', 'editor', 'owner', 1)).toBeNull();
  expect(memberChangeDenied('admin', 'viewer', 'editor', 1)).toBeNull();
});

it('REQ-435: even an owner cannot remove or demote the last owner', () => {
  expect(memberChangeDenied('owner', 'owner', null, 1)).toBe('revision_conflict');
  expect(memberChangeDenied('owner', 'owner', 'admin', 1)).toBe('revision_conflict');
  expect(memberChangeDenied('owner', 'owner', 'owner', 1)).toBeNull();
  expect(memberChangeDenied('owner', 'owner', null, 2)).toBeNull();
});

it.each([
  { actorRole: 'admin', inviteRole: 'editor', active: true, allowed: true },
  { actorRole: 'admin', inviteRole: 'owner', active: true, allowed: false },
  { actorRole: 'admin', inviteRole: 'owner', active: false, allowed: true },
  { actorRole: 'owner', inviteRole: 'owner', active: true, allowed: true },
] as const)(
  'REQ-435: removal by $actorRole with a $inviteRole invitation (active=$active)',
  async ({ actorRole, inviteRole, active, allowed }) => {
    const actor: Actor = {
      kind: 'session',
      sessionId: 'session',
      userId: 'actor',
      workspaceId: 'workspace',
      role: actorRole,
      grants: new Map(),
      caps: new Map(),
    };
    const removeMember = vi.fn().mockResolvedValue(true);
    const inviteForEmail = vi.fn().mockResolvedValue({ role: inviteRole, active });
    const consume = vi.fn();
    const append = vi.fn();
    const member = vi.fn().mockImplementation((id: string) =>
      Promise.resolve({
        user_id: id,
        email: id === actor.userId ? 'actor@example.com' : 'Member@Example.com',
        role: id === actor.userId ? actor.role : 'viewer',
      }),
    );
    const repos = {
      access: { removeMember },
      audit: { append },
      sessions: { findActive: vi.fn() },
      members: {
        lock: vi.fn(),
        list: vi.fn(),
        member,
        memberByEmail: vi.fn(),
        statuses: vi.fn(),
        mightDecide: vi.fn(),
        ownerCount: vi.fn(),
        withoutTotp: vi.fn(),
        changeRole: vi.fn(),
        add: vi.fn(),
        inviteForEmail,
        activeInvite: vi.fn(),
        issue: vi.fn(),
        consume,
      },
    };
    const service = createMembersService({
      workspaceId: 'workspace',
      lifetimesFor: () => Promise.resolve({ idleSeconds: 60, absoluteSeconds: 3_600 }),
      verifiedSignIn: true,
      uow: { transaction: (run) => run(repos) },
    });

    const result = await service.change(actor, auditSourceOf(actor, null, null), 'member', null);
    expect(result.ok).toBe(allowed);
    expect(inviteForEmail).toHaveBeenCalledWith('member@example.com');
    if (allowed) {
      expect(removeMember).toHaveBeenCalledWith('member');
      expect(consume).toHaveBeenCalledWith('member@example.com');
      expect(append).toHaveBeenCalledOnce();
      expect(repos.members.lock).toHaveBeenCalledBefore(member);
    } else {
      expect(result).toMatchObject({ error: { code: 'forbidden' } });
      expect(removeMember).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    }
  },
);

describe('plan member limits (REQ-752)', () => {
  const owner: Actor = {
    kind: 'session',
    sessionId: 'session',
    userId: 'actor',
    workspaceId: 'workspace',
    role: 'owner',
    grants: new Map(),
    caps: new Map(),
  };
  const log = pino({ level: 'silent' });

  function planned(used: number, max: number | null, counted = false, planLimits = true) {
    const reads: string[] = [];
    const repos = {
      access: { removeMember: vi.fn() },
      audit: { append: vi.fn() },
      sessions: {
        findActive: vi.fn().mockResolvedValue({
          user: { id: 'usr_new', email: 'new@example.com' },
          verifiedEmail: 'new@example.com',
        }),
      },
      members: {
        lock: vi.fn(),
        list: vi.fn(),
        member: vi.fn().mockResolvedValue({
          user_id: 'actor',
          email: 'actor@example.com',
          role: 'owner',
        }),
        memberByEmail: vi.fn().mockResolvedValue(false),
        statuses: vi.fn(),
        mightDecide: vi.fn(),
        ownerCount: vi.fn(),
        withoutTotp: vi.fn(),
        changeRole: vi.fn(),
        add: vi.fn().mockResolvedValue(true),
        inviteForEmail: vi.fn().mockResolvedValue(undefined),
        activeInvite: vi
          .fn()
          .mockResolvedValue({ id: 'inv_1', email: 'new@example.com', role: 'viewer' }),
        issue: vi.fn().mockResolvedValue({ id: 'inv_1', expires_at: new Date(0) }),
        consume: vi.fn(),
      },
      plans: {
        current: () => {
          reads.push('plan');
          return Promise.resolve({
            planKey: 'team',
            limits: { ...UNLIMITED_PLAN.limits, members: max },
          });
        },
      },
      planUsage: {
        used: (metric: string) => {
          reads.push(metric);
          return Promise.resolve(used);
        },
        memberCounted: (userId: string) => {
          reads.push(`counted:${userId}`);
          return Promise.resolve(counted);
        },
      },
    };
    const service = createMembersService({
      workspaceId: 'workspace',
      lifetimesFor: () => Promise.resolve({ idleSeconds: 60, absoluteSeconds: 3_600 }),
      verifiedSignIn: true,
      uow: { transaction: (run) => run(repos) },
      ...(planLimits ? { planLimits: { log } } : {}),
    });
    return { repos, service, reads };
  }
  const issue = (p: ReturnType<typeof planned>) =>
    p.service.issue(owner, auditSourceOf(owner, null, null), {
      email: 'new@example.com',
      role: 'viewer',
    });
  const accept = (p: ReturnType<typeof planned>) =>
    p.service.accept('session-token', 'rly_inv_token', { requestId: 'req', traceId: null });

  it('REQ-752: at the members limit an invite is 409 plan_limit_reached and nothing is issued or audited', async () => {
    const p = planned(3, 3);
    const res = await issue(p);
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.members', message: '3 of 3 used' }],
    });
    expect(p.repos.members.issue).not.toHaveBeenCalled();
    expect(p.repos.audit.append).not.toHaveBeenCalled();
    expect((await issue(planned(2, 3))).ok).toBe(true);
  });

  it('REQ-752: accepting at the members limit is 409 plan_limit_reached and adds, consumes and audits nothing', async () => {
    const p = planned(3, 3);
    const res = await accept(p);
    expect(res.ok ? null : res.error.code).toBe('plan_limit_reached');
    expect(p.reads).toEqual(['plan', 'counted:usr_new', 'members']);
    expect(p.repos.members.add).not.toHaveBeenCalled();
    expect(p.repos.members.consume).not.toHaveBeenCalled();
    expect(p.repos.audit.append).not.toHaveBeenCalled();
  });

  it('REQ-752: someone the org already counts accepts at the limit with no warning and no count', async () => {
    const p = planned(3, 3, true);
    const res = await accept(p);
    expect(res).toEqual({
      ok: true,
      value: { user_id: 'usr_new', email: 'new@example.com', role: 'viewer' },
    });
    expect(p.reads).toEqual(['plan', 'counted:usr_new']);
    expect(p.repos.members.add).toHaveBeenCalledWith('usr_new', 'viewer');
  });

  it('REQ-752: a join that leaves the org at 80% carries the warning, one below it does not', async () => {
    expect(await accept(planned(3, 5))).toMatchObject({
      ok: true,
      value: { planWarning: { limit: 'members', used: 4, max: 5 } },
    });
    const quiet = await accept(planned(2, 5));
    expect(quiet.ok && quiet.value.planWarning).toBeUndefined();
  });

  it('REQ-752: with no members limit nothing is counted, and without planLimits no plan is read', async () => {
    const unlimited = planned(1_000, null);
    expect((await accept(unlimited)).ok).toBe(true);
    expect(unlimited.reads).toEqual(['plan']);
    const off = planned(1_000, 0, false, false);
    expect((await accept(off)).ok).toBe(true);
    expect((await issue(off)).ok).toBe(true);
    expect(off.reads).toEqual([]);
  });

  it('REQ-752: the accept answer carries Relay-Plan-Warning from 80% and keeps it out of the body', async () => {
    const controller = createMembersController(planned(8, 10).service, true);
    const res = await controller.accept({
      cookie: `${SESSION_COOKIE}=${mintSessionToken().token}`,
      token: 'rly_inv_token',
      trail: { requestId: 'req', traceId: null },
    });
    expect(res).toEqual({
      status: 201,
      body: { user_id: 'usr_new', email: 'new@example.com', role: 'viewer' },
      headers: { 'relay-plan-warning': 'members; used=9; limit=10' },
    });
  });
});
