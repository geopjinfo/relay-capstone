import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import {
  samlColumns,
  ssoMfa,
  type OrgSamlSettings,
  type OrgSsoSecret,
  type SsoMfa,
} from './org-sso-repository.js';

/**
 * The provider an SSO sign-in goes through: an OIDC one (REQ-736 part two) with its secret still
 * sealed, or a SAML IdP (REQ-737 part two).
 */
export type SsoProviderRow = (
  | {
      readonly protocol: 'oidc';
      readonly issuer: string;
      readonly clientId: string;
      readonly secret: OrgSsoSecret;
    }
  | { readonly protocol: 'saml'; readonly saml: OrgSamlSettings }
) & {
  readonly mfa: SsoMfa;
  /** Password and other sign-ins are refused for the org's verified domains (part three). */
  readonly enforced: boolean;
};

/** `manager`: already an owner or admin of the org. */
export type SsoJoinOutcome = 'member' | 'manager' | 'joined' | 'not_configured' | 'no_workspace';
export type SsoCreateOutcome = 'created' | 'email_taken' | 'not_configured' | 'no_workspace';

/**
 * Sign-in through an org's own provider, before any session or workspace exists. Each write
 * re-checks under its locks that the domain is still verified for the org and the provider set.
 */
export interface OrgSsoSignInRepository {
  /** The org that verified this domain and has a provider. */
  orgForDomain(domain: string): Promise<string | null>;
  provider(orgId: string): Promise<SsoProviderRow | null>;
  /** The org that enforces SSO for this email's domain. */
  enforcedOrgFor(email: string): Promise<string | null>;
  /** Whether this user is a break-glass owner of the org enforcing SSO on `email` (D-2402). */
  breakGlass(userId: string, email: string): Promise<boolean>;
  /** Adds an existing person to the org as a member with the join role, unless already in it. */
  join(userId: string, orgId: string, domain: string): Promise<SsoJoinOutcome>;
  /** Creates an SSO-only person in the org; `email` must be in `domain`. */
  createUser(user: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string | null;
    readonly orgId: string;
    readonly domain: string;
  }): Promise<SsoCreateOutcome>;
}

const JOIN: readonly SsoJoinOutcome[] = [
  'member',
  'manager',
  'joined',
  'not_configured',
  'no_workspace',
];
const CREATE: readonly SsoCreateOutcome[] = [
  'created',
  'email_taken',
  'not_configured',
  'no_workspace',
];

function oneOf<T extends string>(values: readonly T[], value: unknown): T {
  const found = values.find((v) => v === value);
  if (found === undefined) throw new Error(`unexpected SSO sign-in result ${String(value)}`);
  return found;
}

export function createOrgSsoSignInRepository(db: Kysely<Database>): OrgSsoSignInRepository {
  return {
    async orgForDomain(domain) {
      const res = await sql<{
        org_id: string | null;
      }>`SELECT relay_sso_org_for_domain(${domain}) AS org_id`.execute(db);
      return res.rows[0]?.org_id ?? null;
    },

    async provider(orgId) {
      const res = await sql<{
        protocol: string;
        issuer: string | null;
        client_id: string | null;
        client_secret_sealed: Buffer | null;
        client_secret_kek: string | null;
        saml_entry_point: string | null;
        saml_idp_issuer: string | null;
        saml_idp_certs: string | null;
        mfa: string;
        enforced: boolean;
      }>`SELECT * FROM relay_sso_provider(${orgId})`.execute(db);
      const row = res.rows[0];
      if (row === undefined) return null;
      const common = { mfa: ssoMfa(row.mfa), enforced: row.enforced };
      // The table's org_sso_protocol_fields check holds each protocol's columns all set.
      if (row.protocol === 'saml') {
        const saml = samlColumns(row);
        if (saml === null) throw new Error('SAML provider without its settings');
        return { protocol: 'saml', saml, ...common };
      }
      const { issuer, client_id: clientId, client_secret_sealed: sealed } = row;
      const kekId = row.client_secret_kek;
      if (issuer === null || clientId === null || sealed === null || kekId === null) {
        throw new Error('OIDC provider without its settings');
      }
      return { protocol: 'oidc', issuer, clientId, secret: { sealed, kekId }, ...common };
    },

    async enforcedOrgFor(email) {
      const res = await sql<{
        org_id: string | null;
      }>`SELECT relay_sso_enforced_org(${email}) AS org_id`.execute(db);
      return res.rows[0]?.org_id ?? null;
    },

    async breakGlass(userId, email) {
      const res = await sql<{
        ok: boolean | null;
      }>`SELECT relay_sso_break_glass(${userId}, ${email}) AS ok`.execute(db);
      return res.rows[0]?.ok === true;
    },

    async join(userId, orgId, domain) {
      const res = await sql<{
        result: string;
      }>`SELECT relay_sso_join(${userId}, ${orgId}, ${domain}) AS result`.execute(db);
      return oneOf(JOIN, res.rows[0]?.result);
    },

    async createUser(user) {
      const res = await sql<{ result: string }>`SELECT relay_sso_create_user(${user.id}, ${
        user.email
      }, ${user.displayName}, ${user.orgId}, ${user.domain}) AS result`.execute(db);
      return oneOf(CREATE, res.rows[0]?.result);
    },
  };
}
