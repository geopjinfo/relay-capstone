import { describe, expect, it } from 'vitest';
import { SlugCheckQuery } from '../../src/index.js';
import {
  AccessPolicy,
  AccessPolicyWrite,
  Account,
  AccountDelete,
  EmailDomain,
  PasswordChange,
  PasswordResetConfirm,
  PasswordResetRequest,
  ResendVerificationRequest,
  SignInOptions,
  SignupAccepted,
  SignupRequest,
  VerifyEmailRequest,
} from '../../src/accounts.js';
import { ErrorBody, PRODUCTION_ONLY_ERROR_CODES } from '../../src/errors.js';
import {
  InvitePreview,
  MyOrgs,
  OrgInviteCreate,
  OrgMembers,
  OrgMemberUpdate,
  OrgUpdate,
  OrgUsage,
  OwnershipTransfer,
  Slug,
} from '../../src/orgs.js';
import {
  EMAIL_TOKEN_ERRORS,
  isSlug,
  localSlugProblem,
  slugify,
  usageLevel,
} from '../../src/tenancy-rules.js';

const TOKEN = 'a'.repeat(43);
const AT = '2026-12-09T22:00:00Z';
const SIGNUP = {
  email: 'a@b.co',
  password: 'x'.repeat(12),
  display_name: 'A',
  accept_terms_version: 'v1',
};

describe('v3 sign-up contract (REQ-720)', () => {
  it('REQ-720: sign-up normalises the email, needs a 12+ character password and the terms version', () => {
    const ok = SignupRequest.parse({ ...SIGNUP, email: '  Ada@Example.COM ' });
    expect(ok.email).toBe('ada@example.com');
    expect(SignupRequest.safeParse({ ...ok, password: 'short' }).success).toBe(false);
    expect(SignupRequest.safeParse({ ...ok, accept_terms_version: '' }).success).toBe(false);
    expect(SignupRequest.safeParse({ ...ok, role: 'owner' }).success).toBe(false);
  });

  it('REQ-720: a sign-up from an invite carries the rly_inv_ token and nothing else shaped like one', () => {
    const invite = `rly_inv_${TOKEN}`;
    expect(SignupRequest.safeParse({ ...SIGNUP, invite_token: invite }).success).toBe(true);
    expect(SignupRequest.safeParse({ ...SIGNUP, invite_token: TOKEN }).success).toBe(false);
  });

  it('REQ-720: sign-up answers one fixed body, and the options say what the pages offer', () => {
    const sent = { status: 'verification_sent' };
    expect(SignupAccepted.parse(sent)).toEqual(sent);
    expect(SignupAccepted.safeParse({ ...sent, existing: true }).success).toBe(false);
    const options = {
      tenancy: 'multi',
      local: true,
      oidc: false,
      providers: ['google', 'github'],
      signup: true,
      password_reset: true,
      captcha_site_key: null,
      terms_version: '2026-12-01',
    };
    expect(SignInOptions.safeParse(options).success).toBe(true);
    expect(SignInOptions.safeParse({ ...options, providers: ['facebook'] }).success).toBe(false);
    expect(SignInOptions.safeParse({ ...options, terms_version: '' }).success).toBe(false);
  });
});

describe('v3 email links (REQ-721, REQ-723)', () => {
  it('REQ-721: verify takes a 43-character token and resend an email', () => {
    expect(VerifyEmailRequest.safeParse({ token: TOKEN }).success).toBe(true);
    expect(VerifyEmailRequest.safeParse({ token: TOKEN.slice(1) }).success).toBe(false);
    expect(ResendVerificationRequest.parse({ email: 'A@b.co' })).toEqual({ email: 'a@b.co' });
  });

  it('REQ-721: each refused link reason is an api error code that only production sends', () => {
    for (const code of EMAIL_TOKEN_ERRORS) {
      expect(ErrorBody.safeParse({ error: { code, message: 'no' } }).success, code).toBe(true);
      expect(PRODUCTION_ONLY_ERROR_CODES).toContain(code);
    }
  });

  it('REQ-723: a reset asks with an email and confirms with a 43-character token and a new password', () => {
    const password = 'x'.repeat(12);
    expect(PasswordResetRequest.safeParse({ email: 'nobody@example.com' }).success).toBe(true);
    expect(PasswordResetConfirm.safeParse({ token: TOKEN, password }).success).toBe(true);
    expect(PasswordResetConfirm.safeParse({ token: `${TOKEN}=`, password }).success).toBe(false);
    expect(PasswordResetConfirm.safeParse({ token: TOKEN, password: 'short' }).success).toBe(false);
  });
});

describe('v3 account contract (REQ-726)', () => {
  it('REQ-726: the account read lists identities, TOTP state and the orgs it solely owns', () => {
    const account = {
      id: 'usr_1',
      email: 'ada@example.com',
      display_name: 'Ada',
      email_verified: true,
      has_password: true,
      totp_enabled: false,
      totp_required: true,
      identities: [{ provider: 'github', email: 'ada@example.com', linked_at: AT }],
      sole_owner_of: [{ org_id: 'org_1', name: 'Acme' }],
      created_at: AT,
    };
    expect(Account.safeParse(account).success).toBe(true);
    expect(Account.safeParse({ ...account, id: 'ada' }).success).toBe(false);
  });

  it('REQ-726: deleting an account repeats the email and takes an optional 6-digit code', () => {
    expect(AccountDelete.safeParse({ confirm_email: 'A@b.co', code: '123456' }).success).toBe(true);
    expect(AccountDelete.safeParse({ confirm_email: 'a@b.co', code: '12345' }).success).toBe(false);
  });

  it('REQ-726: a new password must differ from the current one', () => {
    const same = 'x'.repeat(12);
    const change = { current_password: same, new_password: same };
    expect(PasswordChange.safeParse(change).success).toBe(false);
    expect(PasswordChange.safeParse({ new_password: same }).success).toBe(true);
  });
});

describe('v3 access policy contract (REQ-729)', () => {
  it('REQ-729: allowed domains needs at least one bare domain, each once', () => {
    const write = (mode: string, domains: string[], role = 'viewer') =>
      AccessPolicyWrite.safeParse({ mode, domains, default_role: role }).success;
    expect(write('invite_only', [])).toBe(true);
    expect(write('allowed_domains', [])).toBe(false);
    expect(write('allowed_domains', ['a.com', 'A.com'])).toBe(false);
    expect(write('anyone', [], 'admin')).toBe(false);
  });

  it('REQ-729: a domain is lower-cased, takes punycode, and refuses schemes, wildcards and emails', () => {
    expect(EmailDomain.parse(' Example.CO.uk ')).toBe('example.co.uk');
    expect(EmailDomain.safeParse('xn--e1afmkfd.xn--p1ai').success).toBe(true);
    for (const bad of ['https://a.com', '*.a.com', 'a@b.com', 'localhost', 'a.com.', '-a.com']) {
      expect(EmailDomain.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('REQ-729: the read says when env pins the policy and what SSO is set', () => {
    const policy = {
      mode: 'allowed_domains',
      domains: ['acme.io'],
      domain_status: [{ domain: 'acme.io', state: 'not_needed', txt_name: null, txt_value: null }],
      default_role: 'viewer',
      locked_by_env: true,
      sso: { provider: 'oidc', issuer: 'https://id.acme.io', enforced: false },
      updated_at: null,
    };
    expect(AccessPolicy.safeParse(policy).success).toBe(true);
    expect(AccessPolicy.safeParse({ ...policy, sso: { provider: 'saml' } }).success).toBe(false);
  });
});

describe('v3 org contract', () => {
  it('REQ-730: a slug is 3-40 lower-case letters, digits or single hyphens and not reserved', () => {
    for (const ok of ['acme', 'acme-eu-2', 'a1b'])
      expect(Slug.safeParse(ok).success, ok).toBe(true);
    const bad = ['ab', 'Acme', '-acme', 'acme-', 'ac--me', 'a'.repeat(41), 'settings', 'orgs'];
    for (const slug of bad) {
      expect(Slug.safeParse(slug).success, slug).toBe(false);
      expect(isSlug(slug), slug).toBe(false);
    }
    expect(localSlugProblem('orgs')).toBe('reserved');
    expect(localSlugProblem('A b')).toBe('invalid');
    expect(localSlugProblem('acme')).toBeNull();
  });

  it('REQ-730: slugify suggests a valid slug, or null when the name gives none', () => {
    expect(slugify('  Acmé Corp — EU!  ')).toBe('acme-corp-eu');
    for (const name of [`${'x'.repeat(39)} y`, 'Acme', 'A-B-C']) {
      const slug = slugify(name);
      expect(slug === null || Slug.safeParse(slug).success, name).toBe(true);
    }
    for (const none of ['AB', 'Settings', '日本', '']) expect(slugify(none), none).toBeNull();
  });

  it('REQ-730: a rename must change something, and archive is not a field', () => {
    expect(OrgUpdate.safeParse({}).success).toBe(false);
    expect(OrgUpdate.safeParse({ name: 'Acme EU' }).success).toBe(true);
    expect(OrgUpdate.safeParse({ archived: true }).success).toBe(false);
  });

  it('REQ-734: the org update accepts personal false only', () => {
    expect(OrgUpdate.safeParse({ personal: false }).success).toBe(true);
    expect(OrgUpdate.safeParse({ name: 'Acme EU', personal: false }).success).toBe(true);
    expect(OrgUpdate.safeParse({ personal: true }).success).toBe(false);
  });

  it('REQ-731: the switcher lists orgs with their workspaces and the last used pair', () => {
    const parsed = MyOrgs.parse({
      orgs: [
        {
          id: 'org_1',
          slug: 'acme',
          name: 'Acme',
          role: 'owner',
          personal: false,
          workspaces: [{ id: 'ws_1', slug: 'prod', name: 'Prod', role: 'owner', archived: false }],
        },
      ],
      last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
      can_create_org: true,
    });
    expect(parsed.orgs[0]?.workspaces).toHaveLength(1);
  });

  it('REQ-732: an invite can never grant owner, names each workspace once and caps id length', () => {
    const invite = (org_role: string, workspaces: unknown[] = []) =>
      OrgInviteCreate.safeParse({ email: 'b@c.io', org_role, workspaces }).success;
    expect(invite('member')).toBe(true);
    expect(invite('owner')).toBe(false);
    const twice = [
      { workspace_id: 'ws_1', role: 'viewer' },
      { workspace_id: 'ws_1', role: 'editor' },
    ];
    expect(invite('member', twice)).toBe(false);
    expect(invite('member', [{ workspace_id: `ws_${'x'.repeat(70)}`, role: 'viewer' }])).toBe(
      false,
    );
  });

  it('REQ-732: the invite preview names org, inviter and roles, and not whether an account exists', () => {
    const preview = {
      org_name: 'Acme',
      invited_by: 'Ada',
      email: 'grace@acme.io',
      org_role: 'member',
      workspaces: [{ name: 'Prod', role: 'editor' }],
      expires_at: AT,
    };
    expect(InvitePreview.safeParse(preview).success).toBe(true);
    expect(InvitePreview.safeParse({ ...preview, account_exists: true }).success).toBe(false);
  });

  it('REQ-733: a role change cannot make someone owner or be empty; that takes a transfer', () => {
    expect(OrgMemberUpdate.safeParse({ org_role: 'admin' }).success).toBe(true);
    expect(OrgMemberUpdate.safeParse({ org_role: 'owner' }).success).toBe(false);
    expect(OrgMemberUpdate.safeParse({}).success).toBe(false);
    expect(OwnershipTransfer.safeParse({ user_id: 'usr_2' }).success).toBe(true);
    expect(OwnershipTransfer.safeParse({ user_id: `usr_${'x'.repeat(130)}` }).success).toBe(false);
  });

  it('REQ-733: the members list carries each member and the pending invites', () => {
    const members = OrgMembers.parse({
      current_user_id: 'usr_1',
      members: [
        {
          user_id: 'usr_1',
          email: 'ada@acme.io',
          display_name: null,
          org_role: 'owner',
          workspaces: [{ workspace_id: 'ws_1', role: 'owner' }],
          totp_enabled: true,
          joined_at: AT,
        },
      ],
      invites: [
        {
          id: 'inv_1',
          email: 'grace@acme.io',
          org_role: 'member',
          workspaces: [],
          invited_by: 'Ada',
          expires_at: AT,
          created_at: AT,
        },
      ],
    });
    expect(members.invites).toHaveLength(1);
  });

  it('REQ-755: usage warns at 80%, stops at 100%, and no limit is always ok', () => {
    expect(usageLevel(79, 100)).toBe('ok');
    expect(usageLevel(80, 100)).toBe('warning');
    expect(usageLevel(100, 100)).toBe('over');
    expect(usageLevel(10 ** 9, null)).toBe('ok');
    expect(usageLevel(0, 0)).toBe('over');
    expect(usageLevel(-5, 100)).toBe('ok');
    const usage = {
      plan: 'free',
      period_start: '2026-12-01T00:00:00Z',
      period_end: '2027-01-01T00:00:00Z',
      counted_at: AT,
      lines: [{ metric: 'ai_spend_micros', used: 5, limit: null, by_workspace: [] }],
    };
    expect(OrgUsage.safeParse(usage).success).toBe(true);
  });

  it('REQ-755: counted_at is null when no rollup has counted the org, and never missing', () => {
    const usage = {
      plan: 'unlimited',
      period_start: '2026-12-01T00:00:00Z',
      period_end: '2027-01-01T00:00:00Z',
      counted_at: null,
      lines: [{ metric: 'storage_bytes', used: 0, limit: null, by_workspace: [] }],
    };
    expect(OrgUsage.safeParse(usage).success).toBe(true);
    expect(OrgUsage.safeParse({ ...usage, counted_at: undefined }).success).toBe(false);
  });
});

describe('v3 slug check query (REQ-730)', () => {
  it('REQ-730: a workspace slug check names its org; an org check needs none and any slug text passes', () => {
    expect(SlugCheckQuery.safeParse({ kind: 'org', slug: 'Not A Slug' }).success).toBe(true);
    expect(SlugCheckQuery.safeParse({ kind: 'workspace', slug: 'ops', org: 'acme' }).success).toBe(
      true,
    );
    expect(SlugCheckQuery.safeParse({ kind: 'workspace', slug: 'ops' }).success).toBe(false);
    expect(SlugCheckQuery.safeParse({ kind: 'team', slug: 'ops' }).success).toBe(false);
    expect(SlugCheckQuery.safeParse({ kind: 'org', slug: 'x'.repeat(101) }).success).toBe(false);
  });
});
