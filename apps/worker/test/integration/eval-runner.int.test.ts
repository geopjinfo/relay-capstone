import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createEvalWorkRepository,
  createOperatorAiKeyGrants,
  createPool,
  type EvalWorkRepository,
} from '@relay/db';
import { loadCatalog, type AiProvider, type AiResponse } from '@relay/engine';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { operatorUsageBooker } from '../../src/compose.js';
import { createAiKeyPolicy } from '../../src/services/ai-key-policy.js';
import { createEvalRunner, type EvalRunnerDeps } from '../../src/services/eval-runner.js';

// REQ-283 part two (D-1673): workers lease eval runs with SKIP LOCKED and store each case's
// result fenced on the lease. A worker that dies mid-run leaves the cases it finished; the next
// claim resumes at the first case with no result, and the dead holder can't store anything more,
// so no case is scored twice. Runs as the relay_worker role, so its grants are proven too.

const WS = 'ws_default';
const suffix = randomBytes(4).toString('hex');
const WORKER_LOGIN = `relay_worker_ev_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const log = pino({ level: 'silent' });
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  required: ['category'],
};
const CASES = Array.from({ length: 4 }, (_, i) => ({
  id: `c${String(i)}`,
  input: { subject: `ticket ${String(i)}` },
  expected: { category: i % 2 === 0 ? 'billing' : 'bug' },
}));

let db: TestDatabase;
let workerPool: pg.Pool;
let repo: EvalWorkRepository;

function urlAs(login: string): string {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

const answer = (category: string, model = 'alpha-small'): AiResponse => ({
  text: JSON.stringify({ category }),
  model,
  usage: { prompt: 40, completion: 5 },
  finishReason: 'stop',
});

/** Answers each case right, by the number in its subject. */
const rightProvider: AiProvider = {
  complete: (req) => {
    const n = Number(/ticket (\d+)/.exec(req.messages.at(-1)?.content ?? '')?.[1] ?? '0');
    return Promise.resolve(answer(n % 2 === 0 ? 'billing' : 'bug'));
  },
};

function deps(owner: string, provider: AiProvider, shutdown?: AbortSignal): EvalRunnerDeps {
  return {
    repo,
    provider,
    ai: { model: 'alpha-small', maxTokens: 256, timeoutMs: 5_000, allowed: null },
    spec: catalog.node('ai'),
    owner,
    leaseSeconds: 30,
    heartbeatMs: 10_000,
    shutdown: shutdown ?? new AbortController().signal,
    log,
  };
}

async function queueRun(model: string | null = null, version = 1): Promise<string> {
  const id = `evr_${randomUUID()}`;
  await db.pool.query(
    `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total)
     VALUES ($1, $2, 'triage', $3, $4, $5)`,
    [id, WS, version, model, CASES.length],
  );
  return id;
}

async function runRow(id: string): Promise<Record<string, unknown>> {
  const res = await db.pool.query<Record<string, unknown>>(
    'SELECT state, lease_owner, error_code, started_at, finished_at FROM eval_runs WHERE id = $1',
    [id],
  );
  return res.rows[0] ?? {};
}

async function results(id: string): Promise<{ case_index: number; outcome: string }[]> {
  const res = await db.pool.query<{ case_index: number; outcome: string }>(
    'SELECT case_index, outcome FROM eval_results WHERE run_id = $1 ORDER BY case_index',
    [id],
  );
  return res.rows;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `CREATE ROLE ${WORKER_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`,
  );
  workerPool = createPool(
    {
      connectionString: urlAs(WORKER_LOGIN),
      max: 4,
      applicationName: 'relay-worker:evals',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  repo = createEvalWorkRepository(createDb(workerPool), '*');
  await db.pool.query(
    `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, model, cases)
     VALUES ($1, 'triage', 1, 'Classify: {{trigger.body.subject}}', $2, NULL, $3)`,
    [WS, JSON.stringify(SCHEMA), JSON.stringify(CASES)],
  );
});
afterAll(async () => {
  await workerPool.end();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM eval_runs');
});

describe('eval runs on the worker', () => {
  it('REQ-283: scores every case, prices it from ai_prices and finishes the run', async () => {
    const id = await queueRun();
    expect(await createEvalRunner(deps('worker-a', rightProvider)).pass()).toBe(1);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded', lease_owner: null });
    expect((await results(id)).map((r) => r.outcome)).toEqual(['pass', 'pass', 'pass', 'pass']);
    const cost = await db.pool.query<{ cost: string; tokens: number }>(
      `SELECT sum(cost_micros)::text AS cost, sum(prompt_tokens)::int AS tokens
         FROM eval_results WHERE run_id = $1`,
      [id],
    );
    // alpha-small is priced at zero: priced, not unpriced.
    expect(cost.rows[0]).toEqual({ cost: '0', tokens: 160 });
  });

  it('REQ-283: two workers claiming at once never take the same run', async () => {
    const one = await queueRun();
    const two = await queueRun();
    const [a, b, c] = await Promise.all([
      repo.claim('worker-a', 30),
      repo.claim('worker-b', 30),
      repo.claim('worker-c', 30),
    ]);
    const ids = [a?.id, b?.id, c?.id].filter((x) => x !== undefined);
    expect(ids.sort()).toEqual([one, two].sort());
  });

  it('REQ-283: a worker killed mid-run leaves its results, and the next claim resumes with no duplicate', async () => {
    const id = await queueRun();
    // Worker A answers the first two cases, then hangs on the third as if the process died.
    let calls = 0;
    let release: (value: AiResponse) => void = () => undefined;
    const hung = new Promise<AiResponse>((resolve) => {
      release = resolve;
    });
    const dying: AiProvider = {
      complete: (req, signal) => {
        calls += 1;
        return calls <= 2 ? rightProvider.complete(req, signal) : hung;
      },
    };
    const passA = createEvalRunner(deps('worker-a', dying)).pass();
    await expect.poll(async () => (await results(id)).length).toBe(2);

    // A's lease runs out; B claims, skips A's two cases and does the rest.
    await db.pool.query(
      `UPDATE eval_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    expect(await createEvalRunner(deps('worker-b', rightProvider)).pass()).toBe(1);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded' });

    // A wakes up with a stale answer for case 2: fenced, so nothing is stored or finished twice.
    release(answer('bug'));
    await passA;
    const rows = await results(id);
    expect(rows.map((r) => r.case_index)).toEqual([0, 1, 2, 3]);
    expect(rows.every((r) => r.outcome === 'pass')).toBe(true);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded', lease_owner: null });
  });

  it('REQ-283: a cancelled run stores nothing more and stays cancelled', async () => {
    const id = await queueRun();
    const cancelling: AiProvider = {
      complete: async (req, signal) => {
        // The api's cancel, mid-case.
        await db.pool.query(
          `UPDATE eval_runs SET state = 'cancelled', finished_at = now(), lease_owner = NULL,
             lease_expires_at = NULL WHERE id = $1`,
          [id],
        );
        return rightProvider.complete(req, signal);
      },
    };
    await createEvalRunner(deps('worker-a', cancelling)).pass();
    expect(await results(id)).toEqual([]);
    expect(await runRow(id)).toMatchObject({ state: 'cancelled', lease_owner: null });
  });

  it('REQ-283: shutdown hands the lease back so another worker takes the run at once', async () => {
    const id = await queueRun();
    const shutdown = new AbortController();
    const stopping: AiProvider = {
      complete: (_req, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
          shutdown.abort();
        }),
    };
    await createEvalRunner(deps('worker-a', stopping, shutdown.signal)).pass();
    expect(await runRow(id)).toMatchObject({ state: 'running', lease_owner: 'worker-a' });
    const next = await repo.claim('worker-b', 30);
    expect(next?.id).toBe(id);
    expect(next?.done.size).toBe(0);
  });

  it('REQ-283: a model outside the provider config fails the run with eval_model_not_allowed', async () => {
    const id = await queueRun('gpt-huge');
    await createEvalRunner(deps('worker-a', rightProvider)).pass();
    expect(await runRow(id)).toMatchObject({
      state: 'failed',
      error_code: 'eval_model_not_allowed',
      lease_owner: null,
    });
    expect(await results(id)).toEqual([]);
  });

  it('REQ-283: a heartbeat, finish or record from a worker that lost the lease changes nothing', async () => {
    const id = await queueRun();
    const claimed = await repo.claim('worker-a', 30);
    expect(claimed?.id).toBe(id);
    await db.pool.query(`UPDATE eval_runs SET lease_owner = 'worker-b' WHERE id = $1`, [id]);
    expect(await repo.heartbeat(id, 'worker-a', 30)).toBe(false);
    expect(
      await repo.record(id, 'worker-a', {
        caseIndex: 0,
        caseId: 'c0',
        outcome: 'pass',
        output: { category: 'billing' },
        mismatched: [],
        errorCode: null,
        modelReturned: 'alpha-small',
        promptTokens: 1,
        completionTokens: 1,
        costMicros: 0n,
        latencyMs: 1,
      }),
    ).toBe(false);
    expect(await repo.finish(id, 'worker-a', { state: 'succeeded' })).toBe(false);
    expect(await results(id)).toEqual([]);
    expect(await runRow(id)).toMatchObject({ state: 'running', lease_owner: 'worker-b' });
  });

  it('REQ-283: an answer whose stored form breaks the size CHECK is kept as an error case', async () => {
    const id = await queueRun();
    // 30,000 numbers is about 60 KB as JSON but about 90 KB in jsonb's spaced text form.
    const padded: AiProvider = {
      complete: () =>
        Promise.resolve({
          ...answer('billing'),
          text: JSON.stringify({
            category: 'billing',
            pad: Array.from({ length: 30_000 }, () => 1),
          }),
        }),
    };
    await createEvalRunner(deps('worker-a', padded)).pass();
    expect(await runRow(id)).toMatchObject({ state: 'succeeded' });
    const rows = await db.pool.query<{ outcome: string; error_code: string }>(
      'SELECT outcome, error_code FROM eval_results WHERE run_id = $1',
      [id],
    );
    expect(rows.rows).toHaveLength(CASES.length);
    expect(rows.rows.every((r) => r.error_code === 'eval_output_unstorable')).toBe(true);
  });

  it('REQ-283: an answer jsonb refuses (a NUL or a lone surrogate) is kept as an error case', async () => {
    const id = await queueRun();
    let n = 0;
    const odd: AiProvider = {
      complete: () => {
        n += 1;
        const text =
          n % 2 === 0
            ? '{"category":"billing","x":"a\\u0000"}'
            : '{"category":"billing","x":"b\\ud800"}';
        return Promise.resolve({ ...answer('billing'), text });
      },
    };
    await createEvalRunner(deps('worker-a', odd)).pass();
    expect(await runRow(id)).toMatchObject({ state: 'succeeded' });
    const rows = await db.pool.query<{ error_code: string }>(
      'SELECT error_code FROM eval_results WHERE run_id = $1',
      [id],
    );
    expect(rows.rows.map((r) => r.error_code)).toEqual(
      Array(CASES.length).fill('eval_output_unstorable'),
    );
  });

  it('REQ-283: a suite version that cannot be read fails its run instead of looping', async () => {
    await db.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, model, cases)
       VALUES ($1, 'triage', 2, 'Classify: {{trigger.body.subject}}', $2, NULL, '[{"x":1}]')
       ON CONFLICT DO NOTHING`,
      [WS, JSON.stringify(SCHEMA)],
    );
    const id = await queueRun(null, 2);
    expect(await repo.claim('worker-a', 30)).toBeNull();
    expect(await runRow(id)).toMatchObject({
      state: 'failed',
      error_code: 'eval_suite_unreadable',
      lease_owner: null,
    });
  });
});

describe("eval runs on the operator's key in multi mode (REQ-754 part two)", () => {
  const multi = (owner: string): EvalRunnerDeps => {
    const worker = createDb(workerPool);
    return {
      ...deps(owner, rightProvider),
      operatorKey: {
        policy: createAiKeyPolicy({ grants: createOperatorAiKeyGrants(worker), mock: null }),
        book: operatorUsageBooker(worker),
      },
    };
  };
  const booked = async () =>
    (
      await db.pool.query<{ ref: string; origin: string; cost_micros: string | null }>(
        'SELECT ref, origin, cost_micros FROM ai_operator_usage ORDER BY id',
      )
    ).rows;

  it('REQ-754: without the grant the run fails ai_key_required with no case run or booked', async () => {
    const id = await queueRun();
    expect(await createEvalRunner(multi('worker-a')).pass()).toBe(1);
    expect(await runRow(id)).toMatchObject({ state: 'failed', error_code: 'ai_key_required' });
    expect(await results(id)).toEqual([]);
    expect(await booked()).toEqual([]);
  });

  it("REQ-754: with the grant every case runs on the operator's key and is booked as the relay_worker role", async () => {
    await db.pool.query(
      `UPDATE org_plans SET limits = '{"operator_ai_key": true}' WHERE org_id = 'org_default'`,
    );
    try {
      const id = await queueRun();
      expect(await createEvalRunner(multi('worker-a')).pass()).toBe(1);
      expect(await runRow(id)).toMatchObject({ state: 'succeeded' });
      // alpha-small is priced at zero (0068), so each case is booked at 0, not unpriced.
      expect(await booked()).toEqual(
        CASES.map(() => ({ ref: id, origin: 'eval', cost_micros: '0' })),
      );
    } finally {
      await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
    }
  });
});
