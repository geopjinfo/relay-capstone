import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EnvironmentResponse, ErrorBody, PromotionBundle, Workflow } from '@relay/contract';
import { canonicalJson } from '../../../src/lib/canonical-json.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-590, D-1700: a deployment names its environment, and a published version leaves it as a
// bundle with names only.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const PROD_ENV = {
  RELAY_PROFILE: 'production',
  RELAY_PROMOTIONS: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_CONNECTIONS: 'true',
  RELAY_EXT_CATALOG: 'true',
  RELAY_AGENT_NODE: 'true',
};

const def = (id: string, headers: Record<string, unknown>) => ({
  id,
  name: 'Charge on order',
  trigger: { type: 'webhook', secret: 'whsec-source-only-1234567890' },
  entry: 'charge',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'charge',
      type: 'http_request',
      params: { method: 'POST', url: 'https://payments.example.com/charge', headers, body: {} },
      next: null,
    },
  ],
});

async function published(h: ApiHarness, body: unknown): Promise<string> {
  const created = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
  expect(created.statusCode, created.body).toBe(201);
  const id = Workflow.parse(JSON.parse(created.body)).id;
  const pub = await h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/publish`,
    headers: AUTH,
  });
  expect(pub.statusCode, pub.body).toBe(200);
  return id;
}

const exportOf = (h: ApiHarness, id: string, version = 1) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/versions/${String(version)}/export`,
    headers: AUTH,
  });

describe('promotion export (production, RELAY_PROMOTIONS)', () => {
  let dev: ApiHarness;
  let unset: ApiHarness;
  let graded: ApiHarness;
  let off: ApiHarness;
  beforeAll(async () => {
    [dev, unset, graded, off] = await Promise.all([
      startApi({ env: { ...PROD_ENV, RELAY_ENVIRONMENT: 'dev' } }),
      startApi({ env: PROD_ENV }),
      startApi({ env: { RELAY_ENVIRONMENT: 'dev' } }),
      startApi({ env: { RELAY_PROFILE: 'production', RELAY_ENVIRONMENT: 'dev' } }),
    ]);
  }, 60_000);
  afterAll(async () => {
    await Promise.all([dev.close(), unset.close(), graded.close(), off.close()]);
  });

  it('REQ-590: the deployment names its environment, or null when RELAY_ENVIRONMENT is unset', async () => {
    const named = await dev.app.inject({ method: 'GET', url: '/environment', headers: AUTH });
    expect(named.statusCode, named.body).toBe(200);
    expect(EnvironmentResponse.parse(JSON.parse(named.body))).toEqual({ environment: 'dev' });
    const none = await unset.app.inject({ method: 'GET', url: '/environment', headers: AUTH });
    expect(EnvironmentResponse.parse(JSON.parse(none.body))).toEqual({ environment: null });
  });

  it('REQ-590: an exported version carries names only, no webhook secret, and a hash of what it carries', async () => {
    const id = await published(dev, {
      ...def('wf_promote_ok', {
        Authorization: { $secret: 'CHARGE_TOKEN' },
        'X-Api-Key': { $connection: 'payments' },
        'X-Trace': 'relay',
      }),
      trigger: {
        type: 'webhook',
        secret: 'whsec-source-only-1234567890',
        signing_secret: 'ORDERS_SIGNING',
      },
    });
    const res = await exportOf(dev, id);
    expect(res.statusCode, res.body).toBe(200);
    const bundle = PromotionBundle.parse(JSON.parse(res.body));
    expect(bundle.format).toBe('relay.promotion/1');
    expect(bundle.source).toMatchObject({
      environment: 'dev',
      workflow_id: id,
      version: 1,
      exported_by: 'demo_token',
    });
    // The webhook secret is a value and stays; the signing secret is a store name and travels.
    expect(bundle.definition.trigger).toEqual({
      type: 'webhook',
      signing_secret: 'ORDERS_SIGNING',
    });
    expect(res.body).not.toContain('whsec-source-only');
    expect(bundle.needs).toEqual({
      secrets: ['CHARGE_TOKEN', 'ORDERS_SIGNING'],
      connections: ['payments'],
    });
    expect(bundle.definition_sha256).toBe(
      createHash('sha256').update(canonicalJson(bundle.definition)).digest('hex'),
    );
    const audit = await dev.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_id', '=', id)
      .where('action', '=', 'promotion_exported')
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.summary).toEqual({
      version: 1,
      environment: 'dev',
      definition_sha256: bundle.definition_sha256,
    });
  });

  it('REQ-590: a credential held as a value is refused at any depth, naming each place', async () => {
    const id = await published(dev, {
      ...def('wf_promote_literal', { authorization: 'Bearer abc123' }),
      nodes: [
        {
          id: 'charge',
          type: 'http_request',
          params: {
            method: 'POST',
            url: 'https://payments.example.com/charge?api_key=qwe789&token={{trigger.body.cursor}}',
            query: { key: 'AIzaLiteral55', cursor: 'x', token: '{{trigger.body.next}}' },
            headers: { authorization: 'Bearer abc123', 'X-Trace': 'relay' },
            body: {},
          },
          next: null,
        },
      ],
    });
    const res = await exportOf(dev, id);
    expect(res.statusCode, res.body).toBe(422);
    const err = errorOf(res.body);
    expect(err.code).toBe('promotion_refused');
    expect(err.details?.map((d) => d.path)).toEqual([
      'nodes.0.params.url',
      'nodes.0.params.query.key',
      'nodes.0.params.headers.authorization',
    ]);
    expect(res.body).not.toContain('AIzaLiteral55');
    expect(res.body).not.toContain('abc123');
    expect(res.body).not.toContain('qwe789');

    // An agent tool's request headers sit deeper and are literal text only (D-1473).
    const agent = await published(dev, {
      id: 'wf_promote_agent',
      name: 'Agent with a tool',
      trigger: { type: 'manual' },
      entry: 'agent',
      limits: { max_steps: 10 },
      nodes: [
        {
          id: 'agent',
          type: 'agent',
          params: {
            prompt: 'Look up {{trigger.body.order_id}}',
            output_schema: {
              type: 'object',
              properties: { total: { type: 'number' } },
              required: ['total'],
            },
            tools: {
              lookup_order: {
                description: 'Reads an order.',
                input_schema: {
                  type: 'object',
                  properties: { order_id: { type: 'string' } },
                  required: ['order_id'],
                  additionalProperties: false,
                },
                request: {
                  method: 'GET',
                  url: 'https://orders.example.com/orders',
                  headers: { Authorization: 'Bearer sk_tool_secret' },
                },
              },
            },
          },
          next: null,
        },
      ],
    });
    const nested = await exportOf(dev, agent);
    expect(nested.statusCode, nested.body).toBe(422);
    expect(errorOf(nested.body).details?.map((d) => d.path)).toEqual([
      'nodes.0.params.tools.lookup_order.request.headers.Authorization',
    ]);
    expect(nested.body).not.toContain('sk_tool_secret');
  });

  it('REQ-590: an unknown version is 404, and export needs RELAY_ENVIRONMENT', async () => {
    const id = await published(dev, def('wf_promote_404', {}));
    expect((await exportOf(dev, id, 9)).statusCode).toBe(404);
    const missing = await exportOf(dev, 'wf_nope');
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
    const elsewhere = await published(unset, def('wf_promote_unset', {}));
    const res = await exportOf(unset, elsewhere);
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res.body).code).toBe('environment_not_set');
  });

  it('REQ-590: graded, and production without RELAY_PROMOTIONS, have no promotion routes', async () => {
    for (const h of [graded, off]) {
      expect(
        (await h.app.inject({ method: 'GET', url: '/environment', headers: AUTH })).statusCode,
      ).toBe(404);
      expect((await exportOf(h, 'wf_support_triage')).statusCode).toBe(404);
    }
  });
});
