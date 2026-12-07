import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { signedHeaders, signingKey } from '@relay/clients';
import { checkSlackSignature, signSlackRequest } from '../../../src/lib/slack-signature.js';
import { verifySignature } from '../../../src/lib/standard-webhooks.js';

// REQ-477: one forgery corpus run against both inbound signature checks (Slack and Standard
// Webhooks), plus the vector the Standard Webhooks reference libraries test against.
const Vector = z.object({
  source: z.string(),
  secret: z.string(),
  id: z.string(),
  timestamp: z.string(),
  body: z.string(),
  signature: z.string(),
});
const vector = Vector.parse(
  JSON.parse(
    readFileSync(new URL('../../fixtures/vendors/standard-webhooks.json', import.meta.url), 'utf8'),
  ),
);

const NOW = 1_765_000_000;
const BODY = '{"ticket":"T-1","amount_usd":250}';
const SLACK_SECRET = 'slack-signing-secret-under-test';
const OTHER_SLACK_SECRET = 'slack-signing-secret-someone-else';
const WH_SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const OTHER_WH_SECRET = `whsec_${Buffer.alloc(32, 8).toString('base64')}`;

interface Signed {
  readonly timestamp: string;
  readonly signature: string;
  readonly body: string;
  readonly id: string;
}

/** A verifier under test: true only when it accepts the request. */
interface Scheme {
  readonly name: string;
  /**
   * Signs as the scheme's sender does, over the timestamp text given, so a malformed timestamp
   * or another hash is signed for real and only the verifier's own rule can refuse it.
   */
  readonly signAs: (
    secret: 'ours' | 'theirs',
    timestamp: string,
    body: string,
    id: string,
    hash?: 'sha256' | 'sha1',
  ) => Signed;
  readonly accepts: (req: Signed) => boolean;
}

const whKey = (secret: string): Buffer => {
  const key = signingKey(secret);
  if (key === null) throw new Error('test secret is not a whsec_ secret');
  return key;
};

const schemes: readonly Scheme[] = [
  {
    name: 'Slack',
    signAs: (secret, timestamp, body, id, hash = 'sha256') => ({
      timestamp,
      signature: `v0=${createHmac(hash, secret === 'ours' ? SLACK_SECRET : OTHER_SLACK_SECRET)
        .update(`v0:${timestamp}:${body}`, 'utf8')
        .digest('hex')}`,
      body,
      id,
    }),
    accepts: (r) =>
      checkSlackSignature(SLACK_SECRET, r.timestamp, r.signature, r.body, NOW) === 'ok',
  },
  {
    name: 'Standard Webhooks',
    signAs: (secret, timestamp, body, id, hash = 'sha256') => ({
      timestamp,
      signature: `v1,${createHmac(hash, whKey(secret === 'ours' ? WH_SECRET : OTHER_WH_SECRET))
        .update(`${id}.${timestamp}.${body}`)
        .digest('base64')}`,
      body,
      id,
    }),
    accepts: (r) =>
      verifySignature(
        { id: r.id, timestamp: r.timestamp, signature: r.signature, rawBody: r.body },
        [WH_SECRET],
        NOW,
      ).ok,
  },
];

const signed = (s: Scheme, secret: 'ours' | 'theirs', at: number, body = BODY, id = 'msg_1') =>
  s.signAs(secret, String(at), body, id);

/** Flips one character of the signature's encoded value, keeping its prefix and length. */
function flipSignature(sig: string): string {
  const at = sig.length - 3;
  const c = sig[at] === 'a' ? 'b' : 'a';
  return `${sig.slice(0, at)}${c}${sig.slice(at + 1)}`;
}

const forgeries: readonly {
  readonly what: string;
  readonly forge: (s: Scheme) => Signed;
}[] = [
  { what: 'signed with another secret', forge: (s) => signed(s, 'theirs', NOW) },
  {
    what: 'one byte of the body changed after signing',
    forge: (s) => ({ ...signed(s, 'ours', NOW), body: BODY.replace('250', '251') }),
  },
  {
    what: 'whitespace added to the body after signing (a re-serialised body)',
    forge: (s) => ({ ...signed(s, 'ours', NOW), body: `${BODY}\n` }),
  },
  {
    what: 'a valid signature moved onto another body',
    forge: (s) => ({
      ...signed(s, 'ours', NOW),
      body: signed(s, 'ours', NOW, '{"ticket":"T-2"}').body,
    }),
  },
  {
    what: 'the timestamp changed after signing',
    forge: (s) => ({ ...signed(s, 'ours', NOW), timestamp: String(NOW - 1) }),
  },
  {
    what: 'correctly signed but 6 minutes old (a replay)',
    forge: (s) => signed(s, 'ours', NOW - 360),
  },
  {
    what: 'correctly signed 6 minutes in the future',
    forge: (s) => signed(s, 'ours', NOW + 360),
  },
  {
    what: 'one character of the signature flipped',
    forge: (s) => {
      const r = signed(s, 'ours', NOW);
      return { ...r, signature: flipSignature(r.signature) };
    },
  },
  {
    what: 'the signature cut short',
    forge: (s) => {
      const r = signed(s, 'ours', NOW);
      return { ...r, signature: r.signature.slice(0, -4) };
    },
  },
  {
    what: 'an empty signature',
    forge: (s) => ({ ...signed(s, 'ours', NOW), signature: '' }),
  },
  {
    what: 'the signature with its version prefix removed',
    forge: (s) => {
      const r = signed(s, 'ours', NOW);
      return { ...r, signature: r.signature.replace(/^(v0=|v1,)/, '') };
    },
  },
  {
    // Signed for real over "NOW.0": Number() reads it as NOW, so only the shape rule refuses it.
    what: 'a timestamp that is not a whole number, signed with the real secret',
    forge: (s) => s.signAs('ours', `${String(NOW)}.0`, BODY, 'msg_1'),
  },
  {
    what: 'a timestamp with a leading plus sign, signed with the real secret',
    forge: (s) => s.signAs('ours', `+${String(NOW)}`, BODY, 'msg_1'),
  },
  {
    // The real secret over the real base string, so only the hash is wrong: a downgrade check.
    what: 'a SHA-1 HMAC in place of SHA-256, with the real secret and base string',
    forge: (s) => s.signAs('ours', String(NOW), BODY, 'msg_1', 'sha1'),
  },
];

describe('inbound signature forgery corpus (REQ-477)', () => {
  it('REQ-477: each scheme accepts a request it signed itself, so the refusals below mean something', () => {
    for (const s of schemes) expect(s.accepts(signed(s, 'ours', NOW)), s.name).toBe(true);
    // The corpus signs as the product's own signers do, byte for byte.
    const [slack, wh] = schemes;
    if (slack === undefined || wh === undefined) throw new Error('schemes missing');
    expect(signed(slack, 'ours', NOW).signature).toBe(signSlackRequest(SLACK_SECRET, NOW, BODY));
    expect(signed(wh, 'ours', NOW).signature).toBe(
      signedHeaders(whKey(WH_SECRET), 'msg_1', NOW, BODY)['webhook-signature'],
    );
  });

  for (const f of forgeries) {
    it(`REQ-477: refuses a request ${f.what}`, () => {
      for (const s of schemes) expect(s.accepts(f.forge(s)), s.name).toBe(false);
    });
  }

  it('REQ-477: Standard Webhooks refuses a valid signature for another message id', () => {
    const s = schemes[1];
    if (s === undefined) throw new Error('no Standard Webhooks scheme');
    expect(s.accepts({ ...signed(s, 'ours', NOW), id: 'msg_2' })).toBe(false);
  });
});

describe('Standard Webhooks reference vector (REQ-477)', () => {
  it('REQ-477: our signer produces the reference signature, and our verifier accepts it', () => {
    const key = signingKey(vector.secret);
    if (key === null) throw new Error('reference secret did not parse');
    const now = Number(vector.timestamp);
    expect(signedHeaders(key, vector.id, now, vector.body)['webhook-signature']).toBe(
      vector.signature,
    );
    expect(
      verifySignature(
        {
          id: vector.id,
          timestamp: vector.timestamp,
          signature: vector.signature,
          rawBody: vector.body,
        },
        [vector.secret],
        now,
      ),
    ).toEqual({ ok: true, id: vector.id });
  });

  it('REQ-477: the reference signature among others sent while rotating still verifies', () => {
    const sent = `v1,${Buffer.alloc(32).toString('base64')} ${vector.signature} v2,whatever`;
    expect(
      verifySignature(
        { id: vector.id, timestamp: vector.timestamp, signature: sent, rawBody: vector.body },
        [vector.secret],
        Number(vector.timestamp),
      ).ok,
    ).toBe(true);
  });
});
