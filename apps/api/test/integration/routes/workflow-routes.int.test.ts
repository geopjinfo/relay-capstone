import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Workflow, WorkflowList, WorkflowPage } from '@relay/contract';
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

  it('REQ-025: every workflow route needs the token', async () => {
    const routes = [
      ['GET', '/workflows'],
      ['GET', '/workflows/wf_runaway'],
      ['POST', '/workflows'],
      ['PUT', '/workflows/wf_runaway'],
      ['POST', '/workflows/wf_runaway/publish'],
    ] as const;
    for (const [method, url] of routes) {
      const res = await h.app.inject({
        method,
        url,
        headers: { 'content-type': 'application/json' },
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(errorOf(res.body).code).toBe('unauthorized');
    }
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

  it.each([
    ['dangling_reference', 'sent {{nodes.ghost.output.body}}'],
    ['invalid_template', '{{trigger.body.a | upper}}'],
  ])('REQ-140: publish rejects a template with 422 %s at the param path', async (code, message) => {
    const id = `wf_t_tpl_${code}`;
    const nodes = [
      { id: 'hello', type: 'notify', params: { channel: 'chat', to: '#ops', message }, next: null },
    ];
    expect((await post('/workflows', draft(id, nodes))).statusCode).toBe(201);
    const res = await post(`/workflows/${id}/publish`);
    expect(res.statusCode).toBe(422);
    const error = errorOf(res.body);
    expect(error.code).toBe(code);
    expect(error.details?.[0]).toMatchObject({ code, path: 'nodes.0.params.message' });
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
    expect(errorOf(node.body).code).toBe('invalid_request');
  });

  it('REQ-045: every seed read returns the trigger secret redacted', async () => {
    const seeds: readonly (readonly [string, string])[] = [
      ['wf_expense_approval', 'whsec_expense_774'],
      ['wf_support_triage', 'whsec_triage_501'],
    ];
    for (const [id, secret] of seeds) {
      const res = await h.app.inject({ method: 'GET', url: `/workflows/${id}`, headers: AUTH });
      const wf = Workflow.parse(JSON.parse(res.body));
      expect(wf.definition.trigger.secret).toBe('[Redacted]');
      expect(res.body).not.toContain(secret);
    }
    const list = await h.app.inject({ method: 'GET', url: '/workflows', headers: AUTH });
    expect(list.body).not.toContain('whsec_');
  });

  it('REQ-045: create, update, publish and get all redact a created webhook secret', async () => {
    const secret = 'whsec_created_9f3';
    const def = { ...draft('wf_t_hook'), trigger: { type: 'webhook', secret } };
    const created = await post('/workflows', def);
    const updated = await h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_t_hook',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...def, name: 'Renamed' }),
    });
    const published = await post('/workflows/wf_t_hook/publish');
    const read = await h.app.inject({ method: 'GET', url: '/workflows/wf_t_hook', headers: AUTH });
    for (const res of [created, updated, published, read]) {
      expect(res.statusCode).toBeLessThan(300);
      expect(Workflow.parse(JSON.parse(res.body)).definition.trigger.secret).toBe('[Redacted]');
      expect(res.body).not.toContain(secret);
    }
  });

  it('REQ-003: publish lists every error in details, not only the first', async () => {
    const nodes = [
      { id: 'hello', type: 'teleport', params: {}, next: 'ghost' },
      { id: 'two', type: 'notify', params: { channel: 'chat' }, next: null },
    ];
    await post('/workflows', draft('wf_t_many', nodes));
    const res = await post('/workflows/wf_t_many/publish');
    expect(res.statusCode).toBe(422);
    const codes = (errorOf(res.body).details ?? []).map((d) => d.code);
    expect(codes).toEqual(expect.arrayContaining(['invalid_node_type', 'missing_required_param']));
    expect(codes.length).toBeGreaterThanOrEqual(2);
  });

  it('REQ-003: a sensitive node with no approval before it publishes with a warning', async () => {
    const nodes = [
      {
        id: 'hello',
        type: 'order_action',
        params: { action: 'refund', order_id: 'o1' },
        next: null,
      },
    ];
    await post('/workflows', draft('wf_t_warn', nodes));
    const res = await post('/workflows/wf_t_warn/publish');
    expect(res.statusCode).toBe(200);
    expect(Workflow.parse(JSON.parse(res.body)).warnings?.length).toBeGreaterThan(0);
  });

  it('REQ-071: unknown keys in trigger and limits, and a publish body, are 400', async () => {
    const base = draft('wf_t_strict3');
    for (const body of [
      { ...base, trigger: { type: 'manual', extra: 1 } },
      { ...base, limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0, extra: 1 } },
    ]) {
      const res = await post('/workflows', body);
      expect(res.statusCode).toBe(400);
      expect(errorOf(res.body).code).toBe('invalid_request');
    }
    const pub = await post('/workflows/wf_runaway/publish', { force: true });
    expect(pub.statusCode).toBe(400);
    expect(errorOf(pub.body).code).toBe('invalid_request');
  });

  it('REQ-024: a NUL in a workflow id path is a 400, not a database 500', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/workflows/a%00b', headers: AUTH });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-024: a NUL in a definition is a 400, not a database 500', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: JSON_HEADERS,
      payload: JSON.stringify(draft('wf_t_nul')).replace('"hi"', '"h\\u0000i"'),
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });
});

describe('workflow pages', () => {
  const get = (query: string) =>
    h.app.inject({ method: 'GET', url: `/workflows${query}`, headers: AUTH });

  it('REQ-225: limit asks for { workflows, next_cursor }, covering the v1 list in its order', async () => {
    for (const id of ['wf_page_a', 'wf_page_b', 'wf_page_c'])
      expect((await post('/workflows', draft(id))).statusCode).toBe(201);
    const v1 = WorkflowList.parse(JSON.parse((await get('')).body)).map((w) => w.id);
    const out: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i += 1) {
      const res = await get(`?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`);
      expect(res.statusCode, res.body).toBe(200);
      const p: WorkflowPage = WorkflowPage.parse(JSON.parse(res.body));
      out.push(...p.workflows.map((w) => w.id));
      cursor = p.next_cursor;
      if (cursor === null) break;
    }
    expect(out).toEqual(v1);
    // v1 ignored unknown parameters here, and still answers them with the plain list.
    const unknown = await get('?status=draft');
    expect(unknown.statusCode).toBe(200);
    expect(WorkflowList.parse(JSON.parse(unknown.body)).map((w) => w.id)).toEqual(v1);
    // Rows are summaries, so a page can't leak a webhook secret.
    expect((await get('?limit=200')).body).not.toContain('whsec_');
  });

  it.each([
    ['garbage', '?cursor=***'],
    [
      'an approvals cursor',
      `?cursor=${Buffer.from(JSON.stringify(['approvals', '2026-11-01T10:00:00.000000Z', 'apr_x', '*'])).toString('base64url')}`,
    ],
    ['limit 0', '?limit=0'],
    ['limit over 200', '?limit=201'],
  ])('REQ-225: %s is a 400 invalid_request', async (_label, query) => {
    const res = await get(query);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });
});
