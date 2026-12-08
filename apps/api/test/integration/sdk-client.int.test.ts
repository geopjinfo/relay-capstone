import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approval,
  checkDefinition,
  condition,
  createRelayClient,
  defineWorkflow,
  manual,
  notify,
  ref,
  step,
  type RelayClient,
} from '@relay/sdk';
import { TOKEN, startApi, type ApiHarness } from '../support/api-harness.js';

let h: ApiHarness;
let client: RelayClient;

const httpMethod = (m: string): 'GET' | 'POST' | 'PUT' | 'DELETE' =>
  m === 'POST' ? 'POST' : m === 'PUT' ? 'PUT' : m === 'DELETE' ? 'DELETE' : 'GET';

/** fetch over Fastify's inject, so the generated client runs against the real routes. */
async function injectFetch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const body = request.method === 'GET' ? undefined : await request.text();
  const res = await h.app.inject({
    method: httpMethod(request.method),
    url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers.entries()),
    ...(body === undefined || body === '' ? {} : { payload: body }),
  });
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
  }
  const empty = res.statusCode === 204 || res.body === '';
  return new Response(empty ? null : res.body, { status: res.statusCode, headers });
}

beforeAll(async () => {
  h = await startApi({ env: { RELAY_PROFILE: 'production' } });
  client = createRelayClient({ baseUrl: 'http://relay.test/', token: TOKEN, fetch: injectFetch });
});
afterAll(async () => {
  await h.close();
});

const definition = {
  id: 'wf_sdk',
  name: 'SDK',
  trigger: { type: 'manual' as const },
  entry: 'say',
  limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes: [
    {
      id: 'say',
      type: 'notify',
      params: { channel: 'chat', to: '#sdk', message: 'hi' },
      next: null,
    },
  ],
};

describe('generated client', () => {
  it('REQ-228: creates, validates, publishes, triggers and reads a run through typed calls', async () => {
    const created = await client.POST('/workflows', { body: definition });
    expect(created.response.status).toBe(201);
    expect(created.data?.status).toBe('draft');

    const checked = await client.POST('/workflows/validate', { body: definition });
    expect(checked.data).toMatchObject({ valid: true, errors: [] });

    // Publish takes no body; the document declares it as an empty object or null.
    const published = await client.POST('/workflows/{workflowId}/publish', {
      params: { path: { workflowId: 'wf_sdk' } },
      body: null,
    });
    expect(published.data?.status).toBe('published');

    const versions = await client.GET('/workflows/{workflowId}/versions', {
      params: { path: { workflowId: 'wf_sdk' }, query: { limit: '10' } },
    });
    expect(versions.data?.published_version).toBe(1);

    const triggered = await client.POST('/workflows/{workflowId}/trigger', {
      params: { path: { workflowId: 'wf_sdk' } },
      body: { input: {} },
    });
    expect(triggered.response.status).toBe(202);
    const runId = triggered.data?.run_id ?? '';
    const run = await client.GET('/runs/{runId}', { params: { path: { runId } } });
    expect(run.data?.workflow_id).toBe('wf_sdk');
  });

  it('REQ-228: an error status comes back as the typed error body, not a throw', async () => {
    const missing = await client.GET('/workflows/{workflowId}', {
      params: { path: { workflowId: 'wf_sdk_missing' } },
    });
    expect(missing.response.status).toBe(404);
    expect(missing.error?.error.code).toBe('not_found');

    const anonymous = createRelayClient({ baseUrl: 'http://relay.test', fetch: injectFetch });
    const refused = await anonymous.GET('/workflows');
    expect(refused.response.status).toBe(401);
  });
});

describe('definition builder against the api', () => {
  const built = defineWorkflow({
    id: 'wf_sdk_builder',
    name: 'SDK builder',
    trigger: manual(),
    entry: 'is_large',
    limits: { max_steps: 10 },
    nodes: {
      is_large: condition({ left: ref('trigger.body.amount'), op: 'greater_than', right: '100' }),
      gate: approval({ message: `Approve ${ref('trigger.body.amount')}?` }),
      done: notify({ channel: 'chat', to: '#sdk', message: `Paid ${ref('trigger.body.amount')}` }),
    },
    edges: { is_large: { on_true: 'gate', on_false: 'done' }, gate: 'done' },
  });

  it('REQ-503: a built definition passes publish validation, publishes and starts a run', async () => {
    await expect(checkDefinition(client, built)).resolves.toMatchObject({
      valid: true,
      errors: [],
    });
    const created = await client.POST('/workflows', { body: built });
    expect(created.response.status).toBe(201);
    const published = await client.POST('/workflows/{workflowId}/publish', {
      params: { path: { workflowId: built.id } },
      body: null,
    });
    expect(published.data?.status).toBe('published');
    const triggered = await client.POST('/workflows/{workflowId}/trigger', {
      params: { path: { workflowId: built.id } },
      body: { input: { amount: 250 } },
    });
    expect(triggered.response.status).toBe(202);
    const runId = triggered.data?.run_id ?? '';
    const run = await client.GET('/runs/{runId}', { params: { path: { runId } } });
    expect(run.data?.workflow_id).toBe(built.id);
  });

  it("REQ-503: what the builder can't know, such as an unknown node type, comes back from the server", async () => {
    const unknown = defineWorkflow({
      id: 'wf_sdk_unknown',
      name: 'SDK unknown',
      trigger: manual(),
      entry: 'x',
      limits: { max_steps: 3 },
      nodes: { x: step('not_a_node') },
      edges: {},
    });
    const result = await checkDefinition(client, unknown);
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain('invalid_node_type');
  });
});
