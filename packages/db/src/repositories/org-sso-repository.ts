import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export type SsoJoinRole = 'editor' | 'approver' | 'viewer';
/** `amr`: ID tokens must show MFA; `idp`: the provider enforces it and says nothing. */
export type SsoMfa = 'amr' | 'idp';

export function ssoMfa(value: unknown): SsoMfa {
  if (value === 'amr' || value === 'idp') return value;
  throw new Error(`unexpected SSO mfa ${String(value)}`);
}

export type SsoProtocol = 'oidc' | 'saml';

/** An org's own provider, without its secret: OIDC (REQ-736) or SAML (REQ-737). */
export interface OrgSsoRow {
  readonly protocol: SsoProtocol;
  /** OIDC only. */
  readonly issuer: string | null;
  readonly clientId: string | null;
  /** SAML only. */
  readonly saml: OrgSamlSettings | null;
  readonly joinRole: SsoJoinRole;
  readonly mfa: SsoMfa;
  readonly enforced: boolean;
  readonly updatedAt: Date;
}

/** An org's SAML IdP; its certificates are public. */
export interface OrgSamlSettings {
  readonly entryPoint: string;
  readonly idpIssuer: string;
  readonly idpCerts: string;
}

export function ssoProtocol(value: unknown): SsoProtocol {
  if (value === 'oidc' || value === 'saml') return value;
  throw new Error(`unexpected SSO protocol ${String(value)}`);
}

/** The SAML columns of a row, which hold all three or none. */
export function samlColumns(row: {
  readonly saml_entry_point: string | null;
  readonly saml_idp_issuer: string | null;
  readonly saml_idp_certs: string | null;
}): OrgSamlSettings | null {
  const {
    saml_entry_point: entryPoint,
    saml_idp_issuer: idpIssuer,
    saml_idp_certs: idpCerts,
  } = row;
  if (entryPoint === null || idpIssuer === null || idpCerts === null) return null;
  return { entryPoint, idpIssuer, idpCerts };
}

/** A domain an org claims, with the challenge it publishes in DNS (REQ-736). */
export interface OrgDomainRow {
  readonly domain: string;
  readonly challenge: string;
  readonly createdAt: Date;
  readonly verifiedAt: Date | null;
}

/** An org owner and what their own account has for signing in without the provider. */
export interface BreakGlassOwnerRow {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly hasPassword: boolean;
  readonly hasTotp: boolean;
  /** Can sign in while SSO is enforced: also a verified email and not disabled (D-2402). */
  readonly ready: boolean;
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
  | 'no_break_glass'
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
  /** Replaces any OIDC provider and its secret; enforcement carries over. */
  putSaml(
    userId: string,
    orgId: string,
    saml: OrgSamlSettings & { readonly joinRole: SsoJoinRole; readonly mfa: SsoMfa },
  ): Promise<SsoWrite>;
  /** Turning enforcement on also needs a break-glass owner (`no_break_glass`). */
  enforce(userId: string, orgId: string, enforced: boolean): Promise<SsoWrite>;
  /** The org's owners, for its owners and admins; empty for anyone else. */
  breakGlass(userId: string, orgId: string): Promise<BreakGlassOwnerRow[]>;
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
  'no_break_glass',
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
        protocol: string;
        issuer: string | null;
        client_id: string | null;
        saml_entry_point: string | null;
        saml_idp_issuer: string | null;
        saml_idp_certs: string | null;
        join_role: string;
        mfa: string;
        enforced: boolean;
        updated_at: Date;
      }>`SELECT * FROM relay_org_sso(${userId}, ${orgId})`.execute(db);
      const row = res.rows[0];
      if (row === undefined) return null;
      return {
        protocol: ssoProtocol(row.protocol),
        issuer: row.issuer,
        clientId: row.client_id,
        saml: samlColumns(row),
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
    putSaml: (userId, orgId, s) =>
      write(
        sql<{ r: string }>`SELECT relay_put_org_saml(${userId}, ${orgId}, ${s.entryPoint},
          ${s.idpIssuer}, ${s.idpCerts}, ${s.joinRole}, ${s.mfa}) AS r`,
      ),
    enforce: (userId, orgId, enforced) =>
      write(
        sql<{ r: string }>`SELECT relay_enforce_org_sso(${userId}, ${orgId}, ${enforced}) AS r`,
      ),
    async breakGlass(userId, orgId) {
      const res = await sql<{
        user_id: string;
        email: string;
        display_name: string | null;
        has_password: boolean;
        has_totp: boolean;
        ready: boolean;
      }>`SELECT * FROM relay_org_break_glass(${userId}, ${orgId})`.execute(db);
      return res.rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        displayName: r.display_name,
        hasPassword: r.has_password,
        hasTotp: r.has_totp,
        ready: r.ready,
      }));
    },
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
