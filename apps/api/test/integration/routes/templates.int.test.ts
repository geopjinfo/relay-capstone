import { sql } from 'kysely';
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
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { keyFor } from '@relay/engine';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
let full: ApiHarness;
beforeAll(async () => {
  [prod, off, graded, full] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_TEMPLATES: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TEMPLATES: 'true',
        RELAY_AI_INPUT_GUARD: 'true',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
        RELAY_TRIGGER_IDEMPOTENCY: 'true',
      },
    }),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close(), graded.close(), full.close()]);
});

const call = (h: ApiHarness, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function rowCounts(h: ApiHarness): Promise<unknown> {
  const { rows } = await sql`
    SELECT (SELECT count(*) FROM workflows) AS workflows, (SELECT count(*) FROM runs) AS runs,
      (SELECT count(*) FROM jobs) AS jobs, (SELECT count(*) FROM audit_events) AS audit_events
  `.execute(h.db);
  return rows;
}

const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;

async function ids(query: string): Promise<string[]> {
  const res = await call(prod, 'GET', `/templates${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return TemplateList.parse(res.json()).templates.map((t) => t.id);
}

describe('template APIs (REQ-341)', () => {
  it('REQ-341: lists the checked-in templates in id order, narrowed by text, trigger and step type', async () => {
    expect(await ids('')).toEqual([
      'content_moderation',
      'damaged_item_replacement',
      'deploy_approval',
      'discount_approval',
      'incident_alert_triage',
      'invoice_approval',
      'lead_qualification',
      'new_hire_onboarding',
      'order_equipment',
      'order_fraud_hold',
      'provision_accounts',
      'refund_risk_check',
      'scheduled_health_check',
      'signup_enrichment',
      'support_agent_guardrails',
      'wf_expense_approval',
      'wf_refund_once',
      'wf_runaway',
      'wf_slow_fulfillment',
      'wf_support_triage',
    ]);
    expect(await ids('?q=TRIAGE')).toEqual(['incident_alert_triage', 'wf_support_triage']);
    // REQ-507: a showcase story is searched as well.
    expect(await ids('?q=only%20once')).toEqual(['wf_refund_once']);
    expect(await ids('?trigger=webhook')).toEqual([
      'content_moderation',
      'damaged_item_replacement',
      'deploy_approval',
      'discount_approval',
      'incident_alert_triage',
      'invoice_approval',
      'lead_qualification',
      'order_fraud_hold',
      'refund_risk_check',
      'signup_enrichment',
      'support_agent_guardrails',
      'wf_expense_approval',
      'wf_refund_once',
      'wf_support_triage',
    ]);
    expect(await ids('?uses=delay&trigger=manual')).toEqual([
      'new_hire_onboarding',
      'wf_runaway',
      'wf_slow_fulfillment',
    ]);
    expect(await ids('?q=nothing-like-this')).toEqual([]);
    expect(await ids('?trigger=on_failure')).toEqual([]);
    const bad = await call(prod, 'GET', '/templates?trigger=Not%20a%20type');
    expect(bad.statusCode).toBe(400);
    const list = TemplateList.parse((await call(prod, 'GET', '/templates')).json());
    expect(list.templates.find((t) => t.id === 'wf_support_triage')).toMatchObject({
      name: 'Support ticket triage',
      trigger_type: 'webhook',
      step_types: ['ai', 'approval', 'condition', 'notify', 'order_action'],
      samples: [
        { name: 'Refund approved', expected_status: 'succeeded' },
        { name: 'Refund declined', expected_status: 'cancelled' },
        { name: 'Order service refuses an unknown order', expected_status: 'failed' },
      ],
    });
  });

  it("REQ-344: answers each template's why line, null when it has none", async () => {
    const list = TemplateList.parse((await call(prod, 'GET', '/templates')).json());
    const why = new Map(list.templates.map((t) => [t.id, t.why]));
    expect(why.get('wf_support_triage')).toContain('idempotency key');
    expect(why.get('invoice_approval')).toContain("model's reading");
    // Only the vendor templates have no why line, and they list only with their flags on (D-1581).
    const vendorList = TemplateList.parse((await call(full, 'GET', '/templates')).json());
    expect(vendorList.templates.find((t) => t.id === 'github_issue_triage')?.why).toBeNull();
    const detail = TemplateDetail.parse(
      (await call(prod, 'GET', '/templates/deploy_approval')).json(),
    );
    expect(detail.why).toBe(why.get('deploy_approval'));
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

  it('REQ-341: simulates a named sample and ends as the manifest says, storing nothing', async () => {
    const before = await rowCounts(prod);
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
    expect(await rowCounts(prod)).toEqual(before);
  });

  it('REQ-341: instantiate makes a draft through the create path, never published, with a one-time secret', async () => {
    const res = await call(prod, 'POST', '/templates/wf_support_triage/instantiate', {
      name: 'Triage for the EU desk',
      values: { '/nodes/5/params/to': '#eu-support' },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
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

    // The secret shown once is the one stored: once published, the hook takes it and nothing else.
    const secret = made.webhook_secret ?? '';
    const published = await call(prod, 'POST', '/workflows/wf_support_triage/publish', {});
    expect(published.statusCode, published.body).toBe(200);
    const hook = (value: string) =>
      prod.app.inject({
        method: 'POST',
        url: '/hooks/wf_support_triage',
        headers: { 'content-type': 'application/json', 'x-relay-secret': value },
        payload: JSON.stringify({ ticket_id: 'T-1', subject: 'Refund', body: 'Please refund' }),
      });
    expect((await hook(secret)).statusCode).toBe(202);
    expect((await hook(`${secret}x`)).statusCode).toBe(403);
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

  it('REQ-341: an API key reads and simulates with workflows:read but needs workflows:write to instantiate', async () => {
    const minted = mintApiKey('test');
    await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
      id: 'key_tpl00001',
      name: 'template-reader',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: null,
      expiresAt: null,
    });
    const headers = { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' };
    const as = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
      prod.app.inject({
        method,
        url,
        headers: payload === undefined ? { authorization: headers.authorization } : headers,
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
    expect((await as('GET', '/templates')).statusCode).toBe(200);
    expect((await as('GET', '/templates/wf_runaway')).statusCode).toBe(200);
    const sim = await as('POST', '/templates/wf_runaway/simulate', {
      sample: 'Polling hits the step cap',
    });
    expect(sim.statusCode, sim.body).toBe(200);
    const made = await as('POST', '/templates/wf_runaway/instantiate', { id: 'wf_by_reader' });
    expect(made.statusCode).toBe(403);
  });

  it('REQ-341: the routes are served only in production with RELAY_TEMPLATES on', async () => {
    for (const h of [off, graded]) {
      expect((await call(h, 'GET', '/templates')).statusCode).toBe(404);
      expect((await call(h, 'POST', '/templates/wf_runaway/instantiate', {})).statusCode).toBe(404);
    }
  });

  it('REQ-341: a template whose required flags are off is not listed and cannot be read, tried or used', async () => {
    const id = 'stripe_dispute_review';
    expect(await ids('')).not.toContain(id);
    for (const [method, url, body] of [
      ['GET', `/templates/${id}`, undefined],
      ['GET', `/templates/${id}/thumbnail`, undefined],
      ['POST', `/templates/${id}/simulate`, { sample: 'x' }],
      ['POST', `/templates/${id}/instantiate`, {}],
    ] as const) {
      const res = await call(prod, method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(errorCode(res.body), `${method} ${url}`).toBe('not_found');
    }
    // With its flags on, the same deployment lists it and can use it.
    const listed = TemplateList.parse((await call(full, 'GET', '/templates')).json());
    expect(listed.templates.map((t) => t.id)).toEqual(
      expect.arrayContaining(['github_issue_triage', id, 'zendesk_ticket_triage']),
    );
    expect((await call(full, 'GET', `/templates/${id}`)).statusCode).toBe(200);
    const made = await call(full, 'POST', `/templates/${id}/instantiate`, {});
    expect(made.statusCode, made.body).toBe(201);
  });
});

const endOf = (body: string): unknown => {
  const last = body.trim().split('\n').at(-1);
  return SimulationEvent.parse(JSON.parse(last ?? '{}'));
};

describe('showcase templates (REQ-507)', () => {
  it('REQ-507: lists the three showcases with their rank and story where their flags are on', async () => {
    const list = TemplateList.parse((await call(full, 'GET', '/templates')).json()).templates;
    const showcases = list.filter((t) => t.showcase !== null).map((t) => [t.showcase?.rank, t.id]);
    expect(showcases.sort()).toEqual([
      [1, 'wf_refund_once'],
      [2, 'wf_triage_guarded'],
      [3, 'wf_incident_rollback'],
    ]);
    for (const t of list)
      if (t.showcase !== null) expect(t.showcase.story.length).toBeGreaterThan(80);
    expect(list.find((t) => t.id === 'wf_support_triage')).toMatchObject({ showcase: null });
  });

  it('REQ-507: a showcase whose flag is off is not offered, the refund one needs none', async () => {
    const list = TemplateList.parse((await call(prod, 'GET', '/templates')).json()).templates;
    expect(list.filter((t) => t.showcase !== null).map((t) => t.id)).toEqual(['wf_refund_once']);
    for (const id of ['wf_triage_guarded', 'wf_incident_rollback']) {
      expect((await call(prod, 'GET', `/templates/${id}`)).statusCode, id).toBe(404);
    }
  });

  it('REQ-507: the guarded triage showcase holds an injection', async () => {
    const res = await call(full, 'POST', '/templates/wf_triage_guarded/simulate', {
      sample: 'Try an injection',
    });
    expect(res.statusCode, res.body).toBe(200);
    const events = res.body
      .trim()
      .split('\n')
      .map((line) => SimulationEvent.parse(JSON.parse(line)));
    expect(events.map((e) => e.type)).toEqual(['approval', 'end']);
    expect(events[0]).toMatchObject({ node_id: 'classify', decision: 'reject' });
    expect(endOf(res.body)).toMatchObject({ status: 'cancelled' });
  });

  it('REQ-507: the refund showcase sends its refund once, after an approval, keyed by run and step', async () => {
    const res = await call(prod, 'POST', '/templates/wf_refund_once/simulate', {
      sample: 'Over the limit, manager approves',
    });
    expect(res.statusCode, res.body).toBe(200);
    const steps = res.body
      .trim()
      .split('\n')
      .map((line) => SimulationEvent.parse(JSON.parse(line)))
      .flatMap((e) => (e.type === 'step' ? [e] : []));
    const refunds = steps.filter((e) => e.node_id === 'issue_refund');
    expect(refunds).toHaveLength(1);
    expect(refunds[0]?.sent).toHaveLength(1);
    const refund = refunds[0];
    // The whole key, run then step, as the worker builds it; the simulator's run id is `sim`.
    expect(Reflect.get(Object(refund?.sent[0]), 'idempotencyKey')).toBe(
      keyFor('sim', refund?.seq ?? -1),
    );
    const order = steps.map((e) => e.node_id);
    expect(order.indexOf('manager_gate')).toBeLessThan(order.indexOf('issue_refund'));
    expect(endOf(res.body)).toMatchObject({ status: 'succeeded' });
  });

  it.each(['wf_refund_once', 'wf_triage_guarded', 'wf_incident_rollback'])(
    'REQ-507: %s instantiates as a draft where its flags are on',
    async (id) => {
      const res = await call(full, 'POST', `/templates/${id}/instantiate`, {});
      expect(res.statusCode, res.body).toBe(201);
      const { workflow } = TemplateInstantiateResponse.parse(res.json());
      expect(workflow.status).toBe('draft');
    },
  );
});

// REQ-344: the templates that need a v2 capability simulate through the api once it is on.
describe('templates that need v2 capabilities', () => {
  let capable: ApiHarness;
  beforeAll(async () => {
    capable = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TEMPLATES: 'true',
        RELAY_EXT_CATALOG: 'true',
        RELAY_SCHEDULES: 'true',
        RELAY_AGENT_NODE: 'true',
        RELAY_SUBWORKFLOWS: 'true',
      },
    });
  });
  afterAll(async () => {
    await capable.close();
  });

  it.each([
    ['wait_for_photo', 'No reply in three days goes to support', 'succeeded'],
    ['wait_for_photo', 'Reply describes damage and a replacement ships', 'succeeded'],
    ['scheduled_health_check', 'Degraded service posts to ops', 'succeeded'],
    ['scheduled_health_check', "Endpoint that doesn't answer fails the run", 'failed'],
    ['research_agent', 'Researched reply approved and sent', 'succeeded'],
    ['research_agent', 'Knowledge base down fails the run', 'failed'],
    ['onboarding_with_subworkflows', 'Accounts and equipment ready', 'succeeded'],
    ['onboarding_with_subworkflows', 'Equipment rejected, manager orders by hand', 'succeeded'],
    ['onboarding_with_subworkflows', 'Provisioning takes too long', 'failed'],
  ] as const)('REQ-344: %s simulates "%s" to %s', async (id, sample, status) => {
    const res = await call(capable, 'POST', `/templates/${id}/simulate`, { sample });
    expect(res.statusCode, res.body).toBe(200);
    const events = res.body
      .trim()
      .split('\n')
      .map((line) => SimulationEvent.parse(JSON.parse(line)));
    expect(events.at(-1)).toMatchObject({ type: 'end', status });
  });
});
