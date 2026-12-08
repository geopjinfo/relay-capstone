import { describe, expect, it } from 'vitest';
import { derivedKeyPrefix, DERIVED_KEY_PREFIXES } from '../../../src/lib/trigger-keys.js';
import { VENDOR_SCHEMES } from '../../../src/lib/vendor-signatures.js';
import { inboundEmailKey } from '../../../src/lib/inbound-email.js';

describe('derived trigger key prefixes', () => {
  it('REQ-469: every key Relay derives starts with a reserved prefix', () => {
    for (const v of VENDOR_SCHEMES) expect(derivedKeyPrefix(`${v}:id:evt_1`)).toBe(`${v}:`);
    expect(derivedKeyPrefix('webhook-id:msg_1')).toBe('webhook-id:');
    const email = inboundEmailKey({
      provider: 'postmark',
      message_id: '<abc@example.test>',
      date: '',
      subject: '',
      from: { address: 'a@example.test', name: '' },
      to: [],
      cc: [],
      reply_to: '',
      original_recipient: '',
      mailbox_hash: '',
      text: '',
      html: '',
      stripped_reply: '',
      attachments: [],
      truncated: false,
    });
    expect(email).toBeDefined();
    expect(derivedKeyPrefix(email ?? '')).toBe('email:');
  });

  it('REQ-469: a caller key outside those prefixes is left alone, case included', () => {
    for (const key of [
      'order-42',
      'Stripe:id:evt_1',
      'stripe',
      'webhook-id',
      'x:stripe:1',
      'EMAIL:a',
    ])
      expect(derivedKeyPrefix(key), key).toBeNull();
    expect(DERIVED_KEY_PREFIXES.every((p) => p.endsWith(':'))).toBe(true);
  });
});
