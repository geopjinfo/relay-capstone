import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiSpendAnomalies,
  AiSpendAnomalyAcknowledged,
  API_KEY_SCOPES,
  CreatedApiKey,
  ErrorBody,
  OutboundWebhookBody,
  SpendAnomalyWebhookPayload,
  WebhookWithSecret,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-598, D-1611/D-1612: the daily sweep flags yesterday's spend against its trailing median,
// records each flag once, queues an ai.spend_anomaly delivery, and members acknowledge it.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 7);

let prod: ApiHarness;
let quiet: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

/** Yesterday (UTC, a minute ago to match the settle delay) minus `back` days, at noon. */
const dayAt = (back: number): string =>
  `((((now() - interval '1 minute') AT TIME ZONE 'UTC')::date - 1 - ${String(back)})::timestamp AT TIME ZONE 'UTC' + interval '12 hours')`;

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
    // Flags without webhooks: recorded, never sent. Sessions need a sign-in method on.
    startApi({ env: { ...env, RELAY_LOCAL_LOGIN: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), quiet.close(), off.close(), graded.close()]);
});

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `anomaly-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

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
    // Two apis on one database sweep the same day at once: each flag is recorded once, and the
    // day is marked judged once.
    const twin = await startApi({
      database: quiet.tdb,
      env: {
        RELAY_PROFILE: 'production',
        RELAY_COST_LEDGER: 'true',
        RELAY_SPEND_ANOMALIES: 'true',
      },
    });
    try {
      const [a, b] = await Promise.all([sweeper(quiet).sweep(), sweeper(twin).sweep()]);
      expect(a.length + b.length).toBe(2);
    } finally {
      await twin.close();
    }
    const recorded = await quiet.tdb.pool.query(`SELECT 1 FROM ai_spend_anomalies`);
    expect(recorded.rowCount).toBe(2);
    const judged = await quiet.tdb.pool.query<{ flags: number }>(
      `SELECT flags FROM ai_spend_anomaly_days WHERE judged_at IS NOT NULL`,
    );
    expect(judged.rows).toEqual([{ flags: 2 }]);
    const sent = await quiet.tdb.pool.query(`SELECT 1 FROM webhook_deliveries`);
    expect(sent.rowCount).toBe(0);
  });

  it('REQ-598: judges a day once: a later pass skips the ledger read', async () => {
    // A spike booked after the day was judged isn't read on the next hourly pass...
    await history(quiet, 'wf_late', 'late-model', 30);
    expect(await sweeper(quiet).sweep()).toEqual([]);
    // ...though the same ledger flags it once the day is no longer judged or rolled up.
    await quiet.tdb.pool.query(`DELETE FROM ai_spend_anomaly_days`);
    await quiet.tdb.pool.query(`DELETE FROM ai_spend_daily`);
    const late = await sweeper(quiet).sweep();
    expect(late.map((f) => f.subject)).toEqual(expect.arrayContaining(['wf_late', 'late-model']));
  });

  it('REQ-598: only an admin acknowledges: an editor session and an API key get 403', async () => {
    const [flag] = await list(quiet);
    if (flag === undefined) throw new Error('no flag to acknowledge');
    const url = `/ai/spend-anomalies/${flag.id}/acknowledge`;
    const editor = await quiet.app.inject({
      method: 'POST',
      url,
      headers: await member(quiet, 'editor'),
    });
    expect(editor.statusCode, editor.body).toBe(403);
    const made = await quiet.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'all-scopes', scopes: [...API_KEY_SCOPES] }),
    });
    expect(made.statusCode, made.body).toBe(201);
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const byKey = await quiet.app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${key.key}` },
    });
    expect(byKey.statusCode, byKey.body).toBe(403);
    const admin = await quiet.app.inject({
      method: 'POST',
      url,
      headers: await member(quiet, 'admin'),
    });
    expect(admin.statusCode, admin.body).toBe(200);
  });

  it('REQ-598: an endpoint can subscribe to ai.spend_anomaly only with the flag on', async () => {
    const plain = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
        RELAY_WEBHOOKS: 'true',
      },
    });
    try {
      const refused = await plain.app.inject({
        method: 'POST',
        url: '/webhooks',
        headers: JSON_AUTH,
        payload: JSON.stringify({
          url: 'https://hooks.example.test/anomalies',
          event_types: ['run.failed', 'ai.spend_anomaly'],
        }),
      });
      expect(refused.statusCode, refused.body).toBe(400);
      expect(ErrorBody.parse(JSON.parse(refused.body)).error.code).toBe('invalid_request');
    } finally {
      await plain.close();
    }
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
