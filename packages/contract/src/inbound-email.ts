import { z } from 'zod';

/** The most a provider's inbound post may be, attachments' base64 included (REQ-468). */
export const INBOUND_EMAIL_BODY_BYTES = 10 * 1_048_576;
/**
 * The most of `text`, `html` or `stripped_reply` a run's trigger body keeps, in characters, so
 * all three stay well under the 1 MiB a plain `/hooks` body may be, even in 3-byte characters.
 */
export const INBOUND_EMAIL_PART_CHARS = 64 * 1_024;
/** The most of any other string a run's trigger body keeps: subject, addresses, names, ids. */
export const INBOUND_EMAIL_FIELD_CHARS = 1_024;
/** The most addresses kept per list and attachments listed. */
export const INBOUND_EMAIL_LIST_MAX = 100;

const PostmarkAddress = z.looseObject({
  Email: z.string().optional(),
  Name: z.string().optional(),
});

/**
 * Postmark's inbound webhook JSON (REQ-468), loose so a field Postmark adds later is ignored,
 * not refused. Only what Relay reads is named; attachment content is read for its size only.
 */
export const PostmarkInbound = z.looseObject({
  MessageID: z.string().optional(),
  Date: z.string().optional(),
  Subject: z.string().optional(),
  From: z.string().optional(),
  FromName: z.string().optional(),
  FromFull: PostmarkAddress.optional(),
  ToFull: z.array(PostmarkAddress).optional(),
  CcFull: z.array(PostmarkAddress).optional(),
  ReplyTo: z.string().optional(),
  OriginalRecipient: z.string().optional(),
  MailboxHash: z.string().optional(),
  TextBody: z.string().optional(),
  HtmlBody: z.string().optional(),
  StrippedTextReply: z.string().optional(),
  Attachments: z
    .array(
      z.looseObject({
        Name: z.string().optional(),
        ContentType: z.string().optional(),
        ContentLength: z.number().optional(),
      }),
    )
    .optional(),
});
export type PostmarkInbound = z.infer<typeof PostmarkInbound>;

const Address = z.strictObject({ address: z.string(), name: z.string() });

/**
 * What a run gets as `trigger.body` from an inbound email (REQ-468), the same for every
 * provider. `from` is whatever the sender wrote: nothing here proves who sent the email.
 */
export const InboundEmail = z.strictObject({
  provider: z.literal('postmark'),
  message_id: z.string(),
  date: z.string(),
  subject: z.string(),
  from: Address,
  to: z.array(Address),
  cc: z.array(Address),
  reply_to: z.string(),
  original_recipient: z.string(),
  mailbox_hash: z.string(),
  text: z.string(),
  html: z.string(),
  stripped_reply: z.string(),
  attachments: z.array(
    z.strictObject({ name: z.string(), content_type: z.string(), size: z.int().nonnegative() }),
  ),
  /** True when `text`, `html`, `stripped_reply` or a list was cut to its cap. */
  truncated: z.boolean(),
});
export type InboundEmail = z.infer<typeof InboundEmail>;
