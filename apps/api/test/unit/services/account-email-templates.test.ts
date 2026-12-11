import { describe, expect, it } from 'vitest';
import { renderAccountEmail } from '../../../src/services/account-email-templates.js';

const TOKEN = 'A'.repeat(43);
const opts = { publicUrl: 'https://relay.example', product: 'Relay' };

describe('account email templates', () => {
  it('REQ-728: verify, reset and invite each link to their console page with the token', () => {
    const verify = renderAccountEmail(
      { template: 'verify_email', token: TOKEN, displayName: 'Ann' },
      opts,
    );
    expect(verify.subject).toBe('Confirm your email for Relay');
    expect(verify.text).toContain(`https://relay.example/console/#/verify?token=${TOKEN}`);
    expect(verify.text).toContain('Hi Ann,');
    expect(verify.text).toContain('24 hours');
    const reset = renderAccountEmail({ template: 'reset_password', token: TOKEN }, opts);
    expect(reset.text).toContain(`https://relay.example/console/#/reset?token=${TOKEN}`);
    expect(reset.text).toContain('1 hour');
    expect(reset.text).toContain('API keys keep working');
    const invite = renderAccountEmail(
      {
        template: 'invite',
        token: `rly_inv_${TOKEN}`,
        orgName: 'Acme',
        invitedBy: 'Bo',
        role: 'member',
      },
      opts,
    );
    expect(invite.subject).toBe("You're invited to Acme on Relay");
    expect(invite.text).toContain(`https://relay.example/console/#/invite/rly_inv_${TOKEN}`);
    expect(invite.html).toContain(`href="https://relay.example/console/#/invite/rly_inv_${TOKEN}"`);
  });

  it('REQ-728: names are escaped in html and flattened to one line in the subject and text', () => {
    const invite = renderAccountEmail(
      {
        template: 'invite',
        token: TOKEN,
        orgName: 'Evil\r\nBcc: x@y.z <script>',
        invitedBy: '<img src=x onerror=alert(1)>',
        role: 'admin',
      },
      opts,
    );
    expect(invite.subject).not.toMatch(/[\r\n]/);
    expect(invite.subject).toBe("You're invited to Evil Bcc: x@y.z <script> on Relay");
    expect(invite.html).not.toContain('<script>');
    expect(invite.html).not.toContain('<img');
    expect(invite.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(invite.text.split('\n\n')[0]).not.toMatch(/\r|\n/);
  });

  it('REQ-728: only a minted token and an https public URL make a link', () => {
    expect(() =>
      renderAccountEmail({ template: 'reset_password', token: 'x"><a href=evil' }, opts),
    ).toThrow(/minted token/);
    expect(() =>
      renderAccountEmail(
        { template: 'reset_password', token: TOKEN },
        { publicUrl: 'http://relay.example', product: 'Relay' },
      ),
    ).toThrow(/https/);
    expect(
      renderAccountEmail(
        { template: 'reset_password', token: TOKEN },
        { publicUrl: 'http://localhost:3000/', product: 'Relay' },
      ).text,
    ).toContain(`http://localhost:3000/console/#/reset?token=${TOKEN}`);
  });

  it('REQ-728: every email says what to do if it was not expected', () => {
    for (const e of [
      { template: 'verify_email', token: TOKEN, displayName: null },
      { template: 'reset_password', token: TOKEN },
      { template: 'invite', token: TOKEN, orgName: 'A', invitedBy: 'B', role: 'viewer' },
    ] as const) {
      const r = renderAccountEmail(e, opts);
      expect(r.text).toMatch(/ignore/i);
      expect(r.html).toMatch(/^<!doctype html>/);
    }
  });

  it('REQ-726: the data export notice links to the account page by export id and names the last day', () => {
    const id = 'exp_0f8fad5b-d9cb-469f-a165-70867728950e';
    const mail = renderAccountEmail(
      { template: 'data_export', exportId: id, expiresAt: new Date('2026-12-17T10:00:00Z') },
      opts,
    );
    expect(mail.subject).toBe('Your Relay data export is ready');
    expect(mail.text).toContain(`https://relay.example/console/#/settings/account?export=${id}`);
    expect(mail.text).toContain('until 2026-12-17 (UTC)');
    expect(mail.html).toContain('Download export');
    expect(() =>
      renderAccountEmail(
        { template: 'data_export', exportId: 'exp_../../x', expiresAt: new Date() },
        opts,
      ),
    ).toThrow(/not a minted id/);
  });
});
