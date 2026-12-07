import {
  INBOUND_EMAIL_LIST_MAX,
  INBOUND_EMAIL_PART_CHARS,
  type InboundEmail,
  type PostmarkInbound,
} from '@relay/contract';

interface Cut {
  truncated: boolean;
}

function capped(value: string | undefined, cut: Cut): string {
  const text = value ?? '';
  if (text.length <= INBOUND_EMAIL_PART_CHARS) return text;
  cut.truncated = true;
  // Never end on half a surrogate pair, which would store an invalid string.
  const end = /[\uD800-\uDBFF]/.test(text.charAt(INBOUND_EMAIL_PART_CHARS - 1))
    ? INBOUND_EMAIL_PART_CHARS - 1
    : INBOUND_EMAIL_PART_CHARS;
  return text.slice(0, end);
}

function listed<T, U>(items: readonly T[] | undefined, map: (item: T) => U, cut: Cut): U[] {
  const all = items ?? [];
  if (all.length > INBOUND_EMAIL_LIST_MAX) cut.truncated = true;
  return all.slice(0, INBOUND_EMAIL_LIST_MAX).map(map);
}

const address = (a: { Email?: string | undefined; Name?: string | undefined }) => ({
  address: a.Email ?? '',
  name: a.Name ?? '',
});

/**
 * Postmark's inbound post as a run's `trigger.body` (REQ-468, D-1499). Attachments keep their
 * name, type and size; their content is dropped, so a run never carries the files. Long parts
 * and lists are cut to their caps and `truncated` says so.
 */
export function fromPostmark(p: PostmarkInbound): InboundEmail {
  const cut: Cut = { truncated: false };
  return {
    provider: 'postmark',
    message_id: p.MessageID ?? '',
    date: p.Date ?? '',
    subject: capped(p.Subject, cut),
    from:
      p.FromFull === undefined
        ? { address: p.From ?? '', name: p.FromName ?? '' }
        : address(p.FromFull),
    to: listed(p.ToFull, address, cut),
    cc: listed(p.CcFull, address, cut),
    reply_to: p.ReplyTo ?? '',
    original_recipient: p.OriginalRecipient ?? '',
    mailbox_hash: p.MailboxHash ?? '',
    text: capped(p.TextBody, cut),
    html: capped(p.HtmlBody, cut),
    stripped_reply: capped(p.StrippedTextReply, cut),
    attachments: listed(
      p.Attachments,
      (a) => ({
        name: a.Name ?? '',
        content_type: a.ContentType ?? '',
        size:
          Number.isSafeInteger(a.ContentLength) && (a.ContentLength ?? 0) >= 0
            ? (a.ContentLength ?? 0)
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

/** The run's trigger key for a provider message: a retried post replays the first run. */
export function inboundEmailKey(email: InboundEmail): string | undefined {
  const id = email.message_id;
  return /^[\x21-\x7e]{1,200}$/.test(id) ? `email:${email.provider}:${id}` : undefined;
}
