import { z } from 'zod';
import { EmailDomain } from './accounts.js';
import { Timestamp } from './common.js';

/**
 * Per-org SSO in multi mode (REQ-736, D-2213): the org's own OIDC provider or SAML IdP (REQ-737
 * part two, D-2219) and the email domains it has proved with a DNS TXT record. Owners change it;
 * owners and admins read it.
 */

export const SSO_JOIN_ROLES = ['editor', 'approver', 'viewer'] as const;
export const SsoJoinRole = z.enum(SSO_JOIN_ROLES);
export type SsoJoinRole = z.infer<typeof SsoJoinRole>;

/**
 * `amr`: each sign-in must show MFA (an OIDC ID token's `amr`, a SAML assertion's authentication
 * context); `idp`: the provider enforces MFA and doesn't say so.
 */
export const SSO_MFA = ['amr', 'idp'] as const;
export const SsoMfa = z.enum(SSO_MFA);
export type SsoMfa = z.infer<typeof SsoMfa>;

/** The TXT record name and value that prove a domain. */
export const DOMAIN_CHALLENGE_PREFIX = '_relay-challenge.';
export const DOMAIN_CHALLENGE_VALUE_PREFIX = 'relay-domain-verification=';

export const OrgDomain = z.strictObject({
  domain: z.string(),
  verified: z.boolean(),
  verified_at: Timestamp.nullable(),
  /** Publish this TXT record, then ask to verify. */
  txt_name: z.string(),
  txt_value: z.string(),
});
export type OrgDomain = z.infer<typeof OrgDomain>;

/** What an org's SAML IdP needs to know about Relay; shown before the IdP is set up. */
export const OrgSamlServiceProvider = z.strictObject({
  entity_id: z.string(),
  acs_url: z.string(),
});
export type OrgSamlServiceProvider = z.infer<typeof OrgSamlServiceProvider>;

export const OrgSamlIdp = z.strictObject({
  entry_point: z.string(),
  idp_issuer: z.string(),
  /** PEM certificates or public keys; they are public, so they are returned. */
  idp_certs: z.string(),
});
export type OrgSamlIdp = z.infer<typeof OrgSamlIdp>;

/** `GET /orgs/{slug}/sso`: `provider` is `none` until the owner sets one. */
/**
 * An org owner and what their own account has for signing in without the provider (REQ-736,
 * D-2402). `ready` owners keep a password and authenticator sign-in while SSO is enforced, so
 * an outage at the provider can't lock the org out; enforcing needs at least one.
 */
export const BreakGlassOwner = z.strictObject({
  user_id: z.string(),
  email: z.string(),
  display_name: z.string().nullable(),
  has_password: z.boolean(),
  has_totp: z.boolean(),
  /** Also needs a verified email and an account that isn't disabled. */
  ready: z.boolean(),
});
export type BreakGlassOwner = z.infer<typeof BreakGlassOwner>;

export const OrgSso = z.strictObject({
  provider: z.enum(['none', 'oidc', 'saml']),
  /** OIDC only. */
  issuer: z.string().nullable(),
  client_id: z.string().nullable(),
  /** A client secret is stored (it is never returned). */
  secret_set: z.boolean(),
  /** SAML only. */
  saml: OrgSamlIdp.nullable(),
  /** Null when the install has no public URL, which SAML sign-in needs. */
  saml_sp: OrgSamlServiceProvider.nullable(),
  join_role: SsoJoinRole,
  mfa: SsoMfa,
  enforced: z.boolean(),
  /** Every owner of the org, ready ones first. */
  break_glass: z.array(BreakGlassOwner),
  domains: z.array(OrgDomain),
  updated_at: Timestamp.nullable(),
});
export type OrgSso = z.infer<typeof OrgSso>;

// Checked as typed, not as the URL parser normalises it, so the stored value passes the table's check.
const Issuer = z
  .string()
  .max(500)
  .regex(/^https:\/\/[^\s?#]+$/, 'must be an https URL with no query, fragment or spaces')
  .pipe(z.url({ protocol: /^https$/, error: 'must be an https URL' }));

/**
 * `PUT /orgs/{slug}/sso` for an OIDC provider. The secret is write-only: send it on first setup,
 * to rotate it and when moving from SAML; leave it out to keep the stored one.
 */
export const OrgOidcWrite = z.strictObject({
  protocol: z.literal('oidc').optional(),
  issuer: Issuer,
  client_id: z.string().trim().min(1).max(500),
  client_secret: z
    .string()
    .min(1)
    .refine((s) => new TextEncoder().encode(s).length <= 1_000, 'must be at most 1000 bytes')
    .optional(),
  join_role: SsoJoinRole.default('viewer'),
  mfa: SsoMfa.default('amr'),
});
export type OrgOidcWrite = z.infer<typeof OrgOidcWrite>;

/** `PUT /orgs/{slug}/sso` for a SAML IdP; replaces an OIDC provider and drops its secret. */
export const OrgSamlWrite = z.strictObject({
  protocol: z.literal('saml'),
  /** The IdP's single sign-on URL (HTTP-Redirect binding). */
  entry_point: z
    .string()
    .max(2_000)
    .regex(/^https:\/\/[^\s]+$/, 'must be an https URL with no spaces')
    .pipe(z.url({ protocol: /^https$/, error: 'must be an https URL' })),
  /** The IdP's entity ID, as its assertions name their issuer. */
  idp_issuer: z.string().min(1).max(500).regex(/^\S+$/, 'must have no spaces'),
  /** One to four PEM signing certificates or public keys. */
  idp_certs: z.string().min(1).max(20_000),
  join_role: SsoJoinRole.default('viewer'),
  mfa: SsoMfa.default('amr'),
});
export type OrgSamlWrite = z.infer<typeof OrgSamlWrite>;

export const OrgSsoWrite = z.union([OrgOidcWrite, OrgSamlWrite]);
export type OrgSsoWrite = z.infer<typeof OrgSsoWrite>;

/** `PATCH /orgs/{slug}/sso`: turn enforcement on or off. */
export const OrgSsoEnforce = z.strictObject({ enforced: z.boolean() });
export type OrgSsoEnforce = z.infer<typeof OrgSsoEnforce>;

/** `POST /orgs/{slug}/sso/domains`. */
export const OrgDomainCreate = z.strictObject({ domain: EmailDomain });
export type OrgDomainCreate = z.infer<typeof OrgDomainCreate>;

/** `GET /auth/sso/start`: the email whose domain picks the org's provider. */
export const OrgSsoStartQuery = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
});
export type OrgSsoStartQuery = z.infer<typeof OrgSsoStartQuery>;

export const OrgDomainParams = z.strictObject({
  slug: z.string().min(1).max(100),
  domain: z.string().min(1).max(253),
});
export type OrgDomainParams = z.infer<typeof OrgDomainParams>;
