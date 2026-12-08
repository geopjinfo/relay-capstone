import {
  INBOUND_EMAIL_FIELD_CHARS,
  INBOUND_EMAIL_LIST_MAX,
  INBOUND_EMAIL_PART_CHARS,
  type InboundEmail,
  type PostmarkInbound,
} from '@relay/contract';

interface Cut {
  truncated: boolean;
}

/**
 * The value with NULs removed (Postgres text can't hold one, and the post isn't refused for
 * one, since Postmark would retry it for hours) and cut to `max` characters, never mid
 * surrogate pair.
 */
function capped(value: string | undefined, max: number, cut: Cut): string {
  const text = (value ?? '').replaceAll('\u0000', '');
  if (text.length <= max) return text;
  cut.truncated = true;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

function listed<T, U>(items: readonly T[] | undefined, map: (item: T) => U, cut: Cut): U[] {
  const all = items ?? [];
  if (all.length > INBOUND_EMAIL_LIST_MAX) cut.truncated = true;
  return all.slice(0, INBOUND_EMAIL_LIST_MAX).map(map);
}

/**
 * Postmark's inbound post as a run's `trigger.body` (REQ-468, D-1498). Attachments keep their
 * name, type and size; their content is dropped, so a run never carries the files. Every string
 * is capped (the three body parts at 64 Ki characters, the rest at 1 Ki) and lists at 100
 * entries, so the result has a fixed upper bound whatever the post holds; `truncated` says when
 * anything was cut.
 */
export function fromPostmark(p: PostmarkInbound): InboundEmail {
  const cut: Cut = { truncated: false };
  const field = (v: string | undefined) => capped(v, INBOUND_EMAIL_FIELD_CHARS, cut);
  const part = (v: string | undefined) => capped(v, INBOUND_EMAIL_PART_CHARS, cut);
  const address = (a: { Email?: string | undefined; Name?: string | undefined }) => ({
    address: field(a.Email),
    name: field(a.Name),
  });
  return {
    provider: 'postmark',
    message_id: field(p.MessageID),
    date: field(p.Date),
    subject: field(p.Subject),
    from:
      p.FromFull === undefined
        ? { address: field(p.From), name: field(p.FromName) }
        : address(p.FromFull),
    to: listed(p.ToFull, address, cut),
    cc: listed(p.CcFull, address, cut),
    reply_to: field(p.ReplyTo),
    original_recipient: field(p.OriginalRecipient),
    mailbox_hash: field(p.MailboxHash),
    text: part(p.TextBody),
    html: part(p.HtmlBody),
    stripped_reply: part(p.StrippedTextReply),
    attachments: listed(
      p.Attachments,
      (a) => ({
        name: field(a.Name),
        content_type: field(a.ContentType),
        size:
          a.ContentLength !== undefined &&
          Number.isSafeInteger(a.ContentLength) &&
          a.ContentLength >= 0
            ? a.ContentLength
            : 0,
      }),
      cut,
    ),
    truncated: cut.truncated,
  };
}

/**
 * The password of an HTTP Basic `Authorization` header, or undefined. Postmark can't add a
 * header of Relay's to its inbound post, but it sends credentials put in the hook URL
 * (`https://relay:<secret>@host/...`) as Basic auth, so the password stands in for X-Relay-Secret.
 */
export function basicAuthPassword(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header.trim());
  if (match === null) return undefined;
  const decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon < 0 ? undefined : decoded.slice(colon + 1);
}

/**
 * The secret an inbound post carries: X-Relay-Secret when it has one, else the Basic password.
 * An empty header counts as absent, so a proxy adding a blank one can't hide the password.
 */
export function inboundSecret(
  relaySecret: string | undefined,
  authorization: string | undefined,
): string | undefined {
  return relaySecret !== undefined && relaySecret !== ''
    ? relaySecret
    : basicAuthPassword(authorization);
}

/** The run's trigger key for a provider message: a retried post replays the first run. */
export function inboundEmailKey(email: InboundEmail): string | undefined {
  const id = email.message_id;
  return /^[\x21-\x7e]{1,200}$/.test(id) ? `email:${email.provider}:${id}` : undefined;
}
