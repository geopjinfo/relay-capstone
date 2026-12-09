import { z } from 'zod';
import { Timestamp } from './common.js';

/**
 * Sign-up, verification, password reset, account settings and the access policy (v3 T2). The
 * console builds to these before the api routes exist, so the api must answer with exactly these
 * shapes when REQ-720..729 land.
 */

const Email = z.string().trim().toLowerCase().max(254).pipe(z.email());
// argon2 hashes any length; the cap only stops a megabyte password burning CPU (as in LoginRequest).
const NewPassword = z.string().min(12, 'must be at least 12 characters').max(256);
const TotpCode = z.string().regex(/^[0-9]{6}$/, 'must be the 6-digit code');
/** Emailed tokens are 32 random bytes, base64url without padding (REQ-721, REQ-723). */
export const EmailToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const SIGN_IN_PROVIDERS = ['google', 'github'] as const;
export const SignInProvider = z.enum(SIGN_IN_PROVIDERS);
export type SignInProvider = z.infer<typeof SignInProvider>;

/** `GET /auth/options` (REQ-720, REQ-722): what the sign-in and sign-up pages offer. */
export const SignInOptions = z.strictObject({
  tenancy: z.enum(['single', 'multi']),
  local: z.boolean(),
  /** Install-wide OIDC from v2 (REQ-211), kept in both modes (D-V3-18). */
  oidc: z.boolean(),
  providers: z.array(SignInProvider),
  /** False in single mode and when the install made sign-up invite-only. */
  signup: z.boolean(),
  password_reset: z.boolean(),
  /** Site key for the optional Turnstile check (REQ-724); null when the check is off. */
  captcha_site_key: z.string().max(100).nullable(),
  terms_version: z.string().max(40),
});
export type SignInOptions = z.infer<typeof SignInOptions>;

/** `POST /signup` (REQ-720, REQ-727). An invite token joins that org instead of making one (D-V3-7). */
export const SignupRequest = z.strictObject({
  email: Email,
  password: NewPassword,
  display_name: z.string().trim().min(1).max(120),
  accept_terms_version: z.string().min(1).max(40),
  invite_token: z
    .string()
    .regex(/^rly_inv_[A-Za-z0-9_-]{43}$/)
    .optional(),
  captcha_token: z.string().max(2048).optional(),
});
export type SignupRequest = z.infer<typeof SignupRequest>;

/**
 * Sign-up always answers 202 with the same body, whether or not the address already has an
 * account, so the form can't be used to find out who has signed up.
 */
export const SignupAccepted = z.strictObject({ status: z.literal('verification_sent') });
export type SignupAccepted = z.infer<typeof SignupAccepted>;

/** `POST /signup/verify` (REQ-721). */
export const VerifyEmailRequest = z.strictObject({ token: EmailToken });
/** `POST /signup/resend` (REQ-721): answered 202 every time; the throttle is silent. */
export const ResendVerificationRequest = z.strictObject({ email: Email });

/** `POST /auth/reset` (REQ-723): answered 202 every time, for the same reason as sign-up. */
export const PasswordResetRequest = z.strictObject({ email: Email });
/** `POST /auth/reset/confirm` (REQ-723): a reset ends every session but leaves API keys alone. */
export const PasswordResetConfirm = z.strictObject({ token: EmailToken, password: NewPassword });
export type PasswordResetConfirm = z.infer<typeof PasswordResetConfirm>;

/** Why a verify or reset token was refused; the page shows one line for each. */
export const EMAIL_TOKEN_ERRORS = ['token_invalid', 'token_expired', 'token_used'] as const;
export type EmailTokenError = (typeof EMAIL_TOKEN_ERRORS)[number];

export const LinkedIdentity = z.strictObject({
  provider: SignInProvider,
  email: z.string(),
  linked_at: Timestamp,
});

/** `GET /account` (REQ-725, REQ-726). */
export const Account = z.strictObject({
  id: z.string().startsWith('usr_'),
  email: z.string(),
  display_name: z.string().nullable(),
  email_verified: z.boolean(),
  has_password: z.boolean(),
  totp_enabled: z.boolean(),
  /** True when an org rule (D-V3-6) will ask for TOTP before the next team action. */
  totp_required: z.boolean(),
  identities: z.array(LinkedIdentity),
  /** Orgs this user is the only owner of; account deletion waits until each is handed over. */
  sole_owner_of: z.array(z.strictObject({ org_id: z.string(), name: z.string() })),
  created_at: Timestamp,
});
export type Account = z.infer<typeof Account>;

/** `PATCH /account`. */
export const AccountUpdate = z.strictObject({ display_name: z.string().trim().min(1).max(120) });
/** `POST /account/password`: the current password is needed unless the account has none yet. */
export const PasswordChange = z.strictObject({
  current_password: z.string().min(1).max(256).optional(),
  new_password: NewPassword,
});
/** `DELETE /account` (REQ-726): typed email plus a TOTP code when TOTP is on. */
export const AccountDelete = z.strictObject({ confirm_email: Email, code: TotpCode.optional() });
export type AccountDelete = z.infer<typeof AccountDelete>;

export const JOIN_MODES = ['anyone', 'allowed_domains', 'invite_only'] as const;
export const JoinMode = z.enum(JOIN_MODES);
export type JoinMode = z.infer<typeof JoinMode>;

/** A bare registrable domain: lower case, no scheme, no wildcard, no trailing dot. */
export const EmailDomain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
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
    default_role: z.enum(['editor', 'approver', 'viewer']),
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

/** `GET /settings/access` (single) or `GET /orgs/{slug}/access` (multi). */
export const AccessPolicy = z.strictObject({
  mode: JoinMode,
  domains: z.array(z.string()),
  default_role: z.enum(['editor', 'approver', 'viewer']),
  /** Set from env and not editable here when true; the page says so. */
  locked_by_env: z.boolean(),
  sso: z.strictObject({
    provider: z.enum(['none', 'oidc']),
    issuer: z.string().nullable(),
    enforced: z.boolean(),
  }),
  updated_at: Timestamp.nullable(),
});
export type AccessPolicy = z.infer<typeof AccessPolicy>;
