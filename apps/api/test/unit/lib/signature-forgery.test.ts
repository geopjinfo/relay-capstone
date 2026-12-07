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
  readonly sign: (secret: 'ours' | 'theirs', timestamp: number, body: string, id: string) => Signed;
  readonly accepts: (req: Signed) => boolean;
}

const schemes: readonly Scheme[] = [
  {
    name: 'Slack',
    sign: (secret, ts, body, id) => ({
      timestamp: String(ts),
      signature: signSlackRequest(secret === 'ours' ? SLACK_SECRET : OTHER_SLACK_SECRET, ts, body),
      body,
      id,
    }),
    accepts: (r) =>
      checkSlackSignature(SLACK_SECRET, r.timestamp, r.signature, r.body, NOW) === 'ok',
  },
  {
    name: 'Standard Webhooks',
    sign: (secret, ts, body, id) => {
      const key = signingKey(secret === 'ours' ? WH_SECRET : OTHER_WH_SECRET);
      if (key === null) throw new Error('test secret is not a whsec_ secret');
      const h = signedHeaders(key, id, ts, body);
      return {
        timestamp: h['webhook-timestamp'],
        signature: h['webhook-signature'],
        body,
        id: h['webhook-id'],
      };
    },
    accepts: (r) =>
      verifySignature(
        { id: r.id, timestamp: r.timestamp, signature: r.signature, rawBody: r.body },
        [WH_SECRET],
        NOW,
      ).ok,
  },
];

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
  { what: 'signed with another secret', forge: (s) => s.sign('theirs', NOW, BODY, 'msg_1') },
  {
    what: 'one byte of the body changed after signing',
    forge: (s) => ({ ...s.sign('ours', NOW, BODY, 'msg_1'), body: BODY.replace('250', '251') }),
  },
  {
    what: 'whitespace added to the body after signing (a re-serialised body)',
    forge: (s) => ({ ...s.sign('ours', NOW, BODY, 'msg_1'), body: `${BODY}\n` }),
  },
  {
    what: 'a valid signature moved onto another body',
    forge: (s) => ({
      ...s.sign('ours', NOW, BODY, 'msg_1'),
      body: s.sign('ours', NOW, '{"ticket":"T-2"}', 'msg_1').body,
    }),
  },
  {
    what: 'the timestamp changed after signing',
    forge: (s) => ({ ...s.sign('ours', NOW, BODY, 'msg_1'), timestamp: String(NOW - 1) }),
  },
  {
    what: 'correctly signed but 6 minutes old (a replay)',
    forge: (s) => s.sign('ours', NOW - 360, BODY, 'msg_1'),
  },
  {
    what: 'correctly signed 6 minutes in the future',
    forge: (s) => s.sign('ours', NOW + 360, BODY, 'msg_1'),
  },
  {
    what: 'one character of the signature flipped',
    forge: (s) => {
      const r = s.sign('ours', NOW, BODY, 'msg_1');
      return { ...r, signature: flipSignature(r.signature) };
    },
  },
  {
    what: 'the signature cut short',
    forge: (s) => {
      const r = s.sign('ours', NOW, BODY, 'msg_1');
      return { ...r, signature: r.signature.slice(0, -4) };
    },
  },
  {
    what: 'an empty signature',
    forge: (s) => ({ ...s.sign('ours', NOW, BODY, 'msg_1'), signature: '' }),
  },
  {
    what: 'the signature with its version prefix removed',
    forge: (s) => {
      const r = s.sign('ours', NOW, BODY, 'msg_1');
      return { ...r, signature: r.signature.replace(/^(v0=|v1,)/, '') };
    },
  },
  {
    what: 'a timestamp that is not a number',
    forge: (s) => ({ ...s.sign('ours', NOW, BODY, 'msg_1'), timestamp: `${String(NOW)}.0` }),
  },
  {
    what: 'a SHA-1 HMAC in place of SHA-256',
    forge: (s) => {
      const r = s.sign('ours', NOW, BODY, 'msg_1');
      const sha1 = createHmac('sha1', 'x').update(BODY).digest();
      return {
        ...r,
        signature: r.signature.startsWith('v0=')
          ? `v0=${sha1.toString('hex')}`
          : `v1,${sha1.toString('base64')}`,
      };
    },
  },
];

describe('inbound signature forgery corpus (REQ-477)', () => {
  it('REQ-477: each scheme accepts a request it signed itself, so the refusals below mean something', () => {
    for (const s of schemes)
      expect(s.accepts(s.sign('ours', NOW, BODY, 'msg_1')), s.name).toBe(true);
  });

  for (const f of forgeries) {
    it(`REQ-477: refuses a request ${f.what}`, () => {
      for (const s of schemes) expect(s.accepts(f.forge(s)), s.name).toBe(false);
    });
  }

  it('REQ-477: Standard Webhooks refuses a valid signature for another message id', () => {
    const s = schemes[1];
    if (s === undefined) throw new Error('no Standard Webhooks scheme');
    expect(s.accepts({ ...s.sign('ours', NOW, BODY, 'msg_1'), id: 'msg_2' })).toBe(false);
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
