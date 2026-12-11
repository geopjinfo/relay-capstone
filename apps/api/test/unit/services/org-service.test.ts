import { describe, expect, it } from 'vitest';
import { OrgUsage, usageLevel } from '@relay/contract';
import type {
  MemberWrite,
  MyOrg,
  OrgAccess,
  OrgMemberRow,
  OrgRepository,
  OrgUsageCount,
  SpaceWrite,
} from '@relay/db';
import { OrgUsageTimeoutError } from '@relay/db';
import { DatabaseFailureError, UNLIMITED_PLAN, type OrgPlan } from '@relay/engine';
import { toErrorResult } from '../../../src/controllers/http-result.js';
import { pino } from 'pino';
import {
  createOrgService,
  type OrgUsageRepos,
  type PlannedOrgRepos,
} from '../../../src/services/org-service.js';

const ANA = { id: 'usr_ana' };
const newId = (prefix: 'org' | 'ws') => `${prefix}_TEST`;

function repo(
  over: {
    orgs?: MyOrg[];
    access?: OrgAccess | null;
    taken?: boolean;
    write?: SpaceWrite;
    member?: MemberWrite;
    members?: OrgMemberRow[];
  } = {},
) {
  const calls: unknown[][] = [];
  const orgs: OrgRepository = {
    myOrgs: () => Promise.resolve(over.orgs ?? []),
    orgBySlug: (...args) => {
      calls.push(['orgBySlug', ...args]);
      return Promise.resolve(over.access ?? null);
    },
    slugTaken: (...args: unknown[]) => {
      calls.push(['slugTaken', ...args]);
      return Promise.resolve(over.taken ?? false);
    },
    touchWorkspace: () => Promise.resolve(),
    workspaces: () => Promise.resolve([]),
    anchorWorkspace: () => Promise.resolve(null),
    createOrg: (...args: unknown[]) => {
      calls.push(['createOrg', ...args]);
      return Promise.resolve(over.write ?? 'done');
    },
    createWorkspace: () => Promise.resolve(over.write ?? 'done'),
    updateOrg: () => Promise.resolve(over.write ?? 'done'),
    updateWorkspace: (...args: unknown[]) => {
      calls.push(['updateWorkspace', ...args]);
      return Promise.resolve(over.write ?? 'done');
    },
    members: () => Promise.resolve(over.members ?? []),
    removalImpact: () => Promise.resolve('denied'),
    undoRemoval: () => Promise.resolve('not_found'),
    updateMember: (...args: unknown[]) => {
      calls.push(['updateMember', ...args]);
      return Promise.resolve(over.member ?? 'done');
    },
    removeMember: (...args: unknown[]) => {
      calls.push(['removeMember', ...args]);
      return Promise.resolve(over.member ?? 'done');
    },
    transferOrg: (...args: unknown[]) => {
      calls.push(['transferOrg', ...args]);
      return Promise.resolve(over.member ?? 'done');
    },
  };
  return { orgs, calls };
}

const org = (slug: string, lastUsed: boolean): MyOrg => ({
  orgId: `org_${slug}`,
  slug,
  name: slug,
  role: 'owner',
  personal: false,
  workspaces: [
    {
      workspaceId: `ws_${slug}`,
      slug: 'main',
      name: 'Main',
      role: 'owner',
      archived: false,
      lastUsed,
    },
  ],
});

describe('org service (REQ-730, REQ-731)', () => {
  it('REQ-731: the last used org leads, last_used names it and only multi mode may create orgs', async () => {
    const { orgs } = repo({ orgs: [org('acme', false), org('zeta', true)] });
    const single = await createOrgService({ orgs, multi: () => false, newId }).myOrgs(ANA);
    expect(single.ok && single.value.orgs.map((o) => o.slug)).toEqual(['zeta', 'acme']);
    expect(single.ok && single.value.last_used).toEqual({
      org_id: 'org_zeta',
      workspace_id: 'ws_zeta',
    });
    expect(single.ok && single.value.can_create_org).toBe(false);
    const multi = await createOrgService({ orgs, multi: () => true, newId }).myOrgs(ANA);
    expect(multi.ok && multi.value.can_create_org).toBe(true);
  });

  it('REQ-731: with nothing remembered the orgs stay by name and last_used is null', async () => {
    const { orgs } = repo({ orgs: [org('acme', false), org('zeta', false)] });
    const res = await createOrgService({ orgs, multi: () => true, newId }).myOrgs(ANA);
    expect(res.ok && res.value.orgs.map((o) => o.slug)).toEqual(['acme', 'zeta']);
    expect(res.ok && res.value.last_used).toBeNull();
  });

  it('REQ-730: a reserved or malformed slug is answered without asking the database', async () => {
    const { orgs, calls } = repo();
    const svc = createOrgService({ orgs, multi: () => true, newId });
    expect(await svc.checkSlug(ANA, { kind: 'org', slug: 'settings' })).toEqual({
      ok: true,
      value: { slug: 'settings', available: false, reason: 'reserved' },
    });
    expect(await svc.checkSlug(ANA, { kind: 'org', slug: 'Bad Slug' })).toEqual({
      ok: true,
      value: { slug: 'Bad Slug', available: false, reason: 'invalid' },
    });
    expect(calls).toEqual([]);
  });

  it('REQ-730: an org slug is checked install-wide and a taken one says so', async () => {
    const { orgs, calls } = repo({ taken: true });
    const res = await createOrgService({ orgs, multi: () => true, newId }).checkSlug(ANA, {
      kind: 'org',
      slug: 'acme',
    });
    expect(res).toEqual({ ok: true, value: { slug: 'acme', available: false, reason: 'taken' } });
    expect(calls).toEqual([['slugTaken', 'usr_ana', 'org', 'acme']]);
  });

  it("REQ-730: a workspace slug needs an org the caller administers; a stranger's org is missing", async () => {
    const admin: OrgAccess = {
      orgId: 'org_acme',
      slug: 'acme',
      name: 'Acme',
      role: 'admin',
      personal: false,
    };
    const ok = repo({ access: admin });
    const free = await createOrgService({ orgs: ok.orgs, multi: () => true, newId }).checkSlug(
      ANA,
      {
        kind: 'workspace',
        slug: 'ops',
        org: 'acme',
      },
    );
    expect(free).toEqual({ ok: true, value: { slug: 'ops', available: true, reason: null } });
    expect(ok.calls.at(-1)).toEqual(['slugTaken', 'usr_ana', 'workspace', 'ops', 'org_acme']);

    const member = repo({ access: { ...admin, role: 'member' } });
    const refused = await createOrgService({
      orgs: member.orgs,
      multi: () => true,
      newId,
    }).checkSlug(ANA, { kind: 'workspace', slug: 'ops', org: 'acme' });
    expect(refused.ok ? null : refused.error.code).toBe('forbidden');

    const stranger = repo({ access: null });
    const missing = await createOrgService({
      orgs: stranger.orgs,
      multi: () => true,
      newId,
    }).checkSlug(ANA, { kind: 'workspace', slug: 'ops', org: 'other' });
    expect(missing.ok ? null : missing.error.code).toBe('not_found');
  });

  it('REQ-730: a new org is refused in single mode, and its slug is checked before any write', async () => {
    const single = repo();
    const refused = await createOrgService({
      orgs: single.orgs,
      multi: () => false,
      newId,
    }).createOrg(ANA, { name: 'Two', slug: 'two-co' });
    expect(refused.ok ? null : refused.error.code).toBe('forbidden');
    const multi = repo({ write: 'slug_taken' });
    const svc = createOrgService({ orgs: multi.orgs, multi: () => true, newId });
    const reserved = await svc.createOrg(ANA, { name: 'X', slug: 'settings' });
    expect(reserved.ok ? null : reserved.error.code).toBe('invalid_request');
    const taken = await svc.createOrg(ANA, { name: 'X', slug: 'acme' });
    expect(taken.ok ? null : taken.error.code).toBe('slug_taken');
    expect(multi.calls.filter(([name]) => name === 'createOrg')).toHaveLength(1);
  });

  it('REQ-734: only an owner can clear the personal flag, and an already-team no-op is refused', async () => {
    const owner: OrgAccess = {
      orgId: 'org_a',
      slug: 'acme',
      name: 'A',
      role: 'owner',
      personal: true,
    };
    const owned = repo({ access: owner });
    const madeTeam = await createOrgService({
      orgs: owned.orgs,
      multi: () => true,
      newId,
    }).updateOrg(ANA, 'acme', { personal: false });
    expect(madeTeam.ok).toBe(true);

    const admin = repo({ access: { ...owner, role: 'admin' } });
    const refused = await createOrgService({
      orgs: admin.orgs,
      multi: () => true,
      newId,
    }).updateOrg(ANA, 'acme', { personal: false });
    expect(refused.ok ? null : refused.error.code).toBe('forbidden');

    const team = repo({ access: { ...owner, personal: false } });
    const noOp = await createOrgService({
      orgs: team.orgs,
      multi: () => true,
      newId,
    }).updateOrg(ANA, 'acme', { personal: false });
    expect(noOp.ok ? null : noOp.error).toMatchObject({
      code: 'invalid_request',
      message: 'change at least one field',
    });
  });

  it("REQ-730: a workspace change needs an org admin; a missing workspace and a stranger's org read as missing", async () => {
    const admin: OrgAccess = {
      orgId: 'org_a',
      slug: 'acme',
      name: 'A',
      role: 'owner',
      personal: false,
    };
    const gone = repo({ access: admin, write: 'denied' });
    const missing = await createOrgService({
      orgs: gone.orgs,
      multi: () => true,
      newId,
    }).updateWorkspace(ANA, 'acme', 'nope', { archived: true });
    expect(missing.ok ? null : missing.error.code).toBe('not_found');
    expect(gone.calls.at(-1)).toEqual([
      'updateWorkspace',
      'usr_ana',
      'org_a',
      'nope',
      { archived: true },
    ]);
    const member = repo({ access: { ...admin, role: 'member' } });
    const refused = await createOrgService({
      orgs: member.orgs,
      multi: () => true,
      newId,
    }).updateWorkspace(ANA, 'acme', 'ops', { name: 'X' });
    expect(refused.ok ? null : refused.error.code).toBe('forbidden');
    const stranger = repo({ access: null });
    const hidden = await createOrgService({
      orgs: stranger.orgs,
      multi: () => true,
      newId,
    }).listWorkspaces(ANA, 'other');
    expect(hidden.ok ? null : hidden.error.code).toBe('not_found');
  });

  it('REQ-730: a made workspace is answered from what was written; refusals keep their reason', async () => {
    const admin: OrgAccess = {
      orgId: 'org_a',
      slug: 'acme',
      name: 'A',
      role: 'admin',
      personal: false,
    };
    const made = await createOrgService({
      orgs: repo({ access: admin }).orgs,
      multi: () => true,
      newId,
    }).createWorkspace(ANA, 'acme', { name: 'Ops', slug: 'ops' });
    expect(made.ok ? made.value : null).toMatchObject({
      slug: 'ops',
      name: 'Ops',
      members: 1,
      runs_this_period: 0,
      archived: false,
    });
    const last = await createOrgService({
      orgs: repo({ access: admin, write: 'last_active' }).orgs,
      multi: () => true,
      newId,
    }).updateWorkspace(ANA, 'acme', 'default', { archived: true });
    expect(last.ok ? null : last.error).toMatchObject({ code: 'forbidden' });
    const kept = await createOrgService({
      orgs: repo({ access: admin, write: 'default_workspace' }).orgs,
      multi: () => true,
      newId,
    }).updateWorkspace(ANA, 'acme', 'default', { archived: true });
    expect(kept.ok ? null : kept.error).toEqual({
      code: 'forbidden',
      message: "The install's default workspace can't be archived",
    });
    const capped = await createOrgService({
      orgs: repo({ write: 'limit' }).orgs,
      multi: () => true,
      newId,
    }).createOrg(ANA, { name: 'More', slug: 'more' });
    expect(capped.ok ? null : capped.error.message).toMatch(/most organizations/);
  });

  it('REQ-733: a member may leave, but removing someone else, or listing, needs an owner or admin', async () => {
    const member: OrgAccess = {
      orgId: 'org_a',
      slug: 'acme',
      name: 'A',
      role: 'member',
      personal: false,
    };
    const r = repo({ access: member });
    const svc = createOrgService({ orgs: r.orgs, multi: () => true, newId });
    expect((await svc.removeMember(ANA, 'acme', ANA.id)).ok).toBe(true);
    expect(r.calls.at(-1)).toEqual(['removeMember', 'usr_ana', 'org_a', 'usr_ana']);
    const other = await svc.removeMember(ANA, 'acme', 'usr_bob');
    expect(other.ok ? null : other.error.code).toBe('forbidden');
    const list = await svc.listMembers(ANA, 'acme');
    expect(list.ok ? null : list.error.code).toBe('forbidden');
    const owner = await createOrgService({
      orgs: repo({ access: { ...member, role: 'owner' }, member: 'protected' }).orgs,
      multi: () => true,
      newId,
    }).removeMember(ANA, 'acme', ANA.id);
    expect(owner.ok ? null : owner.error.message).toMatch(/before leaving/);
    // Reached only through a workspace role: org pages stay shut, but leaving works.
    const wsOnly = repo({ access: null, orgs: [{ ...org('acme', false), role: 'member' }] });
    const left = await createOrgService({
      orgs: wsOnly.orgs,
      multi: () => true,
      newId,
    }).removeMember(ANA, 'acme', ANA.id);
    expect(left.ok).toBe(true);
    expect(wsOnly.calls.at(-1)).toEqual(['removeMember', 'usr_ana', 'org_acme', 'usr_ana']);
    const missing = await createOrgService({
      orgs: repo({ access: null }).orgs,
      multi: () => true,
      newId,
    }).removeMember(ANA, 'acme', ANA.id);
    expect(missing.ok ? null : missing.error.code).toBe('not_found');
  });

  it('REQ-733: member changes answer each refusal with its own status, and only the owner transfers', async () => {
    const admin: OrgAccess = {
      orgId: 'org_a',
      slug: 'acme',
      name: 'A',
      role: 'admin',
      personal: false,
    };
    const codes: [MemberWrite, string][] = [
      ['not_member', 'not_found'],
      ['protected', 'forbidden'],
      ['invalid_workspace', 'invalid_request'],
      ['last_owner', 'forbidden'],
      ['denied', 'forbidden'],
    ];
    for (const [member, code] of codes) {
      const res = await createOrgService({
        orgs: repo({ access: admin, member }).orgs,
        multi: () => true,
        newId,
      }).updateMember(ANA, 'acme', 'usr_bob', { org_role: 'member' });
      expect(res.ok ? null : res.error.code, member).toBe(code);
    }
    const bob: OrgMemberRow = {
      userId: 'usr_bob',
      email: 'bob@example.com',
      displayName: null,
      orgRole: 'member',
      joinedAt: new Date('2026-12-01T00:00:00Z'),
      totpEnabled: true,
      workspaces: [{ workspaceId: 'ws_a', role: 'viewer' }],
    };
    const changed = await createOrgService({
      orgs: repo({ access: admin, members: [bob] }).orgs,
      multi: () => true,
      newId,
    }).updateMember(ANA, 'acme', 'usr_bob', { org_role: 'member' });
    expect(changed.ok ? changed.value : null).toEqual({
      user_id: 'usr_bob',
      email: 'bob@example.com',
      display_name: null,
      org_role: 'member',
      workspaces: [{ workspace_id: 'ws_a', role: 'viewer' }],
      totp_enabled: true,
      joined_at: '2026-12-01T00:00:00.000Z',
    });
    const r = repo({ access: admin });
    const notOwner = await createOrgService({ orgs: r.orgs, multi: () => true, newId }).transferOrg(
      ANA,
      'acme',
      'usr_bob',
    );
    expect(notOwner.ok ? null : notOwner.error.code).toBe('forbidden');
    expect(r.calls.some(([name]) => name === 'transferOrg')).toBe(false);
  });
});

describe('plan workspace limits (REQ-752)', () => {
  const admin: OrgAccess = {
    orgId: 'org_a',
    slug: 'acme',
    name: 'A',
    role: 'admin',
    personal: false,
  };
  const log = pino({ level: 'silent' });

  function planned(
    used: number,
    max: number | null,
    write: SpaceWrite = 'done',
    anchor: string | null = 'ws_one',
  ) {
    const r = repo({ access: admin });
    const anchors: string[] = [];
    const created: unknown[][] = [];
    const reads: string[] = [];
    const looked: unknown[][] = [];
    const orgs: OrgRepository = {
      ...r.orgs,
      // The org's workspace list would aggregate runs and members; the create never reads it.
      workspaces: () => Promise.reject(new Error('workspaces is not for the create')),
      anchorWorkspace: (...args) => {
        looked.push(args);
        return Promise.resolve(anchor);
      },
    };
    const repos: PlannedOrgRepos = {
      plans: {
        current: () =>
          Promise.resolve({
            planKey: 'team',
            limits: { ...UNLIMITED_PLAN.limits, workspaces: max },
          }),
      },
      planUsage: {
        used: (metric) => {
          reads.push(metric);
          return Promise.resolve(used);
        },
      },
      orgs: {
        createWorkspace: (...args) => {
          created.push(args);
          return Promise.resolve(write);
        },
        undoRemoval: () => Promise.resolve('not_found'),
      },
    };
    const service = createOrgService({
      orgs,
      multi: () => true,
      newId,
      planLimits: {
        log,
        uow: (workspaceId) => {
          anchors.push(workspaceId);
          return { transaction: (fn) => fn(repos) };
        },
      },
    });
    return { service, anchors, created, reads, looked, direct: r.calls };
  }
  const create = (p: ReturnType<typeof planned>) =>
    p.service.createWorkspace(ANA, 'acme', { name: 'Ops', slug: 'ops' });

  it("REQ-752: at the workspaces limit a create is 409 plan_limit_reached and writes nothing, checked in one of the org's workspaces", async () => {
    const p = planned(2, 2);
    const res = await create(p);
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.workspaces', message: '2 of 2 used' }],
    });
    expect(p.looked).toEqual([['usr_ana', 'org_a']]);
    expect(p.anchors).toEqual(['ws_one']);
    expect(p.reads).toEqual(['workspaces']);
    expect(p.created).toEqual([]);
  });

  it('REQ-752: an org admin whose org gives no anchor workspace gets an internal error, not a 403, and nothing is read or written', async () => {
    const p = planned(0, 4, 'done', null);
    const res = await create(p);
    expect(res.ok ? null : res.error.code).toBe('internal_error');
    expect(p.anchors).toEqual([]);
    expect(p.reads).toEqual([]);
    expect(p.created).toEqual([]);
  });

  it('REQ-752: a create that leaves the org at 80% carries the warning, written in the same transaction', async () => {
    const p = planned(3, 4);
    const res = await create(p);
    expect(res.ok ? res.value : null).toMatchObject({
      slug: 'ops',
      planWarning: { limit: 'workspaces', used: 4, max: 4 },
    });
    expect(p.created).toEqual([['usr_ana', 'org_a', { id: 'ws_TEST', name: 'Ops', slug: 'ops' }]]);
    const quiet = await create(planned(1, 4));
    expect(quiet.ok && quiet.value.planWarning).toBeUndefined();
  });

  it('REQ-752: a slug clash under the plan still answers slug_taken', async () => {
    const res = await create(planned(0, 4, 'slug_taken'));
    expect(res.ok ? null : res.error.code).toBe('slug_taken');
  });

  it('REQ-752: without planLimits the workspace is written directly, with no warning', async () => {
    const r = repo({ access: admin });
    const res = await createOrgService({ orgs: r.orgs, multi: () => false, newId }).createWorkspace(
      ANA,
      'acme',
      { name: 'Ops', slug: 'ops' },
    );
    expect(res.ok && res.value.planWarning).toBeUndefined();
    expect(res.ok).toBe(true);
  });
});

describe('member removal impact and undo (REQ-733, D-2404)', () => {
  const admin: OrgAccess = {
    orgId: 'org_a',
    slug: 'acme',
    name: 'A',
    role: 'admin',
    personal: false,
  };
  const bob: OrgMemberRow = {
    userId: 'usr_bob',
    email: 'bob@example.com',
    displayName: null,
    orgRole: 'member',
    joinedAt: new Date('2026-12-01T00:00:00Z'),
    totpEnabled: false,
    workspaces: [{ workspaceId: 'ws_one', role: 'editor' }],
  };
  const log = pino({ level: 'silent' });

  function undoing(opts: {
    undo: 'done' | 'denied' | 'not_found' | 'already_member';
    members: OrgMemberRow[];
    anchor?: string | null;
    used?: number;
  }) {
    const r = repo({ access: admin, members: opts.members });
    const reads: string[] = [];
    const undone: unknown[][] = [];
    const orgs: OrgRepository = {
      ...r.orgs,
      anchorWorkspace: () => Promise.resolve(opts.anchor === undefined ? 'ws_one' : opts.anchor),
    };
    const repos: PlannedOrgRepos = {
      plans: {
        current: () =>
          Promise.resolve({ planKey: 'team', limits: { ...UNLIMITED_PLAN.limits, members: 2 } }),
      },
      planUsage: {
        used: (metric) => {
          reads.push(metric);
          return Promise.resolve(opts.used ?? 1);
        },
      },
      orgs: {
        createWorkspace: () => Promise.reject(new Error('not for the undo')),
        undoRemoval: (...args) => {
          undone.push(args);
          return Promise.resolve(opts.undo);
        },
      },
    };
    const service = createOrgService({
      orgs,
      multi: () => true,
      newId,
      planLimits: { log, uow: () => ({ transaction: (fn) => fn(repos) }) },
    });
    return { service, reads, undone };
  }

  it('REQ-733: the impact maps a lost role to 403 and a non-member to 404, and answers the counts with the undo window', async () => {
    const answer = (impact: Awaited<ReturnType<OrgRepository['removalImpact']>>) =>
      createOrgService({
        orgs: { ...repo({ access: admin }).orgs, removalImpact: () => Promise.resolve(impact) },
        multi: () => true,
        newId,
      }).removalImpact(ANA, 'acme', 'usr_bob');
    const lost = await answer('denied');
    expect(lost.ok ? null : lost.error.code).toBe('forbidden');
    const gone = await answer({
      blocked: 'not_member',
      apiKeys: 0,
      approvalsNamed: 0,
      approvalsStalled: 0,
      approvalsVoted: 0,
    });
    expect(gone.ok ? null : gone.error.code).toBe('not_found');
    const counted = await answer({
      blocked: 'last_owner',
      apiKeys: 2,
      approvalsNamed: 3,
      approvalsStalled: 1,
      approvalsVoted: 4,
    });
    expect(counted.ok ? counted.value : null).toEqual({
      user_id: 'usr_bob',
      blocked: 'last_owner',
      api_keys: 2,
      approvals: { named: 3, stalled: 1, voted: 4 },
      undo_seconds: 900,
    });
  });

  it("REQ-733: on a full plan the undo's own refusal comes first: nothing to undo is 404, someone back already 409", async () => {
    const none = await undoing({ undo: 'not_found', members: [], used: 2 }).service.undoRemoval(
      ANA,
      'acme',
      'usr_bob',
    );
    expect(none.ok ? null : none.error.code).toBe('not_found');
    const back = await undoing({
      undo: 'already_member',
      members: [bob],
      used: 2,
    }).service.undoRemoval(ANA, 'acme', 'usr_bob');
    expect(back.ok ? null : back.error.code).toBe('already_member');
    expect(
      toErrorResult(back.ok ? { code: 'internal_error', message: '' } : back.error).status,
    ).toBe(409);
  });

  it('REQ-733: a full plan refuses an undo that would go through, counted in the same transaction; with room it answers the member', async () => {
    const full = undoing({ undo: 'done', members: [], used: 2 });
    const refused = await full.service.undoRemoval(ANA, 'acme', 'usr_bob');
    expect(refused.ok ? null : refused.error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.members', message: '2 of 2 used' }],
    });
    expect(full.reads).toEqual(['members']);
    const room = undoing({ undo: 'done', members: [bob], used: 1 });
    const res = await room.service.undoRemoval(ANA, 'acme', 'usr_bob');
    expect(res.ok ? res.value : null).toMatchObject({ user_id: 'usr_bob', org_role: 'member' });
    expect(room.undone).toEqual([['usr_ana', 'org_a', 'usr_bob']]);
  });

  it('REQ-733: no anchor workspace is an internal error; a role lost meanwhile is 403; a member gone again is 404', async () => {
    const noAnchor = undoing({ undo: 'done', members: [], anchor: null });
    const none = await noAnchor.service.undoRemoval(ANA, 'acme', 'usr_bob');
    expect(none.ok ? null : none.error.code).toBe('internal_error');
    expect(noAnchor.undone).toEqual([]);
    const denied = await undoing({ undo: 'denied', members: [] }).service.undoRemoval(
      ANA,
      'acme',
      'usr_bob',
    );
    expect(denied.ok ? null : denied.error.code).toBe('forbidden');
    const missing = await undoing({ undo: 'not_found', members: [] }).service.undoRemoval(
      ANA,
      'acme',
      'usr_bob',
    );
    expect(missing.ok ? null : missing.error.message).toMatch(/15 minutes/);
    // Undone, then removed again before the re-read.
    const goneAgain = await undoing({ undo: 'done', members: [] }).service.undoRemoval(
      ANA,
      'acme',
      'usr_bob',
    );
    expect(goneAgain.ok ? null : goneAgain.error.code).toBe('not_found');
  });
});

describe('org usage (REQ-755)', () => {
  const access = (role: OrgAccess['role']): OrgAccess => ({
    orgId: 'org_a',
    slug: 'acme',
    name: 'A',
    role,
    personal: false,
  });
  const START = new Date('2026-12-01T00:00:00.000Z');
  const END = new Date('2027-01-01T00:00:00.000Z');
  const COUNTED = new Date('2026-12-09T22:00:00.000Z');
  const two = (a: number, b: number) => [
    { workspaceId: 'ws_one', used: a },
    { workspaceId: 'ws_two', used: b },
  ];
  const COUNTS: OrgUsageCount[] = [
    { metric: 'runs', used: 80, byWorkspace: two(60, 20) },
    { metric: 'steps', used: 400, byWorkspace: two(300, 100) },
    { metric: 'ai_spend_micros', used: 12_000_000, byWorkspace: two(12_000_000, 0) },
    { metric: 'members', used: 4, byWorkspace: two(3, 2) },
    { metric: 'workspaces', used: 2, byWorkspace: [] },
    { metric: 'workflows', used: 3, byWorkspace: two(2, 1) },
    { metric: 'storage_bytes', used: 5_000, byWorkspace: two(4_000, 1_000) },
  ];

  function usageService(opts: {
    role?: OrgAccess['role'] | null;
    multi?: boolean;
    plan?: OrgPlan | null;
    countedAt?: Date | null;
    anchor?: string | null;
    fails?: Error;
    planFails?: Error;
  }) {
    const r = repo({ access: opts.role === null ? null : access(opts.role ?? 'owner') });
    const anchors: string[] = [];
    const reads: unknown[][] = [];
    let planReads = 0;
    const orgs: OrgRepository = {
      ...r.orgs,
      anchorWorkspace: () => Promise.resolve(opts.anchor === undefined ? 'ws_one' : opts.anchor),
    };
    const repos: OrgUsageRepos = {
      plans: {
        current: () => {
          planReads += 1;
          if (opts.planFails !== undefined) return Promise.reject(opts.planFails);
          return Promise.resolve(opts.plan === undefined ? null : opts.plan);
        },
      },
      usage: {
        bound: () => Promise.resolve(),
        usage: (...args) => {
          reads.push(args);
          return opts.fails === undefined ? Promise.resolve(COUNTS) : Promise.reject(opts.fails);
        },
        period: () =>
          Promise.resolve({
            start: START,
            end: END,
            countedAt: opts.countedAt === undefined ? COUNTED : opts.countedAt,
          }),
      },
    };
    const service = createOrgService({
      orgs,
      multi: () => opts.multi ?? true,
      newId,
      usage: {
        uow: (workspaceId) => {
          anchors.push(workspaceId);
          return { transaction: (fn) => fn(repos) };
        },
      },
    });
    return { service, anchors, reads, planReads: () => planReads };
  }

  const TEAM: OrgPlan = {
    planKey: 'team',
    limits: {
      ...UNLIMITED_PLAN.limits,
      runs_per_month: 100,
      steps_per_month: 10_000,
      ai_spend_micros_per_month: 10_000_000,
      members: 10,
      workspaces: 5,
      workflows: 3,
      storage_bytes: null,
    },
  };

  it("REQ-755: each metric's use, its plan limit and its use by workspace, in the contract's shape and order", async () => {
    const u = usageService({ plan: TEAM });
    const res = await u.service.usage(ANA, 'acme');
    const body = OrgUsage.parse(res.ok ? res.value : null);
    expect(body.plan).toBe('team');
    expect(body.period_start).toBe('2026-12-01T00:00:00.000Z');
    expect(body.period_end).toBe('2027-01-01T00:00:00.000Z');
    expect(body.counted_at).toBe('2026-12-09T22:00:00.000Z');
    expect(body.lines.map((l) => [l.metric, l.used, l.limit])).toEqual([
      ['runs', 80, 100],
      ['steps', 400, 10_000],
      ['ai_spend_micros', 12_000_000, 10_000_000],
      ['members', 4, 10],
      ['workspaces', 2, 5],
      ['workflows', 3, 3],
      ['storage_bytes', 5_000, null],
    ]);
    expect(body.lines[0]?.by_workspace).toEqual([
      { workspace_id: 'ws_one', used: 60 },
      { workspace_id: 'ws_two', used: 20 },
    ]);
    expect(body.lines.find((l) => l.metric === 'workspaces')?.by_workspace).toEqual([]);
    // Read in one of the org's workspaces, for the caller, with the operator's AI spend.
    expect(u.anchors).toEqual(['ws_one']);
    expect(u.reads).toEqual([['usr_ana', 'ai_operator_spend_micros']]);
  });

  it('REQ-755: usageLevel reads each line as ok, warning from 80% and over at the limit', async () => {
    const res = await usageService({ plan: TEAM }).service.usage(ANA, 'acme');
    const levels = Object.fromEntries(
      (res.ok ? res.value.lines : []).map((l) => [l.metric, usageLevel(l.used, l.limit)]),
    );
    expect(levels).toEqual({
      runs: 'warning',
      steps: 'ok',
      ai_spend_micros: 'over',
      members: 'ok',
      workspaces: 'ok',
      workflows: 'over',
      storage_bytes: 'ok',
    });
  });

  it('REQ-755: an org with no plan row has no limits; the rollup never having run reads counted_at null', async () => {
    const res = await usageService({ plan: null, countedAt: null }).service.usage(ANA, 'acme');
    expect(res.ok && res.value.plan).toBe('none');
    expect(res.ok && res.value.lines.every((l) => l.limit === null)).toBe(true);
    expect(res.ok && res.value.counted_at).toBeNull();
  });

  it('REQ-755: single mode shows the unlimited plan with no limits, reads no plan and counts all AI spend', async () => {
    const u = usageService({ multi: false, plan: TEAM });
    const res = await u.service.usage(ANA, 'default');
    expect(res.ok && res.value.plan).toBe('unlimited');
    expect(res.ok && res.value.lines.map((l) => l.limit)).toEqual(Array(7).fill(null));
    expect(res.ok && res.value.lines.every((l) => usageLevel(l.used, l.limit) === 'ok')).toBe(true);
    expect(u.planReads()).toBe(0);
    expect(u.reads).toEqual([['usr_ana', 'ai_spend_micros']]);
  });

  it('REQ-755: a plain member is refused, a stranger reads it as missing, and neither reads usage', async () => {
    const member = usageService({ role: 'member' });
    const refused = await member.service.usage(ANA, 'acme');
    expect(refused.ok ? null : refused.error.code).toBe('forbidden');
    const stranger = usageService({ role: null });
    const missing = await stranger.service.usage(ANA, 'other-org');
    expect(missing.ok ? null : missing.error.code).toBe('not_found');
    expect([...member.anchors, ...stranger.anchors, ...member.reads, ...stranger.reads]).toEqual(
      [],
    );
  });

  it('REQ-755: an admin whose org gives no workspace to read in gets an internal error', async () => {
    const u = usageService({ role: 'admin', anchor: null });
    const res = await u.service.usage(ANA, 'acme');
    expect(res.ok ? null : res.error.code).toBe('internal_error');
    expect(u.reads).toEqual([]);
  });

  it('REQ-755: a usage read past its timeout answers 503 database_busy with a Retry-After', async () => {
    const pgTimeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const timedOut = new OrgUsageTimeoutError(5_000, { cause: pgTimeout });
    const res = await usageService({ plan: TEAM, fails: timedOut }).service.usage(ANA, 'acme');
    expect(res.ok ? null : res.error.code).toBe('database_busy');
    const http = toErrorResult(res.ok ? { code: 'internal_error', message: '' } : res.error);
    expect(http.status).toBe(503);
    expect(http.headers?.['retry-after']).toBe('30');
    // Any other database failure is not the usage timeout and passes up as it was.
    const down = new DatabaseFailureError('database failure: Connection terminated');
    const failing = usageService({ plan: TEAM, fails: down }).service.usage(ANA, 'acme');
    await expect(failing).rejects.toBe(down);
  });

  it('REQ-755: a plan read past the usage timeout answers 503 database_busy too', async () => {
    const pgTimeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const u = usageService({ plan: TEAM, planFails: pgTimeout });
    const res = await u.service.usage(ANA, 'acme');
    expect(res.ok ? null : res.error.code).toBe('database_busy');
    expect(u.reads).toEqual([]);
  });

  it('REQ-755: an api built without the usage read answers not_found, as one without the route', async () => {
    const r = repo({ access: access('owner') });
    const res = await createOrgService({ orgs: r.orgs, multi: () => true, newId }).usage(
      ANA,
      'acme',
    );
    expect(res.ok ? null : res.error.code).toBe('not_found');
  });
});
