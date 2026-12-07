import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  verifyVendorSignature,
  VENDOR_TOLERANCE_SECONDS,
  ZENDESK_TIMESTAMP_HEADER,
} from '../../../src/lib/vendor-signatures.js';

const NOW = 1_765_000_000;
const hmac = (alg: 'sha256' | 'sha1', key: string, data: string) =>
  createHmac(alg, key).update(data).digest();

describe('vendor webhook signatures (REQ-469)', () => {
  it("REQ-469: GitHub's own documented example verifies, and a changed body does not", () => {
    // From GitHub's "Validating webhook deliveries" page.
    const headers = {
      'x-hub-signature-256':
        'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
    };
    const good = verifyVendorSignature(
      'github',
      headers,
      'Hello, World!',
      ["It's a Secret to Everybody"],
      NOW,
    );
    expect(good).toMatchObject({ ok: true });
    expect(good.ok && good.deliveryId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      verifyVendorSignature(
        'github',
        headers,
        'Hello, World?',
        ["It's a Secret to Everybody"],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('REQ-469: a GitHub header without sha256= or with bad hex is a mismatch, none at all is missing', () => {
    const body = '{"action":"opened"}';
    const hex = hmac('sha256', 's', body).toString('hex');
    expect(verifyVendorSignature('github', {}, body, ['s'], NOW)).toEqual({
      ok: false,
      reason: 'missing',
    });
    for (const value of [hex, `sha1=${hex}`, 'sha256=zz', 'sha256=abc'])
      expect(
        verifyVendorSignature('github', { 'x-hub-signature-256': value }, body, ['s'], NOW),
        value,
      ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('REQ-469: either of two active secrets verifies, so a rotation needs no downtime', () => {
    const body = '{"a":1}';
    const header = {
      'x-hub-signature-256': `sha256=${hmac('sha256', 'old', body).toString('hex')}`,
    };
    expect(verifyVendorSignature('github', header, body, ['new', 'old'], NOW).ok).toBe(true);
    expect(verifyVendorSignature('github', header, body, ['new'], NOW).ok).toBe(false);
  });

  it('REQ-469: Stripe signs "t.body", takes any v1 among other entries, and keys on the event id', () => {
    const secret = 'whsec_test_secret';
    const body = '{"id":"evt_123","type":"charge.refunded"}';
    const t = String(NOW - 10);
    const v1 = hmac('sha256', secret, `${t}.${body}`).toString('hex');
    const header = `t=${t},v0=deadbeef,v1=${'00'.repeat(32)},v1=${v1},payload=a25aefc6`;
    expect(
      verifyVendorSignature('stripe', { 'stripe-signature': header }, body, [secret], NOW),
    ).toEqual({ ok: true, deliveryId: 'id:evt_123', byEventId: true });
  });

  it('REQ-469: a Stripe timestamp outside the tolerance is stale, even with a good signature', () => {
    const secret = 'whsec_x';
    const body = '{"id":"evt_1"}';
    const t = String(NOW - VENDOR_TOLERANCE_SECONDS - 1);
    const v1 = hmac('sha256', secret, `${t}.${body}`).toString('hex');
    expect(
      verifyVendorSignature(
        'stripe',
        { 'stripe-signature': `t=${t},v1=${v1}` },
        body,
        [secret],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'stale' });
  });

  it('REQ-469: a Stripe header with no t, two t entries or no v1 is a mismatch', () => {
    const v1 = 'ab'.repeat(32);
    for (const header of [`v1=${v1}`, `t=1,t=2,v1=${v1}`, `t=${String(NOW)},v0=${v1}`, 'garbage'])
      expect(
        verifyVendorSignature('stripe', { 'stripe-signature': header }, '{}', ['k'], NOW),
        header,
      ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('REQ-469: Zendesk signs timestamp + body in base64 and refuses an old timestamp', () => {
    const secret = 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==';
    const body = '{"ticket":{"id":7}}';
    const at = new Date((NOW - 30) * 1000).toISOString();
    const signature = hmac('sha256', secret, `${at}${body}`).toString('base64');
    const headers = {
      'x-zendesk-webhook-signature': signature,
      [ZENDESK_TIMESTAMP_HEADER]: at,
    };
    expect(verifyVendorSignature('zendesk', headers, body, [secret], NOW)).toMatchObject({
      ok: true,
    });
    expect(verifyVendorSignature('zendesk', headers, body, [secret], NOW + 400)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(
      verifyVendorSignature(
        'zendesk',
        { 'x-zendesk-webhook-signature': signature },
        body,
        [secret],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'missing' });
    expect(
      verifyVendorSignature(
        'zendesk',
        { ...headers, [ZENDESK_TIMESTAMP_HEADER]: 'yesterday' },
        body,
        [secret],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
    // Only ISO 8601: a date Date.parse would read is refused even when it was signed.
    const loose = new Date(NOW * 1000).toUTCString();
    const looseHeaders = {
      'x-zendesk-webhook-signature': hmac('sha256', secret, `${loose}${body}`).toString('base64'),
      [ZENDESK_TIMESTAMP_HEADER]: loose,
    };
    expect(verifyVendorSignature('zendesk', looseHeaders, body, [secret], NOW)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('REQ-469: an event id and a digest never share a key, even when the id looks like a digest', () => {
    const digestLike = `sha256:${'a'.repeat(64)}`;
    const body = JSON.stringify({ id: digestLike });
    const header = { 'x-hub-signature': `sha1=${hmac('sha1', 'hub', body).toString('hex')}` };
    expect(verifyVendorSignature('intercom', header, body, ['hub'], NOW)).toEqual({
      ok: true,
      deliveryId: `id:${digestLike}`,
      byEventId: true,
    });
  });

  it('REQ-469: Intercom signs the body with HMAC-SHA1 and keys on the notification id', () => {
    const body = '{"type":"notification_event","id":"notif_9","topic":"conversation.user.created"}';
    const header = { 'x-hub-signature': `sha1=${hmac('sha1', 'hub', body).toString('hex')}` };
    expect(verifyVendorSignature('intercom', header, body, ['hub'], NOW)).toEqual({
      ok: true,
      deliveryId: 'id:notif_9',
      byEventId: true,
    });
    expect(verifyVendorSignature('intercom', header, body, ['other'], NOW)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('REQ-469: an empty secret never verifies, even against an empty-key signature', () => {
    const body = '{}';
    const header = { 'x-hub-signature-256': `sha256=${hmac('sha256', '', body).toString('hex')}` };
    expect(verifyVendorSignature('github', header, body, [''], NOW).ok).toBe(false);
  });
});
