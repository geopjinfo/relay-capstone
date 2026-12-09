import { describe, expect, it } from 'vitest';
import {
  AccessPolicyWrite,
  AccountDelete,
  EmailDomain,
  PasswordResetConfirm,
  SignupRequest,
} from '../../src/accounts.js';
import {
  MyOrgs,
  OrgInviteCreate,
  OrgMemberUpdate,
  OrgUsage,
  Slug,
  slugify,
  usageLevel,
} from '../../src/orgs.js';

const TOKEN = 'a'.repeat(43);

describe('v3 account contract', () => {
  it('REQ-720: sign-up normalises the email, needs a 12+ character password and the terms version', () => {
    const ok = SignupRequest.parse({
      email: '  Ada@Example.COM ',
      password: 'correct horse battery',
      display_name: 'Ada',
      accept_terms_version: '2026-12-01',
    });
    expect(ok.email).toBe('ada@example.com');
    expect(SignupRequest.safeParse({ ...ok, password: 'short' }).success).toBe(false);
    expect(SignupRequest.safeParse({ ...ok, accept_terms_version: '' }).success).toBe(false);
    expect(SignupRequest.safeParse({ ...ok, role: 'owner' }).success).toBe(false);
  });

  it('REQ-720: a sign-up from an invite carries the rly_inv_ token and nothing else shaped like one', () => {
    const base = {
      email: 'a@b.co',
      password: 'x'.repeat(12),
      display_name: 'A',
      accept_terms_version: 'v1',
    };
    expect(SignupRequest.safeParse({ ...base, invite_token: `rly_inv_${TOKEN}` }).success).toBe(
      true,
    );
    expect(SignupRequest.safeParse({ ...base, invite_token: TOKEN }).success).toBe(false);
  });

  it('REQ-723: a reset confirm takes a 43-character token and a new password', () => {
    expect(PasswordResetConfirm.safeParse({ token: TOKEN, password: 'x'.repeat(12) }).success).toBe(
      true,
    );
    expect(
      PasswordResetConfirm.safeParse({ token: `${TOKEN}=`, password: 'x'.repeat(12) }).success,
    ).toBe(false);
  });

  it('REQ-726: deleting an account repeats the email and takes an optional 6-digit code', () => {
    expect(AccountDelete.safeParse({ confirm_email: 'A@b.co', code: '123456' }).success).toBe(true);
    expect(AccountDelete.safeParse({ confirm_email: 'a@b.co', code: '12345' }).success).toBe(false);
  });

  it('REQ-729: allowed domains needs at least one bare domain, each once', () => {
    const base = { default_role: 'viewer' } as const;
    expect(AccessPolicyWrite.safeParse({ ...base, mode: 'invite_only', domains: [] }).success).toBe(
      true,
    );
    expect(
      AccessPolicyWrite.safeParse({ ...base, mode: 'allowed_domains', domains: [] }).success,
    ).toBe(false);
    expect(
      AccessPolicyWrite.safeParse({ ...base, mode: 'allowed_domains', domains: ['a.com', 'A.com'] })
        .success,
    ).toBe(false);
    expect(
      AccessPolicyWrite.safeParse({ ...base, mode: 'anyone', domains: [], default_role: 'admin' })
        .success,
    ).toBe(false);
  });

  it('REQ-729: a domain is lower-cased and refuses schemes, wildcards and emails', () => {
    expect(EmailDomain.parse(' Example.CO.uk ')).toBe('example.co.uk');
    for (const bad of ['https://a.com', '*.a.com', 'a@b.com', 'localhost', 'a.com.', '-a.com']) {
      expect(EmailDomain.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('v3 org contract', () => {
  it('REQ-730: a slug is 3-40 lower-case letters, digits or single hyphens and not reserved', () => {
    for (const ok of ['acme', 'acme-eu-2', 'a1b'])
      expect(Slug.safeParse(ok).success, ok).toBe(true);
    for (const bad of [
      'ab',
      'Acme',
      '-acme',
      'acme-',
      'ac--me',
      'a'.repeat(41),
      'settings',
      'signup',
    ]) {
      expect(Slug.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('REQ-730: slugify suggests a valid slug from a name', () => {
    expect(slugify('  Acmé Corp — EU!  ')).toBe('acme-corp-eu');
    expect(Slug.safeParse(slugify(`${'x'.repeat(39)} y`)).success).toBe(true);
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

  it('REQ-732: an invite can never grant owner and names each workspace once', () => {
    const base = { email: 'b@c.io', workspaces: [] };
    expect(OrgInviteCreate.safeParse({ ...base, org_role: 'member' }).success).toBe(true);
    expect(OrgInviteCreate.safeParse({ ...base, org_role: 'owner' }).success).toBe(false);
    const twice = [
      { workspace_id: 'ws_1', role: 'viewer' },
      { workspace_id: 'ws_1', role: 'editor' },
    ];
    expect(
      OrgInviteCreate.safeParse({ ...base, org_role: 'member', workspaces: twice }).success,
    ).toBe(false);
  });

  it('REQ-733: a role change cannot make someone owner; that takes a transfer', () => {
    expect(OrgMemberUpdate.safeParse({ org_role: 'admin' }).success).toBe(true);
    expect(OrgMemberUpdate.safeParse({ org_role: 'owner' }).success).toBe(false);
  });

  it('REQ-755: usage warns at 80%, stops at 100%, and no limit is always ok', () => {
    expect(usageLevel(79, 100)).toBe('ok');
    expect(usageLevel(80, 100)).toBe('warning');
    expect(usageLevel(100, 100)).toBe('over');
    expect(usageLevel(10 ** 9, null)).toBe('ok');
    expect(
      OrgUsage.safeParse({
        plan: 'free',
        period_start: '2026-12-01T00:00:00Z',
        period_end: '2027-01-01T00:00:00Z',
        counted_at: '2026-12-09T22:00:00Z',
        lines: [{ metric: 'runs', used: 5, limit: null, by_workspace: [] }],
      }).success,
    ).toBe(true);
  });
});
