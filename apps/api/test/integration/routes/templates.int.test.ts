import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  REDACTED,
  SimulationEvent,
  TemplateDetail,
  TemplateInstantiateResponse,
  TemplateList,
  Workflow,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_TEMPLATES: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close(), graded.close()]);
});

const call = (h: ApiHarness, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;

async function ids(query: string): Promise<string[]> {
  const res = await call(prod, 'GET', `/templates${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return TemplateList.parse(res.json()).templates.map((t) => t.id);
}

describe('template APIs (REQ-341)', () => {
  it('REQ-341: lists the checked-in templates in id order, narrowed by text, trigger and step type', async () => {
    expect(await ids('')).toEqual([
      'wf_expense_approval',
      'wf_runaway',
      'wf_slow_fulfillment',
      'wf_support_triage',
    ]);
    expect(await ids('?q=TRIAGE')).toEqual(['wf_support_triage']);
    expect(await ids('?trigger=webhook')).toEqual(['wf_expense_approval', 'wf_support_triage']);
    expect(await ids('?uses=delay&trigger=manual')).toEqual(['wf_runaway', 'wf_slow_fulfillment']);
    expect(await ids('?q=nothing-like-this')).toEqual([]);
    const bad = await call(prod, 'GET', '/templates?trigger=email');
    expect(bad.statusCode).toBe(400);
    const list = TemplateList.parse((await call(prod, 'GET', '/templates')).json());
    expect(list.templates.find((t) => t.id === 'wf_support_triage')).toMatchObject({
      name: 'Support ticket triage',
      trigger_type: 'webhook',
      step_types: ['ai', 'approval', 'condition', 'notify', 'order_action'],
      samples: [
        { name: 'Refund approved', expected_status: 'succeeded' },
        { name: 'Refund declined', expected_status: 'cancelled' },
      ],
    });
  });

  it('REQ-341: gets one template with its definition, secrets as placeholders, and its thumbnail', async () => {
    const res = await call(prod, 'GET', '/templates/wf_support_triage');
    expect(res.statusCode, res.body).toBe(200);
    const detail = TemplateDetail.parse(res.json());
    expect(detail.definition.trigger).toEqual({ type: 'webhook', secret: REDACTED });
    expect(detail.fields.map((f) => f.pointer)).toContain('/nodes/5/params/to');
    const svg = await call(prod, 'GET', '/templates/wf_support_triage/thumbnail');
    expect(svg.statusCode).toBe(200);
    expect(svg.headers['content-type']).toMatch(/^image\/svg\+xml/);
    expect(svg.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(svg.body).toMatch(/^<svg /);
    const missing = await call(prod, 'GET', '/templates/wf_nope');
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('not_found');
  });

  it('REQ-341: simulates a named sample and ends as the manifest says', async () => {
    for (const [sample, status] of [
      ['Refund approved', 'succeeded'],
      ['Refund declined', 'cancelled'],
    ] as const) {
      const res = await call(prod, 'POST', '/templates/wf_support_triage/simulate', { sample });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/x-ndjson/);
      const events = res.body
        .trim()
        .split('\n')
        .map((line) => SimulationEvent.parse(JSON.parse(line)));
      expect(events.at(-1)).toMatchObject({ type: 'end', status });
    }
    const unknown = await call(prod, 'POST', '/templates/wf_support_triage/simulate', {
      sample: 'No such sample',
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('REQ-341: instantiate makes a draft through the create path, never published, with a one-time secret', async () => {
    const res = await call(prod, 'POST', '/templates/wf_support_triage/instantiate', {
      name: 'Triage for the EU desk',
      values: { '/nodes/5/params/to': '#eu-support' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const made = TemplateInstantiateResponse.parse(res.json());
    expect(made.workflow).toMatchObject({
      id: 'wf_support_triage',
      name: 'Triage for the EU desk',
      status: 'draft',
    });
    expect(made.workflow.definition.trigger.secret).toBe(REDACTED);
    expect(made.webhook_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.workflow.definition.nodes[5]?.params).toMatchObject({ to: '#eu-support' });
    const stored = Workflow.parse((await call(prod, 'GET', '/workflows/wf_support_triage')).json());
    expect(stored.status).toBe('draft');
    expect(stored.published_at).toBeNull();
    // The create path's own audit row, as a POST /workflows would write.
    const audit = await call(
      prod,
      'GET',
      '/audit-events?action=created&targetId=wf_support_triage',
    );
    expect(audit.statusCode, audit.body).toBe(200);
    expect(audit.json()).toMatchObject({ events: [{ target_type: 'workflow' }] });
  });

  it('REQ-341: a taken id gets _2, then _3, and a caller-chosen secret is not echoed', async () => {
    const second = await call(prod, 'POST', '/templates/wf_runaway/instantiate', {});
    const third = await call(prod, 'POST', '/templates/wf_runaway/instantiate', {
      id: 'wf_runaway',
    });
    const fourth = await call(prod, 'POST', '/templates/wf_runaway/instantiate', {});
    expect([second, third, fourth].map((r) => r.statusCode)).toEqual([201, 201, 201]);
    expect(
      [second, third, fourth].map((r) => TemplateInstantiateResponse.parse(r.json()).workflow.id),
    ).toEqual(['wf_runaway', 'wf_runaway_2', 'wf_runaway_3']);
    expect(TemplateInstantiateResponse.parse(second.json()).webhook_secret).toBeNull();

    const chosen = await call(prod, 'POST', '/templates/wf_expense_approval/instantiate', {
      webhook_secret: 'a-secret-the-caller-keeps-1234',
    });
    expect(chosen.statusCode, chosen.body).toBe(201);
    expect(TemplateInstantiateResponse.parse(chosen.json()).webhook_secret).toBeNull();
  });

  it('REQ-341: refuses values outside the fields, values of the wrong type and a secret on a manual trigger', async () => {
    for (const body of [
      { values: { '/entry': 'other' } },
      { values: { '/limits/max_steps': 'many' } },
      { webhook_secret: 'a-secret-the-caller-keeps-1234' },
    ]) {
      const res = await call(prod, 'POST', '/templates/wf_runaway/instantiate', body);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorCode(res.body)).toBe('invalid_request');
    }
    expect((await call(prod, 'POST', '/templates/wf_nope/instantiate', {})).statusCode).toBe(404);
  });

  it('REQ-341: the routes are served only in production with RELAY_TEMPLATES on', async () => {
    for (const h of [off, graded]) {
      expect((await call(h, 'GET', '/templates')).statusCode).toBe(404);
      expect((await call(h, 'POST', '/templates/wf_runaway/instantiate', {})).statusCode).toBe(404);
    }
  });
});
