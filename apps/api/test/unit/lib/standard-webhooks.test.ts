import { describe, expect, it } from 'vitest';
import {
  sign,
  signingKey,
  TIMESTAMP_TOLERANCE_SECONDS,
  verifySignature,
} from '../../../src/lib/standard-webhooks.js';

const KEY_A = Buffer.alloc(32, 1);
const KEY_B = Buffer.alloc(32, 2);
const whsec = (k: Buffer) => `whsec_${k.toString('base64')}`;
const NOW = 1_800_000_000;
const BODY = '{"order_id":"o_1"}';

const signed = (
  key: Buffer,
  overrides: Partial<{ id: string; timestamp: string; body: string }> = {},
) => {
  const id = overrides.id ?? 'msg_1';
  const timestamp = overrides.timestamp ?? String(NOW);
  const rawBody = overrides.body ?? BODY;
  return { id, timestamp, rawBody, signature: `v1,${sign(key, id, timestamp, rawBody)}` };
};

describe('Standard Webhooks verification', () => {
  it('REQ-224: a signature by either active secret verifies, among several sent while rotating', () => {
    expect(verifySignature(signed(KEY_A), [whsec(KEY_B), whsec(KEY_A)], NOW)).toEqual({
      ok: true,
      id: 'msg_1',
    });
    const both = signed(KEY_B);
    const multi = { ...both, signature: `v1,${sign(KEY_A, 'x', '1', 'y')} ${both.signature}` };
    expect(verifySignature(multi, [whsec(KEY_B)], NOW).ok).toBe(true);
  });

  it('REQ-224: a changed body, id or timestamp, or a key no longer active, does not verify', () => {
    const good = signed(KEY_A);
    for (const req of [
      { ...good, rawBody: '{"order_id":"o_2"}' },
      { ...good, id: 'msg_2' },
      { ...good, timestamp: String(NOW + 1) },
      { ...good, signature: good.signature.replace('v1,', 'v2,') },
    ]) {
      expect(verifySignature(req, [whsec(KEY_A)], NOW)).toEqual({ ok: false, reason: 'mismatch' });
    }
    expect(verifySignature(good, [whsec(KEY_B)], NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('REQ-224: a timestamp past the tolerance either way is stale; missing headers are missing', () => {
    const late = NOW + TIMESTAMP_TOLERANCE_SECONDS + 1;
    expect(verifySignature(signed(KEY_A), [whsec(KEY_A)], late)).toEqual({
      ok: false,
      reason: 'stale',
    });
    const early = signed(KEY_A, { timestamp: String(late) });
    expect(verifySignature(early, [whsec(KEY_A)], NOW).ok).toBe(false);
    expect(
      verifySignature({ ...signed(KEY_A), signature: undefined }, [whsec(KEY_A)], NOW),
    ).toEqual({ ok: false, reason: 'missing' });
  });

  it('REQ-224: a secret is whsec_ and base64 of 24 to 64 bytes', () => {
    expect(signingKey(whsec(KEY_A))).toEqual(KEY_A);
    for (const bad of [
      'plain',
      'whsec_',
      `whsec_${Buffer.alloc(8).toString('base64')}`,
      'whsec_***',
    ])
      expect(signingKey(bad)).toBeNull();
    expect(verifySignature(signed(KEY_A), ['plain'], NOW)).toEqual({
      ok: false,
      reason: 'bad_secret',
    });
  });
});
