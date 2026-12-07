import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { ZENDESK_TIMESTAMP_HEADER } from '../../../src/lib/vendor-signatures.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 5);
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const hmac = (alg: 'sha256' | 'sha1', key: string, data: string) =>
  createHmac(alg, key).update(data).digest();

function definition(id: string, trigger: Record<string, unknown>) {
  return {
    id,
    name: 'Vendor hook',
    trigger: { type: 'webhook', secret: 'relay-hook-secret', ...trigger },
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#ops', message: 'hook' },
        next: null,
      },
    ],
  };
}

describe('vendor-signed webhooks (production, RELAY_SECRETS on)', () => {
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
    const created = await call('POST', '/workflows', def);
    expect(created.statusCode, created.body).toBe(201);
    const res = await call('POST', `/workflows/${def.id}/publish`);
    expect(res.statusCode, res.body).toBe(200);
  };
  const post = (workflowId: string, raw: string, headers: Record<string, string>) =>
    h.app.inject({
      method: 'POST',
      url: `/hooks/${workflowId}`,
      headers: { 'content-type': 'application/json', ...headers },
      payload: raw,
    });
  const runIdOf = (body: string) => TriggerResponse.parse(JSON.parse(body)).run_id;

  it('REQ-469: a GitHub-signed delivery starts a run with no X-Relay-Secret; a wrong or absent signature does not', async () => {
    await putSecret('GH_HOOK', 'gh-secret-value');
    await publish(definition('wf_gh', { signing_secret: 'GH_HOOK', signature_scheme: 'github' }));
    const raw = '{ "action": "opened", "issue": {"number": 7} }';
    const sig = `sha256=${hmac('sha256', 'gh-secret-value', raw).toString('hex')}`;

    const ok = await post('wf_gh', raw, { 'x-hub-signature-256': sig });
    expect(ok.statusCode, ok.body).toBe(202);

    const missing = await post('wf_gh', raw, {});
    expect(missing.statusCode).toBe(401);
    expect(errorOf(missing.body)).toMatchObject({
      code: 'webhook_signature_missing',
      message: 'X-Hub-Signature-256 is required',
    });
    const wrong = await post('wf_gh', raw, {
      'x-hub-signature-256': `sha256=${hmac('sha256', 'other', raw).toString('hex')}`,
    });
    expect(wrong.statusCode).toBe(403);
    expect(errorOf(wrong.body).code).toBe('webhook_signature_invalid');
    // The right X-Relay-Secret doesn't stand in for the vendor's signature.
    const relayOnly = await post('wf_gh', raw, { 'x-relay-secret': 'relay-hook-secret' });
    expect(relayOnly.statusCode).toBe(401);
    // A Standard Webhooks trigger still needs X-Relay-Secret: the skip is the vendor scheme's only.
    await putSecret('STD_HOOK', `whsec_${Buffer.alloc(32, 9).toString('base64')}`);
    await publish(definition('wf_std', { signing_secret: 'STD_HOOK' }));
    const std = await post('wf_std', raw, { 'x-hub-signature-256': sig });
    expect(errorOf(std.body).code).toBe('webhook_secret_missing');
  });

  it('REQ-469: a Stripe delivery verifies over t.body, a stale one is refused, and dedupe keys on the event id', async () => {
    await putSecret('STRIPE_HOOK', 'whsec_stripe_endpoint_secret');
    await publish(
      definition('wf_stripe', {
        signing_secret: 'STRIPE_HOOK',
        signature_scheme: 'stripe',
        dedupe: true,
      }),
    );
    const signed = (raw: string, t: number) => ({
      'stripe-signature': `t=${String(t)},v1=${hmac('sha256', 'whsec_stripe_endpoint_secret', `${String(t)}.${raw}`).toString('hex')}`,
    });
    const now = Math.floor(Date.now() / 1000);
    const raw = '{"id":"evt_42","type":"charge.refunded"}';
    const first = await post('wf_stripe', raw, signed(raw, now));
    expect(first.statusCode, first.body).toBe(202);
    // Stripe's retry is a new signature at a new time over the same event: it replays.
    const retry = await post('wf_stripe', raw, signed(raw, now + 1));
    expect(retry.statusCode).toBe(202);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(runIdOf(retry.body)).toBe(runIdOf(first.body));

    const stale = await post('wf_stripe', raw, signed(raw, now - 600));
    expect(stale.statusCode).toBe(403);
    expect(errorOf(stale.body).message).toContain('5 minutes');
  });

  it('REQ-469: Zendesk and Intercom deliveries verify with their own headers', async () => {
    await putSecret('ZD_HOOK', 'zendesk-signing-secret');
    await publish(definition('wf_zd', { signing_secret: 'ZD_HOOK', signature_scheme: 'zendesk' }));
    const raw = '{"ticket":{"id":12}}';
    const at = new Date().toISOString();
    const zd = await post('wf_zd', raw, {
      'x-zendesk-webhook-signature': hmac(
        'sha256',
        'zendesk-signing-secret',
        `${at}${raw}`,
      ).toString('base64'),
      [ZENDESK_TIMESTAMP_HEADER]: at,
    });
    expect(zd.statusCode, zd.body).toBe(202);

    await putSecret('IC_HOOK', 'intercom-hub-secret');
    await publish(definition('wf_ic', { signing_secret: 'IC_HOOK', signature_scheme: 'intercom' }));
    const ic = await post('wf_ic', raw, {
      'x-hub-signature': `sha1=${hmac('sha1', 'intercom-hub-secret', raw).toString('hex')}`,
    });
    expect(ic.statusCode, ic.body).toBe(202);
  });

  it('REQ-469: each scheme names its own header in the 401', async () => {
    const raw = '{}';
    for (const [id, scheme, header] of [
      ['wf_401_stripe', 'stripe', 'Stripe-Signature is required'],
      ['wf_401_zd', 'zendesk', 'X-Zendesk-Webhook-Signature and its -Timestamp header is required'],
      ['wf_401_ic', 'intercom', 'X-Hub-Signature is required'],
    ] as const) {
      await putSecret(`S_${scheme.toUpperCase()}`, 'any-secret');
      await publish(
        definition(id, { signing_secret: `S_${scheme.toUpperCase()}`, signature_scheme: scheme }),
      );
      const res = await post(id, raw, { 'x-relay-secret': 'relay-hook-secret' });
      expect(res.statusCode, id).toBe(401);
      expect(errorOf(res.body)).toMatchObject({
        code: 'webhook_signature_missing',
        message: header,
      });
    }
  });

  it('REQ-469: with dedupe, a GitHub redelivery replays and an Intercom retry with a new attempt count replays too', async () => {
    await putSecret('GH_DEDUPE', 'gh-dedupe');
    await publish(
      definition('wf_gh_dedupe', {
        signing_secret: 'GH_DEDUPE',
        signature_scheme: 'github',
        dedupe: true,
      }),
    );
    const raw = '{"action":"opened","issue":{"number":8}}';
    const sig = {
      'x-hub-signature-256': `sha256=${hmac('sha256', 'gh-dedupe', raw).toString('hex')}`,
    };
    const first = await post('wf_gh_dedupe', raw, sig);
    const again = await post('wf_gh_dedupe', raw, sig);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(runIdOf(again.body)).toBe(runIdOf(first.body));
    // A different event is a new run.
    const other = '{"action":"opened","issue":{"number":9}}';
    const next = await post('wf_gh_dedupe', other, {
      'x-hub-signature-256': `sha256=${hmac('sha256', 'gh-dedupe', other).toString('hex')}`,
    });
    expect(next.headers['idempotent-replayed']).toBeUndefined();
    expect(runIdOf(next.body)).not.toBe(runIdOf(first.body));

    await putSecret('IC_DEDUPE', 'ic-dedupe');
    await publish(
      definition('wf_ic_dedupe', {
        signing_secret: 'IC_DEDUPE',
        signature_scheme: 'intercom',
        dedupe: true,
      }),
    );
    const signedIc = (body: string) => ({
      'x-hub-signature': `sha1=${hmac('sha1', 'ic-dedupe', body).toString('hex')}`,
    });
    const try1 = '{"type":"notification_event","id":"notif_77","delivery_attempts":1}';
    const try2 = '{"type":"notification_event","id":"notif_77","delivery_attempts":2}';
    const a = await post('wf_ic_dedupe', try1, signedIc(try1));
    expect(a.statusCode, a.body).toBe(202);
    const b = await post('wf_ic_dedupe', try2, signedIc(try2));
    expect(b.statusCode, b.body).toBe(202);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(runIdOf(b.body)).toBe(runIdOf(a.body));
  });

  it('REQ-469: an explicit standard_webhooks scheme still needs X-Relay-Secret', async () => {
    await putSecret('STD_EXPLICIT', `whsec_${Buffer.alloc(32, 3).toString('base64')}`);
    await publish(
      definition('wf_std_explicit', {
        signing_secret: 'STD_EXPLICIT',
        signature_scheme: 'standard_webhooks',
      }),
    );
    const res = await post('wf_std_explicit', '{}', {});
    expect(res.statusCode).toBe(401);
    expect(errorOf(res.body).code).toBe('webhook_secret_missing');
  });

  it('REQ-469: a vendor secret with no active version fails closed with 403', async () => {
    await putSecret('GH_REVOKED', 'gh-revoked');
    await publish(
      definition('wf_gh_revoked', { signing_secret: 'GH_REVOKED', signature_scheme: 'github' }),
    );
    expect((await call('POST', '/secrets/GH_REVOKED/versions/1/revoke')).statusCode).toBe(200);
    const raw = '{}';
    const res = await post('wf_gh_revoked', raw, {
      'x-hub-signature-256': `sha256=${hmac('sha256', 'gh-revoked', raw).toString('hex')}`,
    });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res.body).code).toBe('webhook_signature_invalid');
  });

  it('REQ-469: a vendor run snapshot leaves the scheme out, so an older worker can still run it', async () => {
    await putSecret('GH_SNAP', 'snap');
    await publish(
      definition('wf_gh_snap', { signing_secret: 'GH_SNAP', signature_scheme: 'github' }),
    );
    const raw = '{}';
    const res = await post('wf_gh_snap', raw, {
      'x-hub-signature-256': `sha256=${hmac('sha256', 'snap', raw).toString('hex')}`,
    });
    const row = await h.db
      .selectFrom('runs')
      .select('definition_snapshot')
      .where('id', '=', runIdOf(res.body))
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(row.definition_snapshot)).not.toContain('signature_scheme');
    expect(JSON.stringify(row.definition_snapshot)).toContain('GH_SNAP');
  });

  it('REQ-469: publish refuses an unknown scheme and a scheme without signing_secret', async () => {
    for (const [id, trigger, path] of [
      [
        'wf_bad_scheme',
        { signing_secret: 'GH_HOOK', signature_scheme: 'gitlab' },
        'trigger.signature_scheme',
      ],
      ['wf_no_secret', { signature_scheme: 'github' }, 'trigger.signature_scheme'],
    ] as const) {
      expect((await call('POST', '/workflows', definition(id, trigger))).statusCode).toBe(201);
      const res = await call('POST', `/workflows/${id}/publish`);
      expect(res.statusCode, id).toBe(422);
      expect(JSON.stringify(errorOf(res.body).details)).toContain(path);
    }
  });
});

describe('vendor-signed webhooks and the per-workflow rate limit', () => {
  it('REQ-469: unsigned junk from many addresses never uses up the workflow limit', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
        RELAY_RATE_WINDOW_SECONDS: '60',
        RELAY_RATE_HOOK_IP: '100',
        RELAY_RATE_HOOK_WORKFLOW: '2',
      },
    });
    try {
      const put = (url: string, body: unknown) =>
        h.app.inject({ method: 'PUT', url, headers: JSON_AUTH, payload: JSON.stringify(body) });
      const postAuth = (url: string, body?: unknown) =>
        h.app.inject({
          method: 'POST',
          url,
          headers: body === undefined ? AUTH : JSON_AUTH,
          ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
        });
      expect((await put('/secrets/GH_LIMIT', { value: 'gh-limit' })).statusCode).toBe(201);
      const def = definition('wf_gh_limit', {
        signing_secret: 'GH_LIMIT',
        signature_scheme: 'github',
      });
      expect((await postAuth('/workflows', def)).statusCode).toBe(201);
      expect((await postAuth('/workflows/wf_gh_limit/publish')).statusCode).toBe(200);
      const hook = (n: number, headers: Record<string, string>) =>
        h.app.inject({
          method: 'POST',
          url: '/hooks/wf_gh_limit',
          remoteAddress: `192.0.2.${String(n)}`,
          headers: { 'content-type': 'application/json', ...headers },
          payload: '{}',
        });
      for (let i = 1; i <= 5; i++) {
        expect((await hook(i, {})).statusCode).toBe(401);
        const forged = { 'x-hub-signature-256': `sha256=${'00'.repeat(32)}` };
        expect((await hook(i + 10, forged)).statusCode).toBe(403);
      }
      const good = {
        'x-hub-signature-256': `sha256=${hmac('sha256', 'gh-limit', '{}').toString('hex')}`,
      };
      expect((await hook(30, good)).statusCode).toBe(202);
      expect((await hook(31, good)).statusCode).toBe(202);
      expect((await hook(32, good)).statusCode).toBe(429);
    } finally {
      await h.close();
    }
  });

  it('REQ-469: the graded profile refuses signature_scheme at publish', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'graded' } });
    try {
      const post = (url: string, body?: unknown) =>
        h.app.inject({
          method: 'POST',
          url,
          headers: body === undefined ? AUTH : JSON_AUTH,
          ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
        });
      const def = definition('wf_graded_vendor', {
        signing_secret: 'GH_HOOK',
        signature_scheme: 'github',
      });
      expect((await post('/workflows', def)).statusCode).toBe(201);
      const res = await post('/workflows/wf_graded_vendor/publish');
      expect(res.statusCode).toBe(422);
      expect(errorOf(res.body).code).toBe('unknown_trigger_config');
    } finally {
      await h.close();
    }
  });
});
