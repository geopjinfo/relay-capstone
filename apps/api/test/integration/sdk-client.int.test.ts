import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRelayClient, type RelayClient } from '@relay/sdk';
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
