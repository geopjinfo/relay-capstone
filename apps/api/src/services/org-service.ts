import {
  localSlugProblem,
  type MyOrgs,
  type SlugCheck,
  type SlugCheckQuery,
} from '@relay/contract';
import type { OrgRepository } from '@relay/db';
import { fail, ok, type Result } from './result.js';

/** The signed-in person an org route acts for; org routes need no workspace (REQ-730). */
export interface OrgUser {
  readonly id: string;
}

export interface OrgService {
  /** The switcher's list (REQ-731): every org and workspace the user can open. */
  myOrgs(user: OrgUser): Promise<Result<MyOrgs>>;
  /** Live slug availability for the create dialogs (REQ-730). */
  checkSlug(user: OrgUser, query: SlugCheckQuery): Promise<Result<SlugCheck>>;
}

// An org the caller isn't in reads as missing, never as forbidden (D-V3-8).
const NO_ORG = 'Organization not found';

export function createOrgService(deps: {
  readonly orgs: OrgRepository;
  /** Only a multi-mode install lets people make orgs; single mode has its one. */
  readonly multi: () => boolean;
}): OrgService {
  return {
    async myOrgs(user) {
      const orgs = await deps.orgs.myOrgs(user.id);
      const last = orgs
        .flatMap((org) => org.workspaces.map((w) => ({ org, w })))
        .find(({ w }) => w.lastUsed);
      const lastUsed =
        last === undefined ? null : { org_id: last.org.orgId, workspace_id: last.w.workspaceId };
      const out = orgs.map((org) => ({
        id: org.orgId,
        slug: org.slug,
        name: org.name,
        role: org.role,
        personal: org.personal,
        workspaces: org.workspaces.map((w) => ({
          id: w.workspaceId,
          slug: w.slug,
          name: w.name,
          role: w.role,
          archived: w.archived,
        })),
      }));
      // Orgs come by name; the last used one leads, as the switcher shows it first (REQ-731).
      const lead = lastUsed?.org_id ?? null;
      out.sort((a, b) => Number(b.id === lead) - Number(a.id === lead));
      return ok({ orgs: out, last_used: lastUsed, can_create_org: deps.multi() });
    },

    async checkSlug(user, query) {
      const problem = localSlugProblem(query.slug);
      if (problem !== null) return ok({ slug: query.slug, available: false, reason: problem });
      let taken: boolean;
      if (query.kind === 'org') {
        taken = await deps.orgs.slugTaken(user.id, 'org', query.slug);
      } else {
        const org = await deps.orgs.orgBySlug(user.id, query.org ?? '');
        if (org === null) return fail('not_found', NO_ORG);
        if (org.role === 'member') {
          return fail('forbidden', 'Only org owners and admins create workspaces');
        }
        taken = await deps.orgs.slugTaken(user.id, 'workspace', query.slug, org.orgId);
      }
      return ok({ slug: query.slug, available: !taken, reason: taken ? 'taken' : null });
    },
  };
}
