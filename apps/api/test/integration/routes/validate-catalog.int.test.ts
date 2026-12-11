import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCheckFirst,
  CatalogResponse,
  ErrorBody,
  JsonObject,
  ValidateResponse,
  Workflow,
} from '@relay/contract';
import {
  AUTH,
  catalogJson,
  seedsJson,
  startApi,
  type ApiHarness,
} from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    // Limits off: the fixtures rely on publish's limit_not_enforced warning, which production's
    // default enforcement (REQ-276) silences.
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_ENFORCE_LIMITS: 'false' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

function seeds(): Record<string, unknown>[] {
  const file = JsonObject.parse(seedsJson)['workflows'];
  if (!Array.isArray(file)) throw new Error('seed file has no workflows array');
  return file.map((w) => JsonObject.parse(w));
}

const base = (id: string, nodes: unknown[], entry = 'a'): Record<string, unknown> => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry,
  limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes,
});

// Each fails or warns at publish in its own way: an unknown type, a missing required param and a
// dangling edge, and a side effect behind no approval with a limit publish doesn't enforce.
const FIXTURES: Record<string, unknown>[] = [
  base('wf_v_unknown_type', [{ id: 'a', type: 'teleport', params: {}, next: null }]),
  base('wf_v_missing_param', [
    { id: 'a', type: 'notify', params: { channel: 'chat', to: '#x' }, next: 'ghost' },
  ]),
  base('wf_v_warns', [
    { id: 'a', type: 'order_action', params: { action: 'refund', order_id: 'ord_1' }, next: null },
  ]),
];

/** The part of a validate finding publish also gives: code, path and message. */
const publishPart = (f: { code: string; path: string; message: string }) => ({
  code: f.code,
  path: f.path,
  message: f.message,
});

/** What publish answers for a definition: its 422 details, or its 200 warnings. */
async function publishOutcome(h: ApiHarness, definition: Record<string, unknown>) {
  const id = `${String(definition['id'])}_pub`;
  expect((await post(h, '/workflows', { ...definition, id })).statusCode).toBe(201);
  const res = await post(h, `/workflows/${id}/publish`);
  if (res.statusCode === 200) {
    const wf = Workflow.parse(JSON.parse(res.body));
    return { valid: true, errors: [], warnings: wf.warnings ?? [] };
  }
  expect(res.statusCode).toBe(422);
  return {
    valid: false,
    errors: ErrorBody.parse(JSON.parse(res.body)).error.details ?? [],
    warnings: null,
  };
}

describe('validate and catalog endpoints', () => {
  it('REQ-222: validate answers what publish would, for every seed and fixture', async () => {
    for (const definition of [...seeds(), ...FIXTURES]) {
      const res = await post(prod, '/workflows/validate', definition);
      expect(res.statusCode, String(definition['id'])).toBe(200);
      const got = ValidateResponse.parse(JSON.parse(res.body));
      const published = await publishOutcome(prod, definition);
      expect(got.valid, String(definition['id'])).toBe(published.valid);
      // REQ-312 adds locations; what publish says is the same, field for field and in order.
      expect(got.errors.map(publishPart), String(definition['id'])).toEqual(published.errors);
      if (published.warnings !== null) {
        expect(got.warnings.map(publishPart)).toEqual(published.warnings);
      }
    }
    // The fixtures really cover a failure and a warning, so the comparison above isn't vacuous.
    const unknown = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', FIXTURES[0])).body),
    );
    expect(unknown.valid).toBe(false);
    expect(unknown.errors.length).toBeGreaterThan(0);
    const warns = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', FIXTURES[2])).body),
    );
    expect(warns.valid).toBe(true);
    expect(warns.warnings.length).toBeGreaterThan(0);
  });

  it('REQ-573: validate lints a templated url host, and publish answers the same as without lint', async () => {
    const hosted = base('wf_v_templated_host', [
      {
        id: 'a',
        type: 'http_request',
        params: { method: 'GET', url: 'https://{{trigger.body.host}}/orders' },
        next: null,
      },
    ]);
    const got = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', hosted)).body),
    );
    expect(got.lint).toEqual([
      {
        code: 'templated_url_origin',
        path: 'nodes.0.params.url',
        node_id: 'a',
        field: 'url',
        message: got.lint[0]?.message,
      },
    ]);
    // Publishable, and publish answers exactly what validate does without the lint.
    const published = await publishOutcome(prod, hosted);
    expect(got.valid).toBe(true);
    expect(published.valid).toBe(true);
    expect(got.errors).toEqual([]);
    expect(got.warnings.map(publishPart)).toEqual(published.warnings);
    // A literal origin with a templated path has nothing to say.
    const pathOnly = base('wf_v_templated_path', [
      {
        id: 'a',
        type: 'http_request',
        params: { method: 'GET', url: 'https://api.example.test/orders/{{trigger.body.id}}' },
        next: null,
      },
    ]);
    const clean = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', pathOnly)).body),
    );
    expect(clean.lint).toEqual([]);
  });

  it('REQ-481: validate lints a send that may repeat with no lookup in front, and stops once one is added', async () => {
    const send = (id: string, url: string) => ({
      id,
      type: 'http_request',
      params: { method: 'POST', url, body: { ref: 'r1' } },
      next: null,
    });
    const lintOf = async (definition: Record<string, unknown>) =>
      ValidateResponse.parse(JSON.parse((await post(prod, '/workflows/validate', definition)).body))
        .lint;
    const unknown = base('wf_v_unprotected', [send('a', 'https://crm.example.test/notes')]);
    expect(await lintOf(unknown)).toEqual([
      {
        code: 'unprotected_send',
        path: 'nodes.0',
        node_id: 'a',
        field: null,
        message:
          'May repeat, not known: the target may act twice if this step is sent again, and no lookup checks first; add a GET lookup and a condition in front of it (check-before-send)',
      },
    ]);
    // Slack's APIs take no key: may repeat. Stripe dedupes on the key, and notify is Relay's own.
    const slack = base('wf_v_slack_send', [send('a', 'https://slack.com/api/chat.postMessage')]);
    expect((await lintOf(slack)).map((l) => [l.code, l.message.split(':')[0]])).toEqual([
      ['unprotected_send', 'May repeat'],
    ]);
    const stripe = base('wf_v_stripe_send', [send('a', 'https://api.stripe.com/v1/refunds')]);
    expect(await lintOf(stripe)).toEqual([]);
    expect(await lintOf(FIXTURES[2] ?? {})).toEqual([]);

    const checked = addCheckFirst(
      { ...unknown, entry: 'a', nodes: [send('a', 'https://crm.example.test/notes')] },
      'a',
      {
        url: 'https://crm.example.test/notes?ref=r1',
        field: 'body.count',
        op: 'equals',
        value: '0',
      },
    );
    if (!checked.ok) throw new Error(checked.reason);
    expect(await lintOf({ ...checked.definition })).toEqual([]);
    // Lint never changes what publish answers.
    const published = await publishOutcome(prod, unknown);
    expect(published.valid).toBe(true);
  });

  it('REQ-312: errors, warnings and lint carry the node id and field they point at', async () => {
    const missing = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', FIXTURES[1])).body),
    );
    expect(missing.errors.map((e) => [e.code, e.path, e.node_id, e.field])).toEqual([
      ['missing_required_param', 'nodes.0.params.message', 'a', 'message'],
      ['dangling_reference', 'nodes.0.next', 'a', 'next'],
    ]);
    const limits = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', FIXTURES[2])).body),
    );
    expect(limits.warnings.find((w) => w.path === 'limits.timeout_seconds')).toMatchObject({
      node_id: null,
      field: 'timeout_seconds',
    });
  });

  it('REQ-312: an approval warning names the shortest run that reaches the node', async () => {
    const def = base('wf_v_witness', [
      {
        id: 'a',
        type: 'condition',
        params: { left: '1', op: 'equals', right: '1' },
        on_true: 'g',
        on_false: 'r',
      },
      { id: 'g', type: 'approval', params: { message: 'ok?' }, next: 'r' },
      { id: 'r', type: 'order_action', params: { action: 'refund', order_id: 'o' }, next: null },
    ]);
    const got = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', def)).body),
    );
    expect(got.warnings.find((w) => w.code === 'approval_path_missing')).toMatchObject({
      path: 'nodes.2',
      node_id: 'r',
      field: null,
      path_node_ids: ['a', 'r'],
    });
    expect(got.warnings.find((w) => w.code === 'limit_not_enforced')).not.toHaveProperty(
      'path_node_ids',
    );
  });

  it('REQ-312: the builder lint comes through validate, and publish never gives it', async () => {
    const def = base('wf_v_lint312', [
      { id: 'a', type: 'approval', params: { message: 'Refund?' }, next: 'b' },
      {
        id: 'b',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
        next: 'c',
      },
      {
        id: 'c',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: '{{nodes.b.output.refund_id}}' },
        next: null,
      },
      { id: 'z', type: 'delay', params: { seconds: 1 }, next: null },
    ]);
    const got = ValidateResponse.parse(
      JSON.parse((await post(prod, '/workflows/validate', def)).body),
    );
    expect(got.lint.map((l) => [l.code, l.node_id, l.field])).toEqual([
      // The catalog says order_action answers status and reference_id (REQ-311).
      ['template_unknown_field', 'c', 'message'],
      ['approval_context_missing', 'b', 'order_id'],
      ['unreachable_node', 'z', null],
    ]);
    const published = await publishOutcome(prod, def);
    expect(published.valid).toBe(true);
    expect(JSON.stringify(published)).not.toMatch(/approval_context_missing|unreachable_node/);
  });

  it('REQ-222: validate stores nothing, and takes an id that is already in use', async () => {
    const definition = base('wf_v_never_stored', [
      { id: 'a', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' }, next: null },
    ]);
    expect((await post(prod, '/workflows/validate', definition)).statusCode).toBe(200);
    const get = await prod.app.inject({
      method: 'GET',
      url: '/workflows/wf_v_never_stored',
      headers: AUTH,
    });
    expect(get.statusCode).toBe(404);
    // Validate checks the definition, not the store, so a taken id is not a 409 here.
    expect((await post(prod, '/workflows', definition)).statusCode).toBe(201);
    expect((await post(prod, '/workflows/validate', definition)).statusCode).toBe(200);
  });

  it('REQ-222: a body that is not a definition is a 400, as on create', async () => {
    const res = await post(prod, '/workflows/validate', { id: 'x', nodes: 'no' });
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
  });

  it('REQ-222: the catalog is the pack file as read, with no extension unless RELAY_EXT_CATALOG is on', async () => {
    const res = await prod.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const body = CatalogResponse.parse(JSON.parse(res.body));
    expect(body.pack).toEqual(catalogJson);
    expect(body.extension).toBeNull();
  });

  it('REQ-311: the catalog adds derived schemas and labels, and keeps the pack file byte for byte', async () => {
    const res = await prod.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const raw = JsonObject.parse(JSON.parse(res.body));
    // Byte for byte: the pack member serialises exactly as the file parses.
    expect(JSON.stringify(raw['pack'])).toBe(JSON.stringify(catalogJson));
    const body = CatalogResponse.parse(raw);
    expect(body.version).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body.nodes.map((n) => n.type)).toEqual([
      'http_request',
      'condition',
      'delay',
      'notify',
      'ai',
      'approval',
      'order_action',
    ]);
    expect(body.triggers.map((t) => t.type)).toEqual(['webhook', 'schedule', 'manual']);
    const notify = body.nodes.find((n) => n.type === 'notify');
    expect(notify).toMatchObject({
      source: 'pack',
      side_effect: true,
      templatable: ['to', 'subject', 'message'],
      ui: { name: 'Send a message', category: 'app' },
    });
    expect(notify?.params_schema).toMatchObject({
      required: ['channel', 'to', 'message'],
      additionalProperties: false,
    });
    expect(body.nodes.every((n) => n.ui !== null)).toBe(true);
  });

  it('REQ-311: graded still has no catalog route', async () => {
    const res = await graded.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(res.statusCode).toBe(404);
  });

  it('REQ-222: both routes need a credential', async () => {
    const validate = await prod.app.inject({
      method: 'POST',
      url: '/workflows/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    const catalog = await prod.app.inject({ method: 'GET', url: '/catalog' });
    expect([validate.statusCode, catalog.statusCode]).toEqual([401, 401]);
  });

  it('REQ-222: under the graded profile neither route exists, so the v1 route set is unchanged', async () => {
    const validate = await post(graded, '/workflows/validate', seeds()[0]);
    const catalog = await graded.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect([validate.statusCode, catalog.statusCode]).toEqual([404, 404]);
  });
});

describe('validate send lint with connections (REQ-481)', () => {
  it('REQ-481: a send through a connection is linted by what the connection declares now', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_CONNECTIONS: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 4).toString('base64'),
      },
    });
    try {
      const putConnection = (idempotency: string) =>
        h.app.inject({
          method: 'PUT',
          url: '/connections/CRM',
          headers: JSON_HEADERS,
          payload: JSON.stringify({
            type: 'bearer',
            config: {},
            secrets: { token: 'tok_test_only' },
            allowed_origins: ['https://crm.example'],
            idempotency,
          }),
        });
      const def = base('wf_v_conn_send', [
        {
          id: 'a',
          type: 'http_request',
          params: {
            method: 'POST',
            url: 'https://crm.example/notes',
            headers: { Authorization: { $connection: 'CRM' } },
            body: { note: 'hi' },
          },
          next: null,
        },
      ]);
      const codes = async () =>
        ValidateResponse.parse(
          JSON.parse((await post(h, '/workflows/validate', def)).body),
        ).lint.map((l) => [l.code, l.message.split(':')[0]]);
      expect((await putConnection('not_honoured')).statusCode).toBe(201);
      expect(await codes()).toEqual([['unprotected_send', 'May repeat']]);
      expect((await putConnection('honoured')).statusCode).toBe(201);
      expect(await codes()).toEqual([]);
      expect((await putConnection('unknown')).statusCode).toBe(201);
      expect(await codes()).toEqual([['unprotected_send', 'May repeat, not known']]);
    } finally {
      await h.close();
    }
  });
});

describe('validate http_request fields lint (REQ-465, #1271)', () => {
  const def = (response: Record<string, unknown> | undefined, read: string) =>
    base('wf_v_http_fields', [
      {
        id: 'a',
        type: 'http_request',
        params: {
          method: 'GET',
          url: 'https://api.example/orders',
          ...(response === undefined ? {} : { response }),
        },
        next: 'b',
      },
      {
        id: 'b',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: read },
        next: null,
      },
    ]);
  const check = async (
    h: ApiHarness,
    response: Record<string, unknown> | undefined = { order_id: '/data/id' },
    read = '{{nodes.a.output.fields.ordr_id}}',
  ) => {
    const got = ValidateResponse.parse(
      JSON.parse((await post(h, '/workflows/validate', def(response, read))).body),
    );
    return {
      errors: got.errors.map((e) => [e.code, e.path]),
      lint: got.lint.map((l) => [l.code, l.node_id, l.field]),
    };
  };

  describe('with RELAY_CONNECTIONS on', () => {
    let on: ApiHarness;
    beforeAll(async () => {
      on = await startApi({
        env: {
          RELAY_PROFILE: 'production',
          RELAY_SECRETS: 'true',
          RELAY_CONNECTIONS: 'true',
          RELAY_SECRETS_KEK: Buffer.alloc(32, 4).toString('base64'),
        },
      });
    });
    afterAll(async () => {
      await on.close();
    });

    it('REQ-465: with RELAY_CONNECTIONS on, a read of a key the mapping lacks is linted', async () => {
      expect(await check(on)).toEqual({
        errors: [],
        lint: [['template_unknown_field', 'b', 'message']],
      });
    });

    // The api's own catalog, not a copied output list, decides these two (#1284).
    it('REQ-465: with RELAY_CONNECTIONS on, a read of a mapped key is clean', async () => {
      expect(
        await check(on, { order_id: '/data/id' }, '{{nodes.a.output.fields.order_id}}'),
      ).toEqual({ errors: [], lint: [] });
    });

    it('REQ-465: with RELAY_CONNECTIONS on, a fields read from a step with no mapping is linted', async () => {
      expect(await check(on, undefined, '{{nodes.a.output.fields.x}}')).toEqual({
        errors: [],
        lint: [['template_unknown_field', 'b', 'message']],
      });
    });
  });

  it('REQ-465: with RELAY_CONNECTIONS off, response is unknown and the read goes unlinted', async () => {
    expect(await check(prod)).toEqual({
      errors: [['unknown_param', 'nodes.0.params.response']],
      lint: [],
    });
  });
});
