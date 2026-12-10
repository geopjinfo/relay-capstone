import { describe, expect, it } from 'vitest';
import type { MyOrg, OrgAccess, OrgRepository } from '@relay/db';
import { createOrgService } from '../../../src/services/org-service.js';

const ANA = { id: 'usr_ana' };

function repo(over: { orgs?: MyOrg[]; access?: OrgAccess | null; taken?: boolean } = {}) {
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
    const single = await createOrgService({ orgs, multi: () => false }).myOrgs(ANA);
    expect(single.ok && single.value.orgs.map((o) => o.slug)).toEqual(['zeta', 'acme']);
    expect(single.ok && single.value.last_used).toEqual({
      org_id: 'org_zeta',
      workspace_id: 'ws_zeta',
    });
    expect(single.ok && single.value.can_create_org).toBe(false);
    const multi = await createOrgService({ orgs, multi: () => true }).myOrgs(ANA);
    expect(multi.ok && multi.value.can_create_org).toBe(true);
  });

  it('REQ-731: with nothing remembered the orgs stay by name and last_used is null', async () => {
    const { orgs } = repo({ orgs: [org('acme', false), org('zeta', false)] });
    const res = await createOrgService({ orgs, multi: () => true }).myOrgs(ANA);
    expect(res.ok && res.value.orgs.map((o) => o.slug)).toEqual(['acme', 'zeta']);
    expect(res.ok && res.value.last_used).toBeNull();
  });

  it('REQ-730: a reserved or malformed slug is answered without asking the database', async () => {
    const { orgs, calls } = repo();
    const svc = createOrgService({ orgs, multi: () => true });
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
    const res = await createOrgService({ orgs, multi: () => true }).checkSlug(ANA, {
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
    const free = await createOrgService({ orgs: ok.orgs, multi: () => true }).checkSlug(ANA, {
      kind: 'workspace',
      slug: 'ops',
      org: 'acme',
    });
    expect(free).toEqual({ ok: true, value: { slug: 'ops', available: true, reason: null } });
    expect(ok.calls.at(-1)).toEqual(['slugTaken', 'usr_ana', 'workspace', 'ops', 'org_acme']);

    const member = repo({ access: { ...admin, role: 'member' } });
    const refused = await createOrgService({ orgs: member.orgs, multi: () => true }).checkSlug(
      ANA,
      { kind: 'workspace', slug: 'ops', org: 'acme' },
    );
    expect(refused.ok ? null : refused.error.code).toBe('forbidden');

    const stranger = repo({ access: null });
    const missing = await createOrgService({ orgs: stranger.orgs, multi: () => true }).checkSlug(
      ANA,
      { kind: 'workspace', slug: 'ops', org: 'other' },
    );
    expect(missing.ok ? null : missing.error.code).toBe('not_found');
  });
});
