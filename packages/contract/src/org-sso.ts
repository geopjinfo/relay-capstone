import { z } from 'zod';
import { EmailDomain } from './accounts.js';
import { Timestamp } from './common.js';

/**
 * Per-org SSO in multi mode (REQ-736, D-2213): the org's own OIDC provider and the email domains
 * it has proved with a DNS TXT record. Owners change it; owners and admins read it.
 */

export const SSO_JOIN_ROLES = ['editor', 'approver', 'viewer'] as const;
export const SsoJoinRole = z.enum(SSO_JOIN_ROLES);
export type SsoJoinRole = z.infer<typeof SsoJoinRole>;

/** `amr`: the provider's ID tokens must show MFA; `idp`: it enforces MFA and doesn't say so. */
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

/** `GET /orgs/{slug}/sso`: `provider` is `none` until the owner sets one. */
export const OrgSso = z.strictObject({
  provider: z.enum(['none', 'oidc']),
  issuer: z.string().nullable(),
  client_id: z.string().nullable(),
  /** A client secret is stored (it is never returned). */
  secret_set: z.boolean(),
  join_role: SsoJoinRole,
  mfa: SsoMfa,
  enforced: z.boolean(),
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
 * `PUT /orgs/{slug}/sso`. The secret is write-only: send it on first setup and to rotate it;
 * leave it out to keep the stored one.
 */
export const OrgSsoWrite = z.strictObject({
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
