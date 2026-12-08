import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiInsightDigestList,
  AiInsights,
  ErrorBody,
  OutboundWebhookBody,
  SpendDigestWebhookPayload,
  WebhookWithSecret,
} from '@relay/contract';
import { digestMonday } from '../../../src/services/ai-insight-digest-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-599 part two, D-1742: the weekly digest is stored once per workspace and week, sent as an
// ai.spend_digest delivery with RELAY_WEBHOOKS, and listed at GET /ai/insights/digests.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 9);
const DAY_MS = 86_400_000;

let prod: ApiHarness;
let quiet: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

// The last whole week by the api's clock, as the job sees it a minute after it ended.
const MONDAY = digestMonday(new Date(Date.now() - 60_000));
const day = (back: number) =>
  new Date(Date.parse(`${MONDAY}T00:00:00Z`) - back * DAY_MS).toISOString().slice(0, 10);
const WEEK_FROM = day(7);
const WEEK_TO = day(1);

/** One priced call of `workflow`, `back` days before the Monday, at noon. */
const call = (h: ApiHarness, workflow: string, run: string, back: number, micros: number) =>
  // Rows are written as the owner: only workers insert them in production.
  h.tdb.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ('ws_default', $1, $2, 1, 1, 1, 'n', 'small', 'small', 1000, 100, $3, 'provider',
             $4::date + interval '12 hours')`,
    [workflow, run, micros, day(back)],
  );

const withWebhooks = {
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK.toString('base64'),
  RELAY_WEBHOOKS: 'true',
};
const INSIGHTS = {
  RELAY_PROFILE: 'production',
  RELAY_COST_LEDGER: 'true',
  RELAY_AI_INSIGHTS: 'true',
};

beforeAll(async () => {
  [prod, quiet, off, graded] = await Promise.all([
    startApi({ env: { ...INSIGHTS, ...withWebhooks } }),
    startApi({ env: INSIGHTS }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true', ...withWebhooks } }),
    startApi(),
  ]);
  for (const h of [prod, quiet]) {
    // $12.34 last week on two workflows against $10.00 the week before.
    await call(h, 'wf_a', 'run_a1', 5, 10_000_000);
    await call(h, 'wf_b', 'run_b1', 2, 2_340_000);
    await call(h, 'wf_a', 'run_a0', 10, 10_000_000);
  }
});
afterAll(async () => {
  await Promise.all([prod.close(), quiet.close(), off.close(), graded.close()]);
});

const job = (h: ApiHarness) => {
  if (h.insightDigests === undefined) throw new Error('the digest job is not wired');
  return h.insightDigests;
};

async function endpoint(body: Record<string, unknown>): Promise<string> {
  const res = await prod.app.inject({
    method: 'POST',
    url: '/webhooks',
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
  expect(res.statusCode, res.body).toBe(201);
  return WebhookWithSecret.parse(JSON.parse(res.body)).id;
}

const digests = async (h: ApiHarness) => {
  const res = await h.app.inject({ method: 'GET', url: '/ai/insights/digests', headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return AiInsightDigestList.parse(JSON.parse(res.body)).digests;
};

describe('weekly AI spend digest (REQ-599 part two)', () => {
  it('REQ-599: stores last week once, as GET /ai/insights answers it, and sends it to subscribed workspace endpoints only', async () => {
    await prod.seed();
    const wf = await prod.db.selectFrom('workflows').select('id').orderBy('id').limit(1).execute();
    const workflowId = wf[0]?.id;
    if (workflowId === undefined) throw new Error('the seeds made no workflows');
    const digestEndpoint = await endpoint({
      url: 'https://hooks.example.test/digest',
      event_types: ['ai.spend_digest'],
    });
    const runOnly = await endpoint({
      url: 'https://hooks.example.test/runs',
      event_types: ['run.failed'],
    });
    await endpoint({
      url: 'https://hooks.example.test/one-workflow',
      event_types: ['ai.spend_digest'],
      workflow_id: workflowId,
    });

    const disabled = await endpoint({
      url: 'https://hooks.example.test/disabled',
      event_types: ['ai.spend_digest'],
    });
    const paused = await prod.app.inject({
      method: 'PATCH',
      url: `/webhooks/${disabled}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ enabled: false }),
    });
    expect(paused.statusCode, paused.body).toBe(200);

    // Drift flags (`0-<seq>`) already sent to the same endpoint: a digest with a matching seq
    // must still get its own delivery, not collide on the (endpoint, event) key (D-1888).
    await prod.tdb.pool.query(
      `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_id, event_type, payload)
       SELECT 'msg_' || lpad(to_hex(g), 24, '0'), 'ws_default', $1, '0-' || g, 'ai.health_drift',
              '{}'::jsonb
       FROM generate_series(1, 5) g`,
      [digestEndpoint],
    );

    const made = await job(prod).sweep();
    expect(made).not.toBeNull();
    expect(made).toMatchObject({ weekFrom: WEEK_FROM, weekTo: WEEK_TO });
    expect(made?.insights).toMatchObject({
      from: WEEK_FROM,
      to: WEEK_TO,
      week_micros: '12340000',
      prior_week_micros: '10000000',
      change_pct: 23,
    });
    // The same week a moment later: nothing new is stored or sent.
    expect(await job(prod).sweep()).toBeNull();

    const asked = await prod.app.inject({
      method: 'GET',
      url: `/ai/insights?as_of=${MONDAY}`,
      headers: AUTH,
    });
    expect(AiInsights.parse(JSON.parse(asked.body))).toEqual(made?.insights);
    const listed = await digests(prod);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: made?.id, from: WEEK_FROM, to: WEEK_TO });
    expect(listed[0]?.insights).toEqual(made?.insights);

    const rows = await prod.tdb.pool.query<{
      endpoint_id: string;
      event_id: string;
      payload: unknown;
    }>(
      `SELECT endpoint_id, event_id, payload FROM webhook_deliveries
       WHERE event_type = 'ai.spend_digest'`,
    );
    expect(rows.rows.map((r) => r.endpoint_id)).toEqual([digestEndpoint]);
    expect(rows.rows.some((r) => r.endpoint_id === runOnly)).toBe(false);
    const sent = rows.rows[0];
    expect(sent?.event_id).toMatch(/^0-1\d{19}$/);
    OutboundWebhookBody.parse(sent?.payload);
    expect(SpendDigestWebhookPayload.parse(sent?.payload).data).toMatchObject({
      workspace_id: 'ws_default',
      event_id: sent?.event_id,
      digest_id: made?.id,
      from: WEEK_FROM,
      to: WEEK_TO,
      week_micros: '12340000',
      prior_week_micros: '10000000',
      change_pct: 23,
      suggestions: made?.insights.suggestions,
    });
  });

  it('REQ-599: several apis checking at once store one digest; without webhooks nothing is sent', async () => {
    const both = await Promise.all([job(quiet).sweep(), job(quiet).sweep(), job(quiet).sweep()]);
    expect(both.filter((d) => d !== null)).toHaveLength(1);
    const stored = await quiet.tdb.pool.query(`SELECT week_from FROM ai_insight_digests`);
    expect(stored.rowCount).toBe(1);
    const sent = await quiet.tdb.pool.query(`SELECT 1 FROM webhook_deliveries`);
    expect(sent.rowCount).toBe(0);
  });

  it('REQ-599: a stored digest that no longer fits the insights shape is a 500, not a guess', async () => {
    await quiet.tdb.pool.query(
      `INSERT INTO ai_insight_digests (id, workspace_id, week_from, week_to, insights)
       VALUES ($1, 'ws_default', $2::date, $2::date + 6, '{"from": "drifted"}')`,
      [`aid_${'f'.repeat(32)}`, day(14)],
    );
    const res = await quiet.app.inject({
      method: 'GET',
      url: '/ai/insights/digests',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('drifted');
  });

  it('REQ-599: subscribing to ai.spend_digest needs RELAY_AI_INSIGHTS', async () => {
    const refused = await off.app.inject({
      method: 'POST',
      url: '/webhooks',
      headers: JSON_AUTH,
      payload: JSON.stringify({
        url: 'https://hooks.example.test/digest',
        event_types: ['run.failed', 'ai.spend_digest'],
      }),
    });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error.message).toContain('RELAY_AI_INSIGHTS');
  });

  it('REQ-599: is off by default and under graded: no job and no route', async () => {
    expect(off.insightDigests).toBeUndefined();
    expect(graded.insightDigests).toBeUndefined();
    for (const h of [off, graded]) {
      const res = await h.app.inject({ method: 'GET', url: '/ai/insights/digests', headers: AUTH });
      expect(res.statusCode).toBe(404);
    }
  });
});
