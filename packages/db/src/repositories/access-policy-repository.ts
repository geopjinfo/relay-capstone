import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export type JoinModeColumn = 'anyone' | 'allowed_domains' | 'invite_only';
export type JoinRoleColumn = 'editor' | 'approver' | 'viewer';

/** Who may join an org, or the install in single mode (REQ-729). */
export interface AccessPolicyRow {
  readonly mode: JoinModeColumn;
  readonly domains: readonly string[];
  readonly defaultRole: JoinRoleColumn;
  readonly updatedAt: Date;
}

export interface AccessPolicyWriteRow {
  readonly mode: JoinModeColumn;
  readonly domains: readonly string[];
  readonly defaultRole: JoinRoleColumn;
}

/** An org's read: `denied` for anyone but its owners and admins, null when none is set. */
export type OrgAccessPolicyRead = 'denied' | AccessPolicyRow | null;

export interface AccessPolicyRepository {
  forOrg(userId: string, orgId: string): Promise<OrgAccessPolicyRead>;
  /** `invalid` for `anyone`, which no multi-mode org may choose. */
  setForOrg(
    userId: string,
    orgId: string,
    write: AccessPolicyWriteRow,
  ): Promise<'done' | 'denied' | 'invalid'>;
  /** Single mode's install-wide policy (the default org's row). */
  install(): Promise<AccessPolicyRow | null>;
  /** The caller passed the route's members permission; `userId` is null for the demo token. */
  setInstall(userId: string | null, write: AccessPolicyWriteRow): Promise<void>;
}

function joinMode(value: unknown): JoinModeColumn {
  if (value === 'anyone' || value === 'allowed_domains' || value === 'invite_only') return value;
  throw new Error(`unexpected join mode ${String(value)}`);
}

function joinRole(value: unknown): JoinRoleColumn {
  if (value === 'editor' || value === 'approver' || value === 'viewer') return value;
  throw new Error(`unexpected join role ${String(value)}`);
}

function domainList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('access policy domains are not a list');
  return value.map((d) => {
    if (typeof d !== 'string') throw new Error('access policy domain is not a string');
    return d;
  });
}

interface PolicyColumns {
  mode: string | null;
  domains: unknown;
  default_role: string | null;
  updated_at: Date | null;
}

function policyRow(r: PolicyColumns): AccessPolicyRow | null {
  if (r.mode === null || r.updated_at === null) return null;
  return {
    mode: joinMode(r.mode),
    domains: domainList(r.domains),
    defaultRole: joinRole(r.default_role),
    updatedAt: r.updated_at,
  };
}

/** Through owner's functions only: the api role has no grant on access_policies (0197). */
export function createAccessPolicyRepository(db: Kysely<Database>): AccessPolicyRepository {
  return {
    async forOrg(userId, orgId) {
      const res = await sql<PolicyColumns & { allowed: boolean | null }>`
        SELECT * FROM relay_access_policy(${userId}, ${orgId})`.execute(db);
      const row = res.rows[0];
      if (row?.allowed !== true) return 'denied';
      return policyRow(row);
    },
    async setForOrg(userId, orgId, w) {
      const res = await sql<{ r: string }>`
        SELECT relay_set_access_policy(${userId}, ${orgId}, ${w.mode},
          ${JSON.stringify(w.domains)}::jsonb, ${w.defaultRole}) AS r`.execute(db);
      const r = res.rows[0]?.r;
      if (r === 'done' || r === 'denied' || r === 'invalid') return r;
      throw new Error(`unexpected access policy write result ${String(r)}`);
    },
    async install() {
      const res = await sql<PolicyColumns>`
        SELECT * FROM relay_install_access_policy()`.execute(db);
      const row = res.rows[0];
      return row === undefined ? null : policyRow(row);
    },
    async setInstall(userId, w) {
      await sql`SELECT relay_set_install_access_policy(${userId}, ${w.mode},
        ${JSON.stringify(w.domains)}::jsonb, ${w.defaultRole})`.execute(db);
    },
  };
}
