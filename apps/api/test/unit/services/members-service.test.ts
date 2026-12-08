import { expect, it, vi } from 'vitest';
import { auditSourceOf } from '../../../src/lib/audit-source.js';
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
