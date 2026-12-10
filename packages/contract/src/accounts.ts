import { z } from 'zod';
import { Timestamp } from './common.js';
import { InviteToken } from './members.js';
import { EMAIL_TOKEN_PATTERN, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './tenancy-rules.js';

/**
 * Sign-up, verification, password reset, account settings and the access policy (v3, D-2090).
 * The console builds to these before the api routes exist, so the routes must answer with
 * exactly these shapes when they land.
 */

const Email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const NewPassword = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `must be at least ${String(MIN_PASSWORD_LENGTH)} characters`)
  .max(MAX_PASSWORD_LENGTH);
const TotpCode = z.string().regex(/^[0-9]{6}$/, 'must be the 6-digit code');
const UserId = z.string().min(5).max(128).startsWith('usr_');
const OrgId = z.string().min(5).max(64).startsWith('org_');
export const EmailToken = z.string().regex(EMAIL_TOKEN_PATTERN);

export const SIGN_IN_PROVIDERS = ['google', 'github'] as const;
export const SignInProvider = z.enum(SIGN_IN_PROVIDERS);
export type SignInProvider = z.infer<typeof SignInProvider>;

/** `GET /auth/options` (REQ-720): what the sign-in and sign-up pages offer. */
export const SignInOptions = z.strictObject({
  tenancy: z.enum(['single', 'multi']),
  local: z.boolean(),
  /** The install-wide OIDC sign-in from REQ-211, kept in both modes. */
  oidc: z.boolean(),
  providers: z.array(SignInProvider),
  /** False in single mode and when the install made sign-up invite-only (REQ-729). */
  signup: z.boolean(),
  password_reset: z.boolean(),
  /** Site key for an optional bot check on sign-up; null when the check is off. */
  captcha_site_key: z.string().max(100).nullable(),
  terms_version: z.string().min(1).max(40),
});
export type SignInOptions = z.infer<typeof SignInOptions>;

/** `POST /signup` (REQ-720). An invite token joins that org instead of making a personal one. */
export const SignupRequest = z.strictObject({
  email: Email,
  password: NewPassword,
  display_name: z.string().trim().min(1).max(120),
  accept_terms_version: z.string().min(1).max(40),
  invite_token: InviteToken.optional(),
  captcha_token: z.string().max(2048).optional(),
});
export type SignupRequest = z.infer<typeof SignupRequest>;

/**
 * Sign-up always answers 202 with the same body, whether or not the address already has an
 * account, so the form can't be used to find out who has signed up.
 */
export const SignupAccepted = z.strictObject({ status: z.literal('verification_sent') });
export type SignupAccepted = z.infer<typeof SignupAccepted>;

/** `POST /signup/verify` (REQ-721); a refusal is one of the `token_*` error codes. */
export const VerifyEmailRequest = z.strictObject({ token: EmailToken });
/** `POST /signup/resend` (REQ-721): answered 202 every time; the throttle is silent. */
export const ResendVerificationRequest = z.strictObject({ email: Email });

/** `POST /auth/reset` (REQ-723): answered 202 every time, for the same reason as sign-up. */
export const PasswordResetRequest = z.strictObject({ email: Email });
/** `POST /auth/reset/confirm` (REQ-723): a reset ends every session but leaves API keys alone. */
export const PasswordResetConfirm = z.strictObject({ token: EmailToken, password: NewPassword });
export type PasswordResetConfirm = z.infer<typeof PasswordResetConfirm>;

export const LinkedIdentity = z.strictObject({
  provider: SignInProvider,
  email: z.string(),
  linked_at: Timestamp,
});

/** `GET /account` (REQ-726). */
export const Account = z.strictObject({
  id: UserId,
  email: z.string(),
  display_name: z.string().nullable(),
  email_verified: z.boolean(),
  has_password: z.boolean(),
  totp_enabled: z.boolean(),
  /** True when one of the user's orgs will ask for TOTP before its next team action. */
  totp_required: z.boolean(),
  identities: z.array(LinkedIdentity),
  /** Orgs this user is the only owner of; account deletion waits until each is handed over. */
  sole_owner_of: z.array(z.strictObject({ org_id: OrgId, name: z.string() })),
  created_at: Timestamp,
});
export type Account = z.infer<typeof Account>;

/** `PATCH /account`. */
export const AccountUpdate = z.strictObject({ display_name: z.string().trim().min(1).max(120) });
/** `POST /account/password`: the current password is needed unless the account has none yet. */
export const PasswordChange = z
  .strictObject({
    current_password: z.string().min(1).max(MAX_PASSWORD_LENGTH).optional(),
    new_password: NewPassword,
  })
  .refine((p) => p.current_password !== p.new_password, {
    error: 'must differ from the current password',
    path: ['new_password'],
  });
/** `DELETE /account` (REQ-726): the email typed again, plus a TOTP code when TOTP is on. */
export const AccountDelete = z.strictObject({ confirm_email: Email, code: TotpCode.optional() });
export type AccountDelete = z.infer<typeof AccountDelete>;

/** An export id: `exp_` and a UUID, chosen by the api (REQ-726 part three). */
export const ACCOUNT_EXPORT_ID_PATTERN =
  /^exp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const AccountExportId = z.string().regex(ACCOUNT_EXPORT_ID_PATTERN);
/** How long an export can be downloaded, and how often one can be made. */
export const ACCOUNT_EXPORT_TTL_DAYS = 7;
export const ACCOUNT_EXPORT_EVERY_SECONDS = 3600;

/**
 * One of the person's own data exports (REQ-726 part three, D-2407): a JSON file of what Relay
 * holds about them, downloadable with their session until `expires_at`.
 */
export const AccountExport = z.strictObject({
  id: AccountExportId,
  created_at: Timestamp,
  expires_at: Timestamp,
  /** The file's size in bytes. */
  bytes: z.number().int().positive(),
});
export type AccountExport = z.infer<typeof AccountExport>;

/** `POST /account/export`: the export, built, and whether a ready notice was emailed. */
export const AccountExportCreated = AccountExport.extend({ emailed: z.boolean() });
export type AccountExportCreated = z.infer<typeof AccountExportCreated>;

/** `GET /account/exports`: the exports that can still be downloaded, newest first. */
export const AccountExports = z.strictObject({ exports: z.array(AccountExport) });
export type AccountExports = z.infer<typeof AccountExports>;

/**
 * `POST /account/totp` (REQ-725): a new secret for the person's authenticator app, shown once.
 * TOTP stays off until `POST /account/totp/confirm` proves the app shows the same codes; a set-up
 * that isn't confirmed by `expires_at` lapses and starts again.
 */
export const TotpEnrolment = z.strictObject({
  /** RFC 4648 base32 without padding, for typing into the app. */
  secret: z.string().regex(/^[A-Z2-7]+$/),
  /** The same secret as an `otpauth://` link, for a QR code. */
  otpauth_uri: z.string().startsWith('otpauth://totp/'),
  expires_at: Timestamp,
});
export type TotpEnrolment = z.infer<typeof TotpEnrolment>;
/** `POST /account/totp`: the current password, so a stolen session alone can't set TOTP up. */
export const TotpBegin = z.strictObject({ password: z.string().min(1).max(MAX_PASSWORD_LENGTH) });
export type TotpBegin = z.infer<typeof TotpBegin>;
/** `POST /account/totp/confirm` and `DELETE /account/totp`: a current code from the app. */
export const TotpCodeBody = z.strictObject({ code: TotpCode });
export type TotpCodeBody = z.infer<typeof TotpCodeBody>;

export const JOIN_MODES = ['anyone', 'allowed_domains', 'invite_only'] as const;
export const JoinMode = z.enum(JOIN_MODES);
export type JoinMode = z.infer<typeof JoinMode>;
const JoinRole = z.enum(['editor', 'approver', 'viewer']);

/** A bare domain: lower case, no scheme, no wildcard, no trailing dot; punycode TLDs allowed. */
export const EmailDomain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/,
    'must be a domain like example.com',
  );

/**
 * Who may join (REQ-729): the install's in single mode, one org's in multi mode. Matching is on
 * the verified email's domain or the IdP's domain claim, for every sign-in method alike.
 */
export const AccessPolicyWrite = z
  .strictObject({
    mode: JoinMode,
    domains: z.array(EmailDomain).max(50),
    /** Workspace role given to someone who joins through a matching domain (multi mode). */
    default_role: JoinRole,
  })
  .refine((p) => p.mode !== 'allowed_domains' || p.domains.length > 0, {
    error: 'list at least one domain',
    path: ['domains'],
  })
  .refine((p) => new Set(p.domains).size === p.domains.length, {
    error: 'each domain once',
    path: ['domains'],
  });
export type AccessPolicyWrite = z.infer<typeof AccessPolicyWrite>;

/**
 * Where a listed domain stands (REQ-729, D-2400). In multi mode a domain lets people join the org
 * only once the org has proved it in DNS (REQ-736): `unclaimed` has no claim yet (add it under
 * SSO domains), `pending` has a TXT record to publish, `verified` is proved. Single mode trusts
 * the install's admins, so every domain is `not_needed` and has no TXT record.
 */
export const ACCESS_DOMAIN_STATES = ['verified', 'pending', 'unclaimed', 'not_needed'] as const;
export const AccessDomainStatus = z.strictObject({
  domain: z.string(),
  state: z.enum(ACCESS_DOMAIN_STATES),
  /** The TXT record to publish for a `pending` domain; null otherwise. */
  txt_name: z.string().nullable(),
  txt_value: z.string().nullable(),
});
export type AccessDomainStatus = z.infer<typeof AccessDomainStatus>;

/** `GET /settings/access` (single) or `GET /orgs/{slug}/access` (multi) (REQ-729). */
export const AccessPolicy = z.strictObject({
  mode: JoinMode,
  domains: z.array(z.string()),
  /** One entry per listed domain, in the same order. */
  domain_status: z.array(AccessDomainStatus),
  default_role: JoinRole,
  /** Set from env and not editable here when true; the page says so. */
  locked_by_env: z.boolean(),
  sso: z.strictObject({
    provider: z.enum(['none', 'oidc', 'saml']),
    issuer: z.string().nullable(),
    enforced: z.boolean(),
  }),
  updated_at: Timestamp.nullable(),
});
export type AccessPolicy = z.infer<typeof AccessPolicy>;
