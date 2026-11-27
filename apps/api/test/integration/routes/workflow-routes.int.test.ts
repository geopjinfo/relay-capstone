import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Workflow, WorkflowList } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

function draft(id: string, nodes: unknown[] = [hello()], entry = 'hello'): Record<string, unknown> {
  return {
    id,
    name: `Draft ${id}`,
    trigger: { type: 'manual' },
    entry,
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes,
  };
}
function hello(next: string | null = null): Record<string, unknown> {
  return {
    id: 'hello',
    type: 'notify',
    params: { channel: 'chat', to: '#x', message: 'hi' },
    next,
  };
}

const post = (url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

describe('workflow routes', () => {
  it('REQ-001: lists the four seeds as published with their ids', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/workflows', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const list = WorkflowList.parse(JSON.parse(res.body));
    const seeds = ['wf_support_triage', 'wf_expense_approval', 'wf_slow_fulfillment', 'wf_runaway'];
    for (const id of seeds) {
      expect(list.find((w) => w.id === id)?.status).toBe('published');
    }
    expect(res.body).not.toContain('whsec_');
  });

  it('REQ-025: workflow routes need the token', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/workflows' });
    expect(res.statusCode).toBe(401);
  });

  it('REQ-002: create makes a draft, publish with an empty JSON body freezes it', async () => {
    const created = await post('/workflows', draft('wf_t_create'));
    expect(created.statusCode).toBe(201);
    expect(Workflow.parse(JSON.parse(created.body)).status).toBe('draft');
    const published = await post('/workflows/wf_t_create/publish');
    expect(published.statusCode).toBe(200);
    const wf = Workflow.parse(JSON.parse(published.body));
    expect(wf.status).toBe('published');
    expect(wf.published_at).not.toBeNull();
  });

  it('REQ-002: a taken id is 409 workflow_already_exists', async () => {
    await post('/workflows', draft('wf_t_dup'));
    const again = await post('/workflows', draft('wf_t_dup'));
    expect(again.statusCode).toBe(409);
    expect(errorOf(again.body).code).toBe('workflow_already_exists');
  });

  it('REQ-002: PUT on a published workflow replaces it and moves it back to draft (D-024)', async () => {
    await post('/workflows', draft('wf_t_edit'));
    await post('/workflows/wf_t_edit/publish');
    const edited = { ...draft('wf_t_edit'), name: 'Edited' };
    const res = await h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_t_edit',
      headers: JSON_HEADERS,
      payload: JSON.stringify(edited),
    });
    expect(res.statusCode).toBe(200);
    const wf = Workflow.parse(JSON.parse(res.body));
    expect(wf).toMatchObject({ status: 'draft', name: 'Edited', published_at: null });
  });

  it('REQ-002: PUT with a body id that differs from the path is a 400', async () => {
    const res = await h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_t_edit',
      headers: JSON_HEADERS,
      payload: JSON.stringify(draft('wf_other')),
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-024: unknown ids are 404 not_found on get, put and publish', async () => {
    const get = await h.app.inject({ method: 'GET', url: '/workflows/wf_nope', headers: AUTH });
    const put = await h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_nope',
      headers: JSON_HEADERS,
      payload: JSON.stringify(draft('wf_nope')),
    });
    const pub = await post('/workflows/wf_nope/publish');
    for (const res of [get, put, pub]) {
      expect(res.statusCode).toBe(404);
      expect(errorOf(res.body).code).toBe('not_found');
    }
  });

  it.each([
    ['invalid_node_type', [{ id: 'hello', type: 'teleport', params: {}, next: null }], 'hello'],
    [
      'missing_required_param',
      [{ id: 'hello', type: 'notify', params: { channel: 'chat' }, next: null }],
      'hello',
    ],
    ['dangling_reference', [hello('ghost')], 'hello'],
    ['dangling_entry', [hello()], 'ghost'],
  ])('REQ-003: publish rejects with 422 %s and lists the details', async (code, nodes, entry) => {
    const id = `wf_t_bad_${code}`;
    expect((await post('/workflows', draft(id, nodes, entry))).statusCode).toBe(201);
    const res = await post(`/workflows/${id}/publish`);
    expect(res.statusCode).toBe(422);
    const error = errorOf(res.body);
    expect(error.code).toBe(code);
    expect(error.details?.[0]?.code).toBe(code);
    const after = await h.app.inject({ method: 'GET', url: `/workflows/${id}`, headers: AUTH });
    expect(Workflow.parse(JSON.parse(after.body)).status).toBe('draft');
  });

  it('REQ-003: a backward jump publishes', async () => {
    const nodes = [
      { id: 'hello', type: 'delay', params: { seconds: 1 }, next: 'again' },
      { id: 'again', type: 'delay', params: { seconds: 1 }, next: 'hello' },
    ];
    await post('/workflows', draft('wf_t_loop', nodes));
    expect((await post('/workflows/wf_t_loop/publish')).statusCode).toBe(200);
  });

  it('REQ-071: an unknown key in the definition is a 400 at create, before validation', async () => {
    const res = await post('/workflows', { ...draft('wf_t_strict'), owner: 'mallory' });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
    const node = await post('/workflows', draft('wf_t_strict2', [{ ...hello(), when: 'now' }]));
    expect(node.statusCode).toBe(400);
  });

  it('REQ-045: a workflow read returns the trigger secret redacted', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/workflows/wf_expense_approval',
      headers: AUTH,
    });
    const wf = Workflow.parse(JSON.parse(res.body));
    expect(wf.definition.trigger.secret).toBe('[Redacted]');
    expect(res.body).not.toContain('whsec_expense_774');
  });
});
