import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export type SsoJoinRole = 'editor' | 'approver' | 'viewer';
/** `amr`: ID tokens must show MFA; `idp`: the provider enforces it and says nothing. */
export type SsoMfa = 'amr' | 'idp';

export function ssoMfa(value: unknown): SsoMfa {
  if (value === 'amr' || value === 'idp') return value;
  throw new Error(`unexpected SSO mfa ${String(value)}`);
}

/** An org's own OIDC provider, without its secret (REQ-736). */
export interface OrgSsoRow {
  readonly issuer: string;
  readonly clientId: string;
  readonly joinRole: SsoJoinRole;
  readonly mfa: SsoMfa;
  readonly enforced: boolean;
  readonly updatedAt: Date;
}

/** A domain an org claims, with the challenge it publishes in DNS (REQ-736). */
export interface OrgDomainRow {
  readonly domain: string;
  readonly challenge: string;
  readonly createdAt: Date;
  readonly verifiedAt: Date | null;
}

export interface OrgSsoSecret {
  readonly sealed: Buffer;
  readonly kekId: string;
}

export type SsoWrite =
  | 'done'
  | 'denied'
  | 'secret_required'
  | 'not_configured'
  | 'no_verified_domain'
  | 'verified'
  | 'taken'
  | 'limit'
  | 'not_found';

/** Every call checks the caller's org role in the database: owners and admins read, owners write. */
export interface OrgSsoRepository {
  /** Null when the org has no provider or the caller is no owner or admin. */
  sso(userId: string, orgId: string): Promise<OrgSsoRow | null>;
  domains(userId: string, orgId: string): Promise<OrgDomainRow[]>;
  /** A null secret keeps the stored one. */
  putSso(
    userId: string,
    orgId: string,
    sso: {
      readonly issuer: string;
      readonly clientId: string;
      readonly secret: OrgSsoSecret | null;
      readonly joinRole: SsoJoinRole;
      readonly mfa: SsoMfa;
    },
  ): Promise<SsoWrite>;
  enforce(userId: string, orgId: string, enforced: boolean): Promise<SsoWrite>;
  deleteSso(userId: string, orgId: string): Promise<SsoWrite>;
  addDomain(userId: string, orgId: string, domain: string, challenge: string): Promise<SsoWrite>;
  /** `challenge` is the one the api found in DNS. */
  verifyDomain(userId: string, orgId: string, domain: string, challenge: string): Promise<SsoWrite>;
  removeDomain(userId: string, orgId: string, domain: string): Promise<SsoWrite>;
}

const RESULTS: readonly SsoWrite[] = [
  'done',
  'denied',
  'secret_required',
  'not_configured',
  'no_verified_domain',
  'verified',
  'taken',
  'limit',
  'not_found',
];

function ssoWrite(value: unknown): SsoWrite {
  const found = RESULTS.find((r) => r === value);
  if (found === undefined) throw new Error(`unexpected SSO write result ${String(value)}`);
  return found;
}

function joinRole(value: string): SsoJoinRole {
  if (value === 'editor' || value === 'approver' || value === 'viewer') return value;
  throw new Error(`unexpected SSO join role ${value}`);
}

export function createOrgSsoRepository(db: Kysely<Database>): OrgSsoRepository {
  async function write(query: ReturnType<typeof sql<{ r: string }>>): Promise<SsoWrite> {
    const res = await query.execute(db);
    return ssoWrite(res.rows[0]?.r);
  }
  return {
    async sso(userId, orgId) {
      const res = await sql<{
        issuer: string;
        client_id: string;
        join_role: string;
        mfa: string;
        enforced: boolean;
        updated_at: Date;
      }>`SELECT * FROM relay_org_sso(${userId}, ${orgId})`.execute(db);
      const row = res.rows[0];
      if (row === undefined) return null;
      return {
        issuer: row.issuer,
        clientId: row.client_id,
        joinRole: joinRole(row.join_role),
        mfa: ssoMfa(row.mfa),
        enforced: row.enforced,
        updatedAt: row.updated_at,
      };
    },
    async domains(userId, orgId) {
      const res = await sql<{
        domain: string;
        challenge: string;
        created_at: Date;
        verified_at: Date | null;
      }>`SELECT * FROM relay_org_domains(${userId}, ${orgId})`.execute(db);
      return res.rows.map((r) => ({
        domain: r.domain,
        challenge: r.challenge,
        createdAt: r.created_at,
        verifiedAt: r.verified_at,
      }));
    },
    putSso: (userId, orgId, s) =>
      write(
        sql<{ r: string }>`SELECT relay_put_org_sso(${userId}, ${orgId}, ${s.issuer}, ${s.clientId},
          ${s.secret?.sealed ?? null}, ${s.secret?.kekId ?? null}, ${s.joinRole}, ${s.mfa}) AS r`,
      ),
    enforce: (userId, orgId, enforced) =>
      write(
        sql<{ r: string }>`SELECT relay_enforce_org_sso(${userId}, ${orgId}, ${enforced}) AS r`,
      ),
    deleteSso: (userId, orgId) =>
      write(sql<{ r: string }>`SELECT relay_delete_org_sso(${userId}, ${orgId}) AS r`),
    addDomain: (userId, orgId, domain, challenge) =>
      write(
        sql<{
          r: string;
        }>`SELECT relay_add_org_domain(${userId}, ${orgId}, ${domain}, ${challenge}) AS r`,
      ),
    verifyDomain: (userId, orgId, domain, challenge) =>
      write(
        sql<{
          r: string;
        }>`SELECT relay_verify_org_domain(${userId}, ${orgId}, ${domain}, ${challenge}) AS r`,
      ),
    removeDomain: (userId, orgId, domain) =>
      write(
        sql<{ r: string }>`SELECT relay_remove_org_domain(${userId}, ${orgId}, ${domain}) AS r`,
      ),
  };
}
