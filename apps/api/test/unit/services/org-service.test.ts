import { describe, expect, it } from 'vitest';
import type {
  MemberWrite,
  MyOrg,
  OrgAccess,
  OrgMemberRow,
  OrgRepository,
  SpaceWrite,
} from '@relay/db';
import { UNLIMITED_PLAN } from '@relay/engine';
import { pino } from 'pino';
import { createOrgService, type PlannedWorkspaceRepos } from '../../../src/services/org-service.js';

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
    const repos: PlannedWorkspaceRepos = {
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
