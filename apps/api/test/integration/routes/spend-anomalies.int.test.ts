import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiSpendAnomalies,
  AiSpendAnomalyAcknowledged,
  ErrorBody,
  OutboundWebhookBody,
  SpendAnomalyWebhookPayload,
  WebhookWithSecret,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-598, D-1611/D-1612: the daily sweep flags yesterday's spend against its trailing median,
// records each flag once, queues an ai.spend_anomaly delivery, and members acknowledge it.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 7);

let prod: ApiHarness;
let quiet: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

/** Yesterday (UTC) minus `back` days, at noon: the sweep judges yesterday. */
const dayAt = (back: number): string =>
  `(((now() AT TIME ZONE 'UTC')::date - 1 - ${String(back)})::timestamp AT TIME ZONE 'UTC' + interval '12 hours')`;

/** `runs` one-call runs of `workflow` on `model`, $2 each, `back` days before yesterday. */
const runs = (h: ApiHarness, workflow: string, model: string, back: number, count: number) =>
  // Rows are written as the owner: only workers insert them in production.
  h.tdb.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     SELECT 'ws_default', $1, 'run_' || $1 || '_' || $3 || '_' || r, 1, 1, 1, 'classify', $2, $2,
            800, 200, 2000000, 'provider', ${dayAt(back)}
     FROM generate_series(1, $4::int) r`,
    [workflow, model, back, count],
  );

/** 28 days of 10 runs a day, then yesterday's `today` runs. */
async function history(h: ApiHarness, workflow: string, model: string, today: number) {
  for (let back = 1; back <= 28; back += 1) await runs(h, workflow, model, back, 10);
  await runs(h, workflow, model, 0, today);
}

beforeAll(async () => {
  const env = {
    RELAY_PROFILE: 'production',
    RELAY_COST_LEDGER: 'true',
    RELAY_SPEND_ANOMALIES: 'true',
  };
  [prod, quiet, off, graded] = await Promise.all([
    startApi({
      env: {
        ...env,
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
        RELAY_WEBHOOKS: 'true',
      },
    }),
    // Flags without webhooks: recorded, never sent.
    startApi({ env }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), quiet.close(), off.close(), graded.close()]);
});

const sweeper = (h: ApiHarness) => {
  if (h.spendAnomalies === undefined) throw new Error('the anomaly sweep is not wired');
  return h.spendAnomalies;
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

const list = async (h: ApiHarness) => {
  const res = await h.app.inject({ method: 'GET', url: '/ai/spend-anomalies', headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return AiSpendAnomalies.parse(JSON.parse(res.body)).anomalies;
};

const acknowledge = (id: string) =>
  prod.app.inject({ method: 'POST', url: `/ai/spend-anomalies/${id}/acknowledge`, headers: AUTH });

describe('spend anomaly sweep (REQ-598)', () => {
  let anomalyEndpoint = '';
  let runOnlyEndpoint = '';
  let otherWorkflowEndpoint = '';
  let spike = '';
  let flat = '';

  beforeAll(async () => {
    await prod.seed();
    const ids = await prod.db.selectFrom('workflows').select('id').orderBy('id').limit(2).execute();
    const [first, second] = ids;
    if (first === undefined || second === undefined) throw new Error('the seeds made no workflows');
    spike = first.id;
    flat = second.id;
    anomalyEndpoint = await endpoint({
      url: 'https://hooks.example.test/anomalies',
      event_types: ['ai.spend_anomaly'],
    });
    runOnlyEndpoint = await endpoint({
      url: 'https://hooks.example.test/runs',
      event_types: ['run.failed'],
    });
    otherWorkflowEndpoint = await endpoint({
      url: 'https://hooks.example.test/flat',
      event_types: ['ai.spend_anomaly'],
      workflow_id: flat,
    });
    // One workflow runs 3x its usual on luna; the other stays flat on mini.
    await history(prod, spike, 'luna', 30);
    await history(prod, flat, 'mini', 10);
  });

  it('REQ-598: flags the spiking workflow and its model, naming more runs, and nothing flat', async () => {
    const flags = await sweeper(prod).sweep();
    expect(
      flags.map((f) => [f.kind, f.subject, f.metric, f.driver, f.valueMicros, f.medianMicros]),
    ).toEqual(
      expect.arrayContaining([
        ['workflow', spike, 'daily_spend', 'more_runs', '60000000', '20000000'],
        ['model', 'luna', 'daily_spend', 'more_runs', '60000000', '20000000'],
      ]),
    );
    expect(flags).toHaveLength(2);
    const shown = await list(prod);
    expect(shown.map((a) => [a.subject_kind, a.subject])).toEqual(
      expect.arrayContaining([
        ['workflow', spike],
        ['model', 'luna'],
      ]),
    );
    expect(shown[0]).toMatchObject({
      factors: { runs: 3, calls_per_run: 1, tokens_per_call: 1, cost_per_token: 1 },
      acknowledged_at: null,
    });
  });

  it('REQ-598: sends each flag to endpoints subscribed to ai.spend_anomaly, once', async () => {
    // A second pass finds every flag already recorded: nothing new, nothing sent again.
    expect(await sweeper(prod).sweep()).toEqual([]);
    const rows = await prod.tdb.pool.query<{ endpoint_id: string; payload: unknown }>(
      `SELECT endpoint_id, payload FROM webhook_deliveries WHERE event_type = 'ai.spend_anomaly'
       ORDER BY event_id`,
    );
    expect(rows.rows.map((r) => r.endpoint_id)).toEqual([anomalyEndpoint, anomalyEndpoint]);
    expect(rows.rows.some((r) => r.endpoint_id === runOnlyEndpoint)).toBe(false);
    expect(rows.rows.some((r) => r.endpoint_id === otherWorkflowEndpoint)).toBe(false);
    for (const r of rows.rows) {
      const body = SpendAnomalyWebhookPayload.parse(r.payload);
      expect(OutboundWebhookBody.safeParse(r.payload).success).toBe(true);
      expect(body.data).toMatchObject({ driver: 'more_runs', value_micros: '60000000' });
    }
  });

  it('REQ-598: acknowledges a flag once, audits it, and answers a repeat as it was', async () => {
    const [flag] = await list(prod);
    if (flag === undefined) throw new Error('no flag to acknowledge');
    const first = await acknowledge(flag.id);
    expect(first.statusCode, first.body).toBe(200);
    const ack = AiSpendAnomalyAcknowledged.parse(JSON.parse(first.body));
    expect(ack.already).toBe(false);
    expect(ack.anomaly.acknowledged_at).not.toBeNull();
    const again = AiSpendAnomalyAcknowledged.parse(JSON.parse((await acknowledge(flag.id)).body));
    expect(again).toMatchObject({ already: true, anomaly: { id: flag.id } });
    const audit = await prod.tdb.pool.query<{ action: string; summary: unknown }>(
      `SELECT action, summary FROM audit_events WHERE target_type = 'ai_spend_anomaly'
         AND target_id = $1`,
      [flag.id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'ai_spend_anomaly_acknowledged',
        summary: {
          subject_kind: flag.subject_kind,
          subject: flag.subject,
          day: flag.day,
          metric: flag.metric,
        },
      },
    ]);
    // Open flags come first.
    expect((await list(prod)).at(-1)?.id).toBe(flag.id);
  });

  it('REQ-598: answers 404 for an unknown flag and 400 for a malformed id', async () => {
    const missing = await acknowledge(`san_${'0'.repeat(32)}`);
    expect(missing.statusCode).toBe(404);
    expect(ErrorBody.parse(JSON.parse(missing.body)).error.code).toBe('not_found');
    expect((await acknowledge('nope')).statusCode).toBe(400);
  });
});

describe('spend anomaly flags without webhooks or the flag (REQ-598)', () => {
  it('REQ-598: records flags without RELAY_WEBHOOKS, and sends nothing', async () => {
    await history(quiet, 'wf_spike', 'luna', 30);
    expect((await sweeper(quiet).sweep()).length).toBe(2);
    const sent = await quiet.tdb.pool.query(`SELECT 1 FROM webhook_deliveries`);
    expect(sent.rowCount).toBe(0);
  });

  it('REQ-598: is off by default and refused under graded: no sweep and no routes', async () => {
    expect(off.spendAnomalies).toBeUndefined();
    expect(graded.spendAnomalies).toBeUndefined();
    for (const h of [off, graded]) {
      const res = await h.app.inject({ method: 'GET', url: '/ai/spend-anomalies', headers: AUTH });
      expect(res.statusCode).toBe(404);
    }
  });
});
