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
  join_role: SsoJoinRole,
  enforced: z.boolean(),
  domains: z.array(OrgDomain),
  updated_at: Timestamp.nullable(),
});
export type OrgSso = z.infer<typeof OrgSso>;

const Issuer = z
  .url({ protocol: /^https$/, error: 'must be an https URL' })
  .max(500)
  .refine((u) => !u.includes('#') && !u.includes('?'), 'must not carry a query or fragment');

/**
 * `PUT /orgs/{slug}/sso`. The secret is write-only: send it on first setup and to rotate it;
 * leave it out to keep the stored one.
 */
export const OrgSsoWrite = z.strictObject({
  issuer: Issuer,
  client_id: z.string().trim().min(1).max(500),
  client_secret: z.string().min(1).max(1_000).optional(),
  join_role: SsoJoinRole.default('viewer'),
});
export type OrgSsoWrite = z.infer<typeof OrgSsoWrite>;

/** `PATCH /orgs/{slug}/sso`: turn enforcement on or off. */
export const OrgSsoEnforce = z.strictObject({ enforced: z.boolean() });
export type OrgSsoEnforce = z.infer<typeof OrgSsoEnforce>;

/** `POST /orgs/{slug}/sso/domains`. */
export const OrgDomainCreate = z.strictObject({ domain: EmailDomain });
export type OrgDomainCreate = z.infer<typeof OrgDomainCreate>;

export const OrgDomainParams = z.strictObject({
  slug: z.string().min(1).max(100),
  domain: z.string().min(1).max(253),
});
export type OrgDomainParams = z.infer<typeof OrgDomainParams>;
