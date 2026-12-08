import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EnvironmentResponse,
  ErrorBody,
  PromotionBundle,
  PromotionPreview,
  Workflow,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createWorkflowGitSourceRepository,
  DEFAULT_SCOPE,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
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
    const bundle = await exportOf(dev, id);
    const taken = await unset.app.inject({
      method: 'POST',
      url: `/workflows/${id}/promotions/preview`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ bundle: PromotionBundle.parse(JSON.parse(bundle.body)) }),
    });
    expect(taken.statusCode, taken.body).toBe(409);
    expect(errorOf(taken.body).code).toBe('environment_not_set');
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

describe('promotion preview and publish on the target (production, RELAY_PROMOTIONS)', () => {
  let dev: ApiHarness;
  let staging: ApiHarness;
  beforeAll(async () => {
    [dev, staging] = await Promise.all([
      startApi({ env: { ...PROD_ENV, RELAY_ENVIRONMENT: 'dev' } }),
      startApi({
        env: { ...PROD_ENV, RELAY_ENVIRONMENT: 'staging', RELAY_GIT_WORKFLOWS: 'true' },
      }),
    ]);
  }, 60_000);
  afterAll(async () => {
    await Promise.all([dev.close(), staging.close()]);
  });

  const post = (
    h: ApiHarness,
    url: string,
    body: unknown,
    headers: Record<string, string> = JSON_AUTH,
  ) => h.app.inject({ method: 'POST', url, headers, payload: JSON.stringify(body) });
  const bundleOf = async (id: string, version: number) => {
    const res = await exportOf(dev, id, version);
    expect(res.statusCode, res.body).toBe(200);
    return PromotionBundle.parse(JSON.parse(res.body));
  };
  const preview = async (bundle: PromotionBundle) => {
    const res = await post(staging, `/workflows/${bundle.definition.id}/promotions/preview`, {
      bundle,
    });
    expect(res.statusCode, res.body).toBe(200);
    return PromotionPreview.parse(JSON.parse(res.body));
  };
  const publish = (
    bundle: PromotionBundle,
    rest: Record<string, unknown>,
    headers: Record<string, string> = JSON_AUTH,
  ) =>
    post(
      staging,
      `/workflows/${bundle.definition.id}/promotions/publish`,
      { bundle, ...rest },
      headers,
    );

  it('REQ-590: a new workflow previews its changes and missing names, then publishes once they exist', async () => {
    const id = await published(
      dev,
      def('wf_promote_new', { Authorization: { $secret: 'CHARGE_TOKEN' } }),
    );
    const bundle = await bundleOf(id, 1);
    const first = await preview(bundle);
    expect(first).toMatchObject({
      workflow_id: id,
      from_environment: 'dev',
      to_environment: 'staging',
      serving_version: null,
      needs: { secrets: [{ name: 'CHARGE_TOKEN', present: false }], connections: [] },
      managed_in_git: false,
      needs_webhook_secret: true,
      ready: false,
    });
    expect(first.changes.some((c) => c.path[0] === 'nodes')).toBe(true);

    const missing = await publish(bundle, {
      expected_version: null,
      webhook_secret: 'w'.repeat(24),
    });
    expect(missing.statusCode, missing.body).toBe(422);
    expect(errorOf(missing.body).message).toMatch(/no secret CHARGE_TOKEN/);

    const put = await staging.app.inject({
      method: 'PUT',
      url: '/secrets/CHARGE_TOKEN',
      headers: JSON_AUTH,
      payload: JSON.stringify({ value: 'staging-token' }),
    });
    expect(put.statusCode, put.body).toBe(201);
    expect((await preview(bundle)).needs.secrets).toEqual([
      { name: 'CHARGE_TOKEN', present: true },
    ]);
    const noSecret = await publish(bundle, { expected_version: null });
    expect(noSecret.statusCode, noSecret.body).toBe(400);
    const ok = await publish(bundle, { expected_version: null, webhook_secret: 'w'.repeat(24) });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(Workflow.parse(JSON.parse(ok.body))).toMatchObject({ id, status: 'published' });

    const audit = await staging.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_id', '=', id)
      .orderBy('id')
      .execute();
    expect(audit.map((a) => a.action)).toEqual(['created', 'published', 'promotion_published']);
    expect(audit[2]?.summary).toEqual({
      from_environment: 'dev',
      to_environment: 'staging',
      source_version: 1,
      exported_by: 'demo_token',
      definition_sha256: bundle.definition_sha256,
      new_version: 1,
    });
  });

  it('REQ-590: an update keeps the target webhook secret and is refused when the serving version moved', async () => {
    const body = def('wf_promote_upd', {});
    const id = await published(dev, body);
    const v1 = await bundleOf(id, 1);
    expect(
      (await publish(v1, { expected_version: null, webhook_secret: 's'.repeat(24) })).statusCode,
    ).toBe(200);

    const edit = await dev.app.inject({
      method: 'PUT',
      url: `/workflows/${id}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ ...body, name: 'Charge on order, v2' }),
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(
      (await dev.app.inject({ method: 'POST', url: `/workflows/${id}/publish`, headers: AUTH }))
        .statusCode,
    ).toBe(200);
    const v2 = await bundleOf(id, 2);
    const seen = await preview(v2);
    expect(seen).toMatchObject({ serving_version: 1, needs_webhook_secret: false, ready: true });
    expect(seen.changes).toEqual([
      { path: ['name'], kind: 'changed', before: 'Charge on order', after: 'Charge on order, v2' },
    ]);

    const stale = await publish(v2, { expected_version: 2 });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale.body).code).toBe('workflow_changed');
    const ok = await publish(v2, { expected_version: 1 });
    expect(ok.statusCode, ok.body).toBe(200);
    const row = await staging.db
      .selectFrom('workflows')
      .select(['definition', 'published_version'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.published_version).toBe(2);
    expect(JSON.stringify(row.definition)).toContain('s'.repeat(24));
    const actions = await staging.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', id)
      .orderBy('id')
      .execute();
    expect(actions.map((a) => a.action)).toEqual([
      'created',
      'published',
      'promotion_published',
      'updated',
      'published',
      'promotion_published',
    ]);

    // Promoting the same version again with a new secret replaces the stored one.
    const rotated = await publish(v2, { expected_version: 2, webhook_secret: 'r'.repeat(24) });
    expect(rotated.statusCode, rotated.body).toBe(200);
    const after = await staging.db
      .selectFrom('workflows')
      .select('definition')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(after.definition)).toContain('r'.repeat(24));
    expect(JSON.stringify(after.definition)).not.toContain('s'.repeat(24));
  });

  it('REQ-590: names come from the definition, not the bundle lists, and a credential value or a Git link refuses', async () => {
    const id = await published(
      dev,
      def('wf_promote_names', { Authorization: { $secret: 'NAMES_TOKEN' } }),
    );
    const bundle = await bundleOf(id, 1);
    const emptied = { ...bundle, needs: { secrets: [], connections: [] } };
    const seen = await preview(emptied);
    expect(seen.needs.secrets).toEqual([{ name: 'NAMES_TOKEN', present: false }]);
    expect(seen.ready).toBe(false);
    const refused = await publish(emptied, {
      expected_version: null,
      webhook_secret: 'n'.repeat(24),
    });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorOf(refused.body)).toMatchObject({ code: 'promotion_refused' });
    expect(errorOf(refused.body).message).toMatch(/no secret NAMES_TOKEN/);

    // A definition written by hand with a value in a credential header, hashed to match.
    const literal = {
      ...bundle.definition,
      nodes: bundle.definition.nodes.map((n) => ({
        ...n,
        params: { ...n.params, headers: { Authorization: 'Bearer raw-value' } },
      })),
    };
    const forged = {
      ...bundle,
      definition: literal,
      definition_sha256: createHash('sha256').update(canonicalJson(literal)).digest('hex'),
    };
    const cred = await publish(forged, {
      expected_version: null,
      webhook_secret: 'n'.repeat(24),
    });
    expect(cred.statusCode, cred.body).toBe(422);
    expect(errorOf(cred.body).details?.[0]?.path).toMatch(/^body\.bundle\.definition\.nodes/);

    const plain = await published(dev, def('wf_promote_git', {}));
    const linked = await bundleOf(plain, 1);
    expect(
      (await publish(linked, { expected_version: null, webhook_secret: 'g'.repeat(24) }))
        .statusCode,
    ).toBe(200);
    await createWorkflowGitSourceRepository(staging.db, DEFAULT_SCOPE).put(
      plain,
      {
        repository: 'https://github.com/example/flows',
        path: 'relay/wf_promote_git.json',
        ref: 'main',
        commitSha: 'a'.repeat(40),
      },
      'test',
    );
    expect((await preview(linked)).managed_in_git).toBe(true);
    const viaGit = await publish(
      linked,
      { expected_version: 1 },
      { ...JSON_AUTH, 'relay-git-commit': 'b'.repeat(40) },
    );
    expect(viaGit.statusCode, viaGit.body).toBe(409);
    expect(errorOf(viaGit.body).code).toBe('workflow_managed_in_git');
  });

  it('REQ-590: an altered bundle, one from a later environment, the wrong path or a key that cannot decide approvals is refused', async () => {
    const id = await published(dev, def('wf_promote_bad', {}));
    const bundle = await bundleOf(id, 1);
    const altered = { ...bundle, definition: { ...bundle.definition, name: 'Changed in transit' } };
    const a = await post(staging, `/workflows/${id}/promotions/preview`, { bundle: altered });
    expect(a.statusCode, a.body).toBe(422);
    expect(errorOf(a.body).details?.[0]?.path).toBe('body.bundle.definition_sha256');

    const backwards = { ...bundle, source: { ...bundle.source, environment: 'prod' } };
    const b = await post(staging, `/workflows/${id}/promotions/preview`, { bundle: backwards });
    expect(b.statusCode, b.body).toBe(422);
    expect(errorOf(b.body).message).toMatch(/later environment/);
    const same = { ...bundle, source: { ...bundle.source, environment: 'staging' } };
    const c = await post(staging, `/workflows/${id}/promotions/publish`, {
      bundle: same,
      expected_version: null,
    });
    expect(c.statusCode, c.body).toBe(422);
    expect(errorOf(c.body).message).toMatch(/later environment/);

    const wrong = await post(staging, '/workflows/wf_other/promotions/preview', { bundle });
    expect(wrong.statusCode).toBe(400);

    const k = mintApiKey('test');
    await createApiKeyRepository(staging.db, DEFAULT_SCOPE).create({
      id: 'key_promoter',
      name: 'promoter',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: ['workflows:read', 'workflows:write'],
      createdByUserId: null,
      expiresAt: null,
    });
    const byKey = await publish(
      bundle,
      { expected_version: null, webhook_secret: 'k'.repeat(24) },
      { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' },
    );
    expect(byKey.statusCode, byKey.body).toBe(403);
    expect(errorOf(byKey.body).message).toMatch(/decide approvals/);
  });
});
