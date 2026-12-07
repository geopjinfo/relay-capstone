import { describe, expect, it } from 'vitest';
import {
  INBOUND_EMAIL_FIELD_CHARS,
  INBOUND_EMAIL_LIST_MAX,
  INBOUND_EMAIL_PART_CHARS,
  PostmarkInbound,
} from '@relay/contract';
import {
  basicAuthPassword,
  fromPostmark,
  inboundEmailKey,
  inboundSecret,
} from '../../../src/lib/inbound-email.js';

// Shaped like the example on Postmark's inbound webhook page.
const POSTMARK = PostmarkInbound.parse({
  FromName: 'Postmarkapp Support',
  MessageStream: 'inbound',
  From: 'support@postmarkapp.com',
  FromFull: { Email: 'support@postmarkapp.com', Name: 'Postmarkapp Support', MailboxHash: '' },
  To: '"Firstname Lastname" <yourhash+SampleHash@inbound.postmarkapp.com>',
  ToFull: [
    {
      Email: 'yourhash+SampleHash@inbound.postmarkapp.com',
      Name: 'Firstname Lastname',
      MailboxHash: 'SampleHash',
    },
  ],
  CcFull: [{ Email: 'firstcc@postmarkapp.com', Name: 'First Cc', MailboxHash: '' }],
  OriginalRecipient: 'yourhash+SampleHash@inbound.postmarkapp.com',
  Subject: 'Test subject',
  MessageID: '73e6d360-66eb-11e1-8e72-a8904824019b',
  ReplyTo: 'replyto@postmarkapp.com',
  MailboxHash: 'SampleHash',
  Date: 'Fri, 1 Aug 2014 16:45:32 -04:00',
  TextBody: 'This is a test text body.',
  HtmlBody: '<html><body><p>This is a test html body.</p></body></html>',
  StrippedTextReply: 'This is the reply text',
  Tag: 'TestTag',
  Headers: [{ Name: 'X-Spam-Status', Value: 'No' }],
  Attachments: [
    {
      Name: 'test.txt',
      Content: 'VGhpcyBpcyBhdHRhY2htZW50IGNvbnRlbnRzLCBiYXNlLTY0IGVuY29kZWQu',
      ContentType: 'text/plain',
      ContentLength: 45,
    },
  ],
});

describe('inbound email (REQ-468)', () => {
  it("REQ-468: a Postmark post becomes the run's trigger body, attachments by name, type and size only", () => {
    const email = fromPostmark(POSTMARK);
    expect(email).toEqual({
      provider: 'postmark',
      message_id: '73e6d360-66eb-11e1-8e72-a8904824019b',
      date: 'Fri, 1 Aug 2014 16:45:32 -04:00',
      subject: 'Test subject',
      from: { address: 'support@postmarkapp.com', name: 'Postmarkapp Support' },
      to: [{ address: 'yourhash+SampleHash@inbound.postmarkapp.com', name: 'Firstname Lastname' }],
      cc: [{ address: 'firstcc@postmarkapp.com', name: 'First Cc' }],
      reply_to: 'replyto@postmarkapp.com',
      original_recipient: 'yourhash+SampleHash@inbound.postmarkapp.com',
      mailbox_hash: 'SampleHash',
      text: 'This is a test text body.',
      html: '<html><body><p>This is a test html body.</p></body></html>',
      stripped_reply: 'This is the reply text',
      attachments: [{ name: 'test.txt', content_type: 'text/plain', size: 45 }],
      truncated: false,
    });
    expect(JSON.stringify(email)).not.toContain('VGhpcyBpcyBhdHRhY2ht');
  });

  it('REQ-468: missing fields read as empty, and a bare From is used when FromFull is absent', () => {
    expect(fromPostmark(PostmarkInbound.parse({ From: 'a@example.com' }))).toMatchObject({
      message_id: '',
      from: { address: 'a@example.com', name: '' },
      to: [],
      attachments: [],
      truncated: false,
    });
  });

  it('REQ-468: long parts and lists are cut to their caps, never mid surrogate pair, and flagged', () => {
    const long = `${'a'.repeat(INBOUND_EMAIL_PART_CHARS - 1)}\u{1F600}tail`;
    const many = Array.from({ length: INBOUND_EMAIL_LIST_MAX + 5 }, (_, i) => ({
      Email: `p${String(i)}@example.com`,
    }));
    const email = fromPostmark(PostmarkInbound.parse({ TextBody: long, ToFull: many }));
    expect(email.truncated).toBe(true);
    expect(email.text).toBe('a'.repeat(INBOUND_EMAIL_PART_CHARS - 1));
    expect(email.to).toHaveLength(INBOUND_EMAIL_LIST_MAX);
    const longFields = fromPostmark(
      PostmarkInbound.parse({
        Subject: 's'.repeat(INBOUND_EMAIL_FIELD_CHARS + 1),
        ReplyTo: 'r'.repeat(5_000),
        Attachments: [{ Name: 'n'.repeat(5_000) }],
      }),
    );
    expect(longFields.subject).toHaveLength(INBOUND_EMAIL_FIELD_CHARS);
    expect(longFields.reply_to).toHaveLength(INBOUND_EMAIL_FIELD_CHARS);
    expect(longFields.attachments[0]?.name).toHaveLength(INBOUND_EMAIL_FIELD_CHARS);
    expect(longFields.truncated).toBe(true);
    const negative = fromPostmark(
      PostmarkInbound.parse({ Attachments: [{ Name: 'x', ContentLength: -3 }] }),
    );
    expect(negative.attachments[0]?.size).toBe(0);
  });

  it('REQ-468: NULs are stripped from every kept field instead of refusing the email', () => {
    const email = fromPostmark(
      PostmarkInbound.parse({ TextBody: 'a\u0000b', Subject: '\u0000hi', FromName: 'x\u0000' }),
    );
    expect(email).toMatchObject({
      text: 'ab',
      subject: 'hi',
      from: { name: 'x' },
      truncated: false,
    });
  });

  it('REQ-468: X-Relay-Secret wins when set, and an empty one falls back to the Basic password', () => {
    const basic = `Basic ${Buffer.from('relay:pw').toString('base64')}`;
    expect(inboundSecret('hdr', basic)).toBe('hdr');
    expect(inboundSecret('', basic)).toBe('pw');
    expect(inboundSecret(undefined, basic)).toBe('pw');
    expect(inboundSecret(undefined, undefined)).toBeUndefined();
  });

  it('REQ-468: the Basic auth password stands in for X-Relay-Secret; anything else is no secret', () => {
    const basic = (s: string) => `Basic ${Buffer.from(s).toString('base64')}`;
    expect(basicAuthPassword(basic('relay:s3cret:with:colons'))).toBe('s3cret:with:colons');
    expect(basicAuthPassword(basic('no-colon'))).toBeUndefined();
    expect(basicAuthPassword('Bearer abc')).toBeUndefined();
    expect(basicAuthPassword(undefined)).toBeUndefined();
  });

  it('REQ-468: the trigger key names the provider and message id, and none without a usable id', () => {
    const email = fromPostmark(POSTMARK);
    expect(inboundEmailKey(email)).toBe('email:postmark:73e6d360-66eb-11e1-8e72-a8904824019b');
    expect(inboundEmailKey({ ...email, message_id: '' })).toBeUndefined();
    expect(inboundEmailKey({ ...email, message_id: 'has space' })).toBeUndefined();
  });
});
