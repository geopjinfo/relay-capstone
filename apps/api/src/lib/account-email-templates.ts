import { ACCOUNT_EXPORT_ID_PATTERN } from '@relay/contract';

/**
 * Verify, reset and invite emails (REQ-728 part two, D-2058). Plain text first, with a small
 * HTML version beside it; every value is escaped for HTML, and nothing a person typed reaches
 * the subject except an org name, which is flattened to one line.
 */
export type AccountEmail =
  | {
      readonly template: 'verify_email';
      readonly token: string;
      readonly displayName: string | null;
    }
  | { readonly template: 'reset_password'; readonly token: string }
  | {
      readonly template: 'invite';
      readonly token: string;
      readonly orgName: string;
      /** The inviter's display name, never their email (contract `OrgInvite.invited_by`). */
      readonly invitedBy: string;
      readonly role: string;
    }
  | {
      /** An export of the person's data is ready (REQ-726 part three); the link needs a session. */
      readonly template: 'data_export';
      readonly exportId: string;
      readonly expiresAt: Date;
    };

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface RenderOptions {
  /** RELAY_PUBLIC_URL, without a trailing slash. */
  readonly publicUrl: string;
  /** The product name in the subject and greeting, such as "Relay". */
  readonly product: string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const html = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
// One line, no control characters, so a name can't add a header or fake a second paragraph.
// eslint-disable-next-line no-control-regex -- control characters are what this removes
const CONTROLS = /[\u0000-\u001f\u007f\u2028\u2029]+/g;
const line = (s: string, max: number): string => s.replace(CONTROLS, ' ').trim().slice(0, max);
// A token is base64url plus an optional `rly_inv_`; anything else never makes it into a link.
const TOKEN = /^(?:rly_inv_)?[A-Za-z0-9_-]{43}$/;

function consoleUrl(opts: RenderOptions, route: string): string {
  const base = new URL(opts.publicUrl);
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1')
    throw new Error('account email links need an https RELAY_PUBLIC_URL');
  return `${opts.publicUrl.replace(/\/+$/, '')}/console/#/${route}`;
}

function link(opts: RenderOptions, path: string, token: string): string {
  if (!TOKEN.test(token)) throw new Error('account email token is not a minted token');
  return consoleUrl(opts, path.replace('{token}', token));
}

function wrap(paragraphs: readonly string[], url: string, button: string): string {
  const body = paragraphs.map((p) => `<p>${html(p)}</p>`).join('\n');
  return [
    '<!doctype html>',
    '<html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1a1a1a">',
    body,
    `<p><a href="${html(url)}" style="display:inline-block;padding:10px 16px;background:#1f4fd1;color:#fff;border-radius:6px;text-decoration:none">${html(button)}</a></p>`,
    `<p style="font-size:13px;color:#555">Or paste this link into your browser: ${html(url)}</p>`,
    '</body></html>',
  ].join('\n');
}

export function renderAccountEmail(email: AccountEmail, opts: RenderOptions): RenderedEmail {
  const product = line(opts.product, 60);
  switch (email.template) {
    case 'verify_email': {
      const url = link(opts, 'verify?token={token}', email.token);
      const name = email.displayName === null ? '' : line(email.displayName, 120);
      const lines = [
        name === '' ? 'Hi,' : `Hi ${name},`,
        `Confirm your email address to finish setting up your ${product} account. The link works once and expires in 24 hours.`,
        "If you didn't sign up, ignore this email and no account will be activated.",
      ];
      return {
        subject: `Confirm your email for ${product}`,
        text: `${lines.join('\n\n')}\n\n${url}\n`,
        html: wrap(lines, url, 'Confirm email'),
      };
    }
    case 'reset_password': {
      const url = link(opts, 'reset?token={token}', email.token);
      const lines = [
        `Someone asked to reset the password for your ${product} account.`,
        'The link works once and expires in 1 hour. Resetting signs you out everywhere; your API keys keep working.',
        "If it wasn't you, ignore this email: your password stays as it is.",
      ];
      return {
        subject: `Reset your ${product} password`,
        text: `${lines.join('\n\n')}\n\n${url}\n`,
        html: wrap(lines, url, 'Reset password'),
      };
    }
    case 'invite': {
      const url = link(opts, 'invite/{token}', email.token);
      const org = line(email.orgName, 80);
      const lines = [
        `${line(email.invitedBy, 120)} invited you to join ${org} on ${product} as ${line(email.role, 40)}.`,
        'The invitation expires in 7 days. You can accept with an existing account or create one.',
        "If you weren't expecting this, ignore it and nothing changes.",
      ];
      return {
        subject: `You're invited to ${org} on ${product}`,
        text: `${lines.join('\n\n')}\n\n${url}\n`,
        html: wrap(lines, url, 'Accept invitation'),
      };
    }
    case 'data_export': {
      if (!ACCOUNT_EXPORT_ID_PATTERN.test(email.exportId))
        throw new Error('account email export id is not a minted id');
      const url = consoleUrl(opts, `settings/account?export=${email.exportId}`);
      const until = email.expiresAt.toISOString().slice(0, 10);
      const lines = [
        `The export of your ${product} account data is ready.`,
        `Sign in to download it. It can be downloaded until ${until} (UTC), then it is deleted.`,
        "If you didn't ask for it, change your password: someone signed in as you asked for it.",
      ];
      return {
        subject: `Your ${product} data export is ready`,
        text: `${lines.join('\n\n')}\n\n${url}\n`,
        html: wrap(lines, url, 'Download export'),
      };
    }
  }
}
