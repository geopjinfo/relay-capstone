import {
  DOMAIN_CHALLENGE_PREFIX,
  DOMAIN_CHALLENGE_VALUE_PREFIX,
  type OrgDomain,
  type OrgDomainCreate,
  type OrgSso,
  type OrgSsoEnforce,
  type OrgSsoWrite,
} from '@relay/contract';
import type {
  OrgDomainRow,
  OrgRepository,
  OrgSsoRepository,
  OrgSsoSecret,
  SsoWrite,
} from '@relay/db';
import { samlCerts, type OrgSamlSp } from '../lib/saml-client.js';
import type { OrgUser } from './org-service.js';
import { fail, ok, type Result } from './result.js';

/** Seals the client secret under the install's KEK; the service never stores it in the clear. */
export interface SsoSecretSealer {
  seal(plaintext: Buffer, aad: string): OrgSsoSecret;
}

/**
 * The TXT records at a name, each joined from its strings, or `unreadable` when DNS gave no
 * answer it trusts (a timeout or a server failure). No such name is an empty list.
 */
export interface TxtResolver {
  txt(name: string): Promise<readonly string[] | 'unreadable'>;
}

export interface OrgSsoService {
  get(user: OrgUser, orgSlug: string): Promise<Result<OrgSso>>;
  put(user: OrgUser, orgSlug: string, body: OrgSsoWrite): Promise<Result<OrgSso>>;
  enforce(user: OrgUser, orgSlug: string, body: OrgSsoEnforce): Promise<Result<OrgSso>>;
  remove(user: OrgUser, orgSlug: string): Promise<Result<null>>;
  addDomain(user: OrgUser, orgSlug: string, body: OrgDomainCreate): Promise<Result<OrgDomain>>;
  verifyDomain(user: OrgUser, orgSlug: string, domain: string): Promise<Result<OrgDomain>>;
  removeDomain(user: OrgUser, orgSlug: string, domain: string): Promise<Result<null>>;
}

const NO_ORG = 'Organization not found';
const OWNERS_READ = 'Only org owners and admins see SSO settings';
const OWNER_ONLY = 'Only the org owner changes SSO';
const NO_DOMAIN = 'Domain not found';
const SINGLE_MODE =
  'Per-org SSO is for multi-tenant installs; this install signs in through its own OIDC settings';
const DOMAIN_TAKEN = 'Another organization has already proved it owns this domain';

/** Bound into the sealed secret, so a ciphertext moved onto another org's row fails to open. */
export const ssoSecretAad = (orgId: string): string => `relay.org_sso.client_secret:${orgId}`;

function domainOut(d: OrgDomainRow): OrgDomain {
  return {
    domain: d.domain,
    verified: d.verifiedAt !== null,
    verified_at: d.verifiedAt?.toISOString() ?? null,
    txt_name: `${DOMAIN_CHALLENGE_PREFIX}${d.domain}`,
    txt_value: `${DOMAIN_CHALLENGE_VALUE_PREFIX}${d.challenge}`,
  };
}

// Every refusal but `done`, worded for the person; `denied` is always the owner rule, since the
// org lookup has already sent everyone else away.
function refused<T>(res: Exclude<SsoWrite, 'done'>): Result<T> {
  switch (res) {
    case 'denied':
      return fail('forbidden', OWNER_ONLY);
    case 'secret_required':
      return fail(
        'invalid_request',
        'Send client_secret the first time you set up an OIDC provider, or when moving from SAML',
      );
    case 'not_configured':
      return fail('invalid_request', 'Set up an SSO provider first');
    case 'no_verified_domain':
      return fail('invalid_request', 'Verify at least one domain before enforcing SSO');
    case 'no_break_glass':
      return fail(
        'invalid_request',
        'Before enforcing SSO, an owner needs a password, an authenticator app and a verified email, so the org can still sign in if the provider fails',
      );
    case 'verified':
      return fail('invalid_request', 'This domain is already verified');
    case 'taken':
      return fail('domain_taken', DOMAIN_TAKEN);
    case 'limit':
      return fail('invalid_request', 'An organization can claim at most 20 domains');
    case 'not_found':
      return fail('not_found', NO_DOMAIN);
  }
}

/**
 * Per-org SSO settings and domain proof (REQ-736 part one, D-2213); multi mode only. The provider
 * is an OIDC one or a SAML IdP (REQ-737 part two, D-2219).
 */
export function createOrgSsoService(deps: {
  readonly orgs: Pick<OrgRepository, 'orgBySlug'>;
  /** Relay's SAML entity ID and ACS URL for this org; null without a public URL. */
  readonly samlSp: (orgId: string) => OrgSamlSp | null;
  readonly multi: () => boolean;
  readonly sso: OrgSsoRepository;
  readonly sealer: SsoSecretSealer;
  readonly dns: TxtResolver;
  readonly newChallenge: () => string;
}): OrgSsoService {
  // The org and the caller's role in it. Plain members are refused here; the database checks
  // owner and admin again on every call.
  async function orgFor(
    user: OrgUser,
    orgSlug: string,
  ): Promise<Result<{ readonly orgId: string; readonly owner: boolean }>> {
    if (!deps.multi()) return fail('forbidden', SINGLE_MODE);
    const org = await deps.orgs.orgBySlug(user.id, orgSlug);
    if (org === null) return fail('not_found', NO_ORG);
    if (org.role === 'member') return fail('forbidden', OWNERS_READ);
    return ok({ orgId: org.orgId, owner: org.role === 'owner' });
  }

  async function view(user: OrgUser, orgId: string): Promise<Result<OrgSso>> {
    const [sso, domains, owners] = await Promise.all([
      deps.sso.sso(user.id, orgId),
      deps.sso.domains(user.id, orgId),
      deps.sso.breakGlass(user.id, orgId),
    ]);
    const sp = deps.samlSp(orgId);
    const saml = sso?.saml ?? null;
    return ok({
      provider: sso?.protocol ?? 'none',
      issuer: sso?.issuer ?? null,
      client_id: sso?.clientId ?? null,
      secret_set: sso?.protocol === 'oidc',
      saml:
        saml === null
          ? null
          : { entry_point: saml.entryPoint, idp_issuer: saml.idpIssuer, idp_certs: saml.idpCerts },
      saml_sp: sp === null ? null : { entity_id: sp.entityId, acs_url: sp.acsUrl.href },
      join_role: sso?.joinRole ?? 'viewer',
      mfa: sso?.mfa ?? 'amr',
      enforced: sso?.enforced ?? false,
      break_glass: [...owners]
        .sort((a, b) => Number(b.ready) - Number(a.ready))
        .map((o) => ({
          user_id: o.userId,
          email: o.email,
          display_name: o.displayName,
          has_password: o.hasPassword,
          has_totp: o.hasTotp,
          ready: o.ready,
        })),
      domains: domains.map(domainOut),
      updated_at: sso?.updatedAt.toISOString() ?? null,
    });
  }

  async function ownerOf(user: OrgUser, orgSlug: string): Promise<Result<string>> {
    const org = await orgFor(user, orgSlug);
    if (!org.ok) return org;
    if (!org.value.owner) return fail('forbidden', OWNER_ONLY);
    return ok(org.value.orgId);
  }

  async function domainRow(
    user: OrgUser,
    orgId: string,
    domain: string,
  ): Promise<OrgDomainRow | null> {
    return (await deps.sso.domains(user.id, orgId)).find((d) => d.domain === domain) ?? null;
  }

  return {
    async get(user, orgSlug) {
      const org = await orgFor(user, orgSlug);
      if (!org.ok) return org;
      return view(user, org.value.orgId);
    },

    async put(user, orgSlug, body) {
      const orgId = await ownerOf(user, orgSlug);
      if (!orgId.ok) return orgId;
      if (body.protocol === 'saml') {
        if (deps.samlSp(orgId.value) === null) {
          return fail('invalid_request', 'SAML sign-in needs RELAY_PUBLIC_URL set on the install');
        }
        const certs = samlCerts(body.idp_certs);
        if (certs.length === 0 || certs.length > 4) {
          return fail(
            'invalid_request',
            'idp_certs must hold one to four PEM certificates or public keys that parse',
          );
        }
        const res = await deps.sso.putSaml(user.id, orgId.value, {
          entryPoint: body.entry_point,
          idpIssuer: body.idp_issuer,
          idpCerts: certs.join('\n'),
          joinRole: body.join_role,
          mfa: body.mfa,
        });
        if (res !== 'done') return refused(res);
        return view(user, orgId.value);
      }
      const secret =
        body.client_secret === undefined
          ? null
          : deps.sealer.seal(Buffer.from(body.client_secret, 'utf8'), ssoSecretAad(orgId.value));
      const res = await deps.sso.putSso(user.id, orgId.value, {
        issuer: body.issuer,
        clientId: body.client_id,
        secret,
        joinRole: body.join_role,
        mfa: body.mfa,
      });
      if (res !== 'done') return refused(res);
      return view(user, orgId.value);
    },

    async enforce(user, orgSlug, body) {
      const orgId = await ownerOf(user, orgSlug);
      if (!orgId.ok) return orgId;
      const res = await deps.sso.enforce(user.id, orgId.value, body.enforced);
      if (res !== 'done') return refused(res);
      return view(user, orgId.value);
    },

    async remove(user, orgSlug) {
      const orgId = await ownerOf(user, orgSlug);
      if (!orgId.ok) return orgId;
      const res = await deps.sso.deleteSso(user.id, orgId.value);
      if (res === 'not_configured') return fail('not_found', 'This organization has no SSO');
      if (res !== 'done') return refused(res);
      return ok(null);
    },

    async addDomain(user, orgSlug, body) {
      const orgId = await ownerOf(user, orgSlug);
      if (!orgId.ok) return orgId;
      const res = await deps.sso.addDomain(user.id, orgId.value, body.domain, deps.newChallenge());
      if (res !== 'done') return refused(res);
      const row = await domainRow(user, orgId.value, body.domain);
      if (row === null) return fail('not_found', NO_DOMAIN);
      return ok(domainOut(row));
    },

    async verifyDomain(user, orgSlug, domain) {
      const orgId = await ownerOf(user, orgSlug);
      if (!orgId.ok) return orgId;
      const row = await domainRow(user, orgId.value, domain);
      if (row === null) return fail('not_found', NO_DOMAIN);
      if (row.verifiedAt !== null) return ok(domainOut(row));
      const name = `${DOMAIN_CHALLENGE_PREFIX}${row.domain}`;
      const expected = `${DOMAIN_CHALLENGE_VALUE_PREFIX}${row.challenge}`;
      const found = await deps.dns.txt(name);
      if (found === 'unreadable') {
        return fail('invalid_request', `DNS didn't answer for ${name}; try again in a few minutes`);
      }
      if (!found.includes(expected)) {
        return fail(
          'invalid_request',
          `No TXT record at ${name} holds the value shown; DNS changes can take a while to appear`,
        );
      }
      const res = await deps.sso.verifyDomain(user.id, orgId.value, domain, row.challenge);
      if (res !== 'done') return refused(res);
      const verified = await domainRow(user, orgId.value, domain);
      if (verified === null) return fail('not_found', NO_DOMAIN);
      return ok(domainOut(verified));
    },

    async removeDomain(user, orgSlug, domain) {
      const orgId = await ownerOf(user, orgSlug);
      if (!orgId.ok) return orgId;
      const res = await deps.sso.removeDomain(user.id, orgId.value, domain);
      if (res !== 'done') return refused(res);
      return ok(null);
    },
  };
}
