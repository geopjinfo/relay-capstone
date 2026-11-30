import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { sign } from '../../../src/lib/standard-webhooks.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 3);
const HOOK_SECRET = 'relay-hook-secret';
const KEY_1 = Buffer.alloc(32, 11);
const KEY_2 = Buffer.alloc(32, 12);
const KEY_3 = Buffer.alloc(32, 13);
const whsec = (k: Buffer) => `whsec_${k.toString('base64')}`;
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

function definition(
  id: string,
  extra: Record<string, unknown>,
  base: Record<string, unknown> = { type: 'webhook', secret: HOOK_SECRET },
) {
  return {
    id,
    name: 'Signed hook',
    trigger: { ...base, ...extra },
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#ops', message: 'hook {{trigger.body.n}}' },
        next: null,
      },
    ],
  };
}

describe('signed webhooks (production profile, RELAY_SECRETS on)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
      },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  const call = (method: 'POST' | 'PUT', url: string, body?: unknown) =>
    h.app.inject({
      method,
      url,
      headers: body === undefined ? AUTH : JSON_AUTH,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const putSecret = async (name: string, value: string) => {
    expect((await call('PUT', `/secrets/${name}`, { value })).statusCode).toBe(201);
  };
  const publish = async (def: ReturnType<typeof definition>) => {
    expect((await call('POST', '/workflows', def)).statusCode).toBe(201);
    const res = await call('POST', `/workflows/${def.id}/publish`);
    expect(res.statusCode, res.body).toBe(200);
  };

  /** Posts `raw` as sent, signed with `key` unless the signature headers are overridden. */
  const hook = (
    workflowId: string,
    raw: string,
    key: Buffer | null,
    opts: { id?: string; timestamp?: number } = {},
  ) => {
    const id = opts.id ?? `msg_${String(Math.random()).slice(2)}`;
    const timestamp = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
    return h.app.inject({
      method: 'POST',
      url: `/hooks/${workflowId}`,
      headers: {
        'content-type': 'application/json',
        'x-relay-secret': HOOK_SECRET,
        ...(key === null
          ? {}
          : {
              'webhook-id': id,
              'webhook-timestamp': timestamp,
              'webhook-signature': `v1,${sign(key, id, timestamp, raw)}`,
            }),
      },
      payload: raw,
    });
  };

  it('REQ-224: a signed hook needs X-Relay-Secret and a valid, fresh signature over the raw body', async () => {
    await putSecret('HOOK_SIGNING', whsec(KEY_1));
    await publish(definition('wf_signed', { signing_secret: 'HOOK_SIGNING' }));
    // Spacing the parser would drop still counts: the signature is over the bytes as sent.
    const raw = '{ "n" : 1 }';
    expect((await hook('wf_signed', raw, KEY_1)).statusCode).toBe(202);

    const unsigned = await hook('wf_signed', raw, null);
    expect(unsigned.statusCode).toBe(401);
    expect(errorOf(unsigned.body).code).toBe('webhook_signature_missing');
    const wrong = await hook('wf_signed', raw, KEY_2);
    expect(wrong.statusCode).toBe(403);
    expect(errorOf(wrong.body).code).toBe('webhook_signature_invalid');
    const stale = await hook('wf_signed', raw, KEY_1, {
      timestamp: Math.floor(Date.now() / 1000) - 600,
    });
    expect(stale.statusCode).toBe(403);
    expect(errorOf(stale.body).message).toContain('5 minutes');
    // X-Relay-Secret is still checked first: a valid signature doesn't replace it.
    const noRelaySecret = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_signed',
      headers: { 'content-type': 'application/json' },
      payload: raw,
    });
    expect(noRelaySecret.statusCode).toBe(401);
    expect(errorOf(noRelaySecret.body).code).toBe('webhook_secret_missing');
  });

  it('REQ-224: rotation: the two newest active versions verify, and a revoke or a third put retires one', async () => {
    await putSecret('ROTATING_HOOK', whsec(KEY_1));
    await publish(definition('wf_rotating', { signing_secret: 'ROTATING_HOOK' }));
    await putSecret('ROTATING_HOOK', whsec(KEY_2));
    expect((await hook('wf_rotating', '{}', KEY_1)).statusCode).toBe(202);
    expect((await hook('wf_rotating', '{}', KEY_2)).statusCode).toBe(202);
    await putSecret('ROTATING_HOOK', whsec(KEY_3));
    expect((await hook('wf_rotating', '{}', KEY_1)).statusCode).toBe(403);
    expect((await hook('wf_rotating', '{}', KEY_3)).statusCode).toBe(202);
    await call('POST', '/secrets/ROTATING_HOOK/versions/2/revoke');
    expect((await hook('wf_rotating', '{}', KEY_2)).statusCode).toBe(403);
  });

  it('REQ-224: with dedupe, a repeated webhook-id replays the first run; without it, two runs', async () => {
    await putSecret('DEDUPE_HOOK', whsec(KEY_1));
    await publish(definition('wf_dedupe', { signing_secret: 'DEDUPE_HOOK', dedupe: true }));
    await publish(definition('wf_no_dedupe', { signing_secret: 'DEDUPE_HOOK' }));
    const first = await hook('wf_dedupe', '{"n":1}', KEY_1, { id: 'msg_same' });
    const again = await hook('wf_dedupe', '{"n":1}', KEY_1, { id: 'msg_same' });
    expect([first.statusCode, again.statusCode]).toEqual([202, 202]);
    expect(TriggerResponse.parse(JSON.parse(again.body)).run_id).toBe(
      TriggerResponse.parse(JSON.parse(first.body)).run_id,
    );
    expect(again.headers['idempotent-replayed']).toBe('true');
    const reused = await hook('wf_dedupe', '{"n":2}', KEY_1, { id: 'msg_same' });
    expect(reused.statusCode).toBe(422);
    const a = await hook('wf_no_dedupe', '{"n":1}', KEY_1, { id: 'msg_twice' });
    const b = await hook('wf_no_dedupe', '{"n":1}', KEY_1, { id: 'msg_twice' });
    expect(TriggerResponse.parse(JSON.parse(a.body)).run_id).not.toBe(
      TriggerResponse.parse(JSON.parse(b.body)).run_id,
    );
  });

  it('REQ-224: publish refuses signing on a non-webhook trigger, a bad name, and dedupe without signing', async () => {
    const cases: [ReturnType<typeof definition>, string][] = [
      [
        definition('wf_bad_signing_1', { signing_secret: 'HOOK_SIGNING' }, { type: 'manual' }),
        'trigger.signing_secret',
      ],
      [definition('wf_bad_signing_2', { signing_secret: 'bad-name' }), 'trigger.signing_secret'],
      [definition('wf_bad_signing_3', { dedupe: true }), 'trigger.dedupe'],
    ];
    for (const [def, path] of cases) {
      expect((await call('POST', '/workflows', def)).statusCode).toBe(201);
      const res = await call('POST', `/workflows/${def.id}/publish`);
      expect(res.statusCode, res.body).toBe(422);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.details?.[0]?.path).toBe(path);
    }
  });

  it('REQ-622: the signature is checked before input_schema, so an unsigned caller learns nothing of it', async () => {
    await putSecret('HOOK_SIGNING_IN', whsec(KEY_3));
    const def = {
      ...definition('wf_signed_in', { signing_secret: 'HOOK_SIGNING_IN' }),
      usage: {
        when_to_use: 'A signed order event.',
        input_schema: { type: 'object', required: ['order_id'] },
      },
    };
    await publish(def);
    const raw = '{"n":1}';
    const unsigned = await hook('wf_signed_in', raw, null);
    expect(unsigned.statusCode).toBe(401);
    expect(errorOf(unsigned.body).code).toBe('webhook_signature_missing');
    const wrong = await hook('wf_signed_in', raw, KEY_1);
    expect(wrong.statusCode).toBe(403);
    expect(errorOf(wrong.body).code).toBe('webhook_signature_invalid');
    const signed = await hook('wf_signed_in', raw, KEY_3);
    expect(signed.statusCode).toBe(422);
    expect(errorOf(signed.body).code).toBe('input_invalid');
    expect((await hook('wf_signed_in', '{"order_id":"o_1"}', KEY_3)).statusCode).toBe(202);
  });

  it('REQ-622: with dedupe, a refused body releases its webhook-id, so a corrected redelivery starts the run', async () => {
    await putSecret('HOOK_DEDUPE_IN', whsec(KEY_3));
    const def = {
      ...definition('wf_dedupe_in', { signing_secret: 'HOOK_DEDUPE_IN', dedupe: true }),
      usage: {
        when_to_use: 'A signed order event, redelivered on failure.',
        input_schema: { type: 'object', required: ['order_id'] },
      },
    };
    await publish(def);
    const refused = await hook('wf_dedupe_in', '{"n":1}', KEY_3, { id: 'msg_fix' });
    expect(refused.statusCode).toBe(422);
    expect(errorOf(refused.body).code).toBe('input_invalid');
    const fixed = await hook('wf_dedupe_in', '{"order_id":"o_2"}', KEY_3, { id: 'msg_fix' });
    expect(fixed.statusCode, fixed.body).toBe(202);
    expect(fixed.headers['idempotent-replayed']).toBeUndefined();
  });
});

describe('signed webhooks with the store off', () => {
  it('REQ-224: a v1 profile refuses signing_secret at publish, so unsigned hooks are unchanged', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      const def = definition('wf_off', { signing_secret: 'HOOK_SIGNING' });
      const post = (url: string, body?: unknown) =>
        h.app.inject({
          method: 'POST',
          url,
          headers: body === undefined ? AUTH : JSON_AUTH,
          ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
        });
      expect((await post('/workflows', def)).statusCode).toBe(201);
      const res = await post('/workflows/wf_off/publish');
      expect(res.statusCode).toBe(422);
      expect(errorOf(res.body).code).toBe('unknown_trigger_config');
    } finally {
      await h.close();
    }
  });
});
