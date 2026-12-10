import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createOrgUsageRepository,
  createPlanUsageRepository,
  createUnitOfWork,
  ORG_USAGE_TIMEOUT_MS,
  OrgUsageTimeoutError,
  type OrgUsageAiMeter,
  type OrgUsageCount,
  type OrgUsageMetric,
} from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-755: the usage page's counts, read through an owner's function for the caller's org only.
const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const OWNER = 'usr_u_owner';
const ADMIN = 'usr_u_admin';
const MEMBER = 'usr_u_member';
const STRANGER = 'usr_v_owner';
const OWNER_W = 'usr_w_owner';
const COUNTED_AT = '2025-12-31T00:00:00.000Z';
let db: TestDatabase;
// Days of this month before yesterday: the counters hold them, the live count the rest.
let countedDays = 0;
let monthStart = 0;
let wfU1 = '';
let wfU2 = '';

async function run(workspaceId: string, workflowId: string, at: Date, input: string) {
  const id = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, input, trace_id,
                       workspace_id, created_at)
     SELECT $1, w.id, w.definition, 'manual', $2, $3, $4, $5 FROM workflows w WHERE w.id = $6`,
    [id, input, randomBytes(16).toString('hex'), workspaceId, at, workflowId],
  );
  return id;
}

async function step(
  workspaceId: string,
  runId: string,
  seq: number,
  output: string,
  carriedFrom: string | null = null,
) {
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, workspace_id,
                        carried_from_run_id, carried_from_step_seq)
     VALUES ($1, $2, $3, 'notify', 'succeeded', $4, $5, $6, $7)`,
    [
      runId,
      seq,
      `n${String(seq)}`,
      output,
      workspaceId,
      carriedFrom,
      carriedFrom === null ? null : 1,
    ],
  );
}

async function spend(workspaceId: string, workflowId: string, micros: number, operator: boolean) {
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, operator_key)
     VALUES ($1, $2, $3, 1, 1, 1, 'ai', 'm', 'm', 1, 1, $4, 'provider', $5)`,
    [workspaceId, workflowId, newRunId(), micros, operator],
  );
}

const read = (workspaceId: string, counters: boolean, timeoutMs?: number) => {
  const opts = timeoutMs === undefined ? { counters } : { counters, timeoutMs };
  return createUnitOfWork(createDb(db.pool), (ex) => createOrgUsageRepository(ex, opts), {
    workspaceId,
  });
};

async function usage(
  workspaceId: string,
  opts: { counters?: boolean; user?: string; ai?: OrgUsageAiMeter; timeoutMs?: number } = {},
): Promise<Map<OrgUsageMetric, OrgUsageCount>> {
  const uow = read(workspaceId, opts.counters ?? true, opts.timeoutMs);
  const res = await uow.transaction(async (repo) => {
    await repo.bound();
    return {
      ok: true,
      counts: await repo.usage(opts.user ?? OWNER, opts.ai ?? 'ai_operator_spend_micros'),
    };
  });
  return new Map(res.counts.map((c) => [c.metric, c]));
}

const byWs = (c: OrgUsageCount | undefined) =>
  Object.fromEntries((c?.byWorkspace ?? []).map((w) => [w.workspaceId, w.used]));

// A value's size as stored: a computed value has a longer header than the same value in a row,
// so each literal is stored in a scratch row of the same type and measured there.
const PROBE_COLUMN = { jsonb: 'j', text: 't', vector: 'v' } as const;
async function size(literal: string, type: keyof typeof PROBE_COLUMN): Promise<number> {
  const col = PROBE_COLUMN[type];
  const made = await db.pool.query<{ id: string }>(
    `INSERT INTO usage_probe (${col}) VALUES ($1::${type}) RETURNING id`,
    [literal],
  );
  const read = await db.pool.query<{ n: number }>(
    `SELECT pg_column_size(${col}) AS n FROM usage_probe WHERE id = $1`,
    [made.rows[0]?.id],
  );
  const n = read.rows[0]?.n;
  if (n === undefined) throw new Error(`no probe size for ${type}`);
  return n;
}

const EMBEDDING = `[${Array.from({ length: 1536 }, () => '0.5').join(',')}]`;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE TABLE usage_probe (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, j jsonb, t text, v vector(1536))`);
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_u', 'U'), ('org_v', 'V');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_u1', 'org_u', 'U1'),
      ('ws_u2', 'org_u', 'U2'), ('ws_v1', 'org_v', 'V1');
    INSERT INTO users (id, email) VALUES ('${OWNER}', 'uo@example.test'),
      ('${ADMIN}', 'ua@example.test'), ('${MEMBER}', 'um@example.test'),
      ('${STRANGER}', 'vo@example.test');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${OWNER}', 'org_u', 'owner'),
      ('${ADMIN}', 'org_u', 'admin'), ('${MEMBER}', 'org_u', 'member'),
      ('${STRANGER}', 'org_v', 'owner');
    INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
      ('ws_u1', '${OWNER}', 'owner'), ('ws_u1', '${MEMBER}', 'editor'),
      ('ws_u2', '${OWNER}', 'owner'), ('ws_v1', '${STRANGER}', 'owner')`);
  // Today is the database's, as the function reads it, so a row near midnight can't disagree.
  const clock = await db.pool.query<{ now: Date }>('SELECT now() AS now');
  const now = (clock.rows[0] ?? { now: new Date() }).now.getTime();
  const today = Date.parse(isoDay(now));
  monthStart = Date.parse(`${isoDay(now).slice(0, 8)}01`);
  const live = Math.max(monthStart, today - DAY_MS);
  // Counters on every day from the last of the previous month to today; only this month's days
  // before yesterday count, the rest is the live count's or another month's. Org V's rows are
  // counted later than org U's, so a counted_at that leaked across orgs would show.
  for (let d = monthStart - DAY_MS; d <= today; d += DAY_MS) {
    await db.pool.query(
      `INSERT INTO org_usage_daily (org_id, day, meter, value, counted_at) VALUES
         ('org_u', $1, 'runs', 10, $2), ('org_u', $1, 'steps', 20, $2),
         ('org_u', $1, 'ai_spend_micros', 1000, $2),
         ('org_u', $1, 'ai_operator_spend_micros', 300, $2),
         ('org_v', $1, 'runs', 5000, now()), ('org_v', $1, 'steps', 5000, now())`,
      [isoDay(d), d === today ? COUNTED_AT : '2025-01-01T00:00:00Z'],
    );
    if (d >= monthStart && d < live) countedDays += 1;
  }
  wfU1 = await insertWorkflow(db.pool, { workspaceId: 'ws_u1' });
  wfU2 = await insertWorkflow(db.pool, { workspaceId: 'ws_u2' });
  await insertWorkflow(db.pool, { workspaceId: 'ws_u1' });
  const wfV = await insertWorkflow(db.pool, { workspaceId: 'ws_v1' });
  const r1 = await run('ws_u1', wfU1, new Date(now), '{"order": 1}');
  await run('ws_u2', wfU2, new Date(now), '{"order": 2}');
  await step('ws_u1', r1, 1, '{"sent": true}');
  // A recovered run's copied step ran once, in its source: never counted again (REQ-751).
  await step('ws_u1', r1, 2, '{"copied": true}', r1);
  const rv = await run('ws_v1', wfV, new Date(now), '{"other": "org"}');
  await step('ws_v1', rv, 1, '{"other": "org"}');
  await spend('ws_u1', wfU1, 500, true);
  await spend('ws_u2', wfU2, 700, false);
  await spend('ws_v1', wfV, 9999, true);
  await db.pool.query(`INSERT INTO ai_operator_usage (workspace_id, origin, ref, model,
      prompt_tokens, completion_tokens, cost_micros) VALUES
      ('ws_u2', 'embedding', 'kb', 'e', 1, 0, 40), ('ws_v1', 'compile', 'c', 'm', 1, 1, 8888)`);

  // Org W: its counters come from the rollup's own count, not seeded by hand, and its second
  // workspace is archived once it holds a run.
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_w', 'W');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_w1', 'org_w', 'W1'),
      ('ws_w2', 'org_w', 'W2');
    INSERT INTO users (id, email) VALUES ('${OWNER_W}', 'wo@example.test');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${OWNER_W}', 'org_w', 'owner')`);
  const wfW1 = await insertWorkflow(db.pool, { workspaceId: 'ws_w1' });
  const wfW2 = await insertWorkflow(db.pool, { workspaceId: 'ws_w2' });
  await run('ws_w1', wfW1, new Date(now), '{"w": 1}');
  const rw2 = await run('ws_w2', wfW2, new Date(now), '{"archived": "input"}');
  await step('ws_w2', rw2, 1, '{"archived": "output"}');
  // The first of the month: before yesterday from the 3rd on, so the counters hold it then.
  const early = new Date(monthStart + 3_600_000);
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, operator_key, created_at)
     VALUES ('ws_w1', $1, $2, 1, 1, 1, 'ai', 'm', 'm', 1, 1, 100, 'provider', true, $3),
            ('ws_w1', $1, $4, 1, 1, 1, 'ai', 'm', 'm', 1, 1, 200, 'provider', false, $3)`,
    [wfW1, newRunId(), early, newRunId()],
  );
  await db.pool.query(
    `INSERT INTO ai_operator_usage (workspace_id, origin, ref, model, prompt_tokens,
       completion_tokens, cost_micros, created_at) VALUES
       ('ws_w1', 'compile', 'early', 'm', 1, 1, 60, $1), ('ws_w1', 'eval', 'now', 'm', 1, 1, 7, now())`,
    [early],
  );
  for (let d = monthStart; d < live; d += DAY_MS) {
    await db.pool.query(
      `INSERT INTO org_usage_daily (org_id, day, meter, value, counted_at)
       SELECT c.org_id, $1::date, c.meter, c.value, now() FROM relay_usage_count($1::date) c
        WHERE c.org_id = 'org_w'`,
      [isoDay(d)],
    );
  }
  await db.pool.query(`UPDATE workspaces SET archived_at = now() WHERE id = 'ws_w2'`);
});
afterAll(async () => db.drop());

describe('org usage (REQ-755)', () => {
  it('REQ-755: runs and steps are the counters before yesterday plus a live count, split by workspace', async () => {
    const u = await usage('ws_u2');
    expect(u.get('runs')?.used).toBe(countedDays * 10 + 2);
    expect(byWs(u.get('runs'))).toEqual({ ws_u1: 1, ws_u2: 1 });
    // The copied step of a recovered run isn't counted.
    expect(u.get('steps')?.used).toBe(countedDays * 20 + 1);
    expect(byWs(u.get('steps'))).toEqual({ ws_u1: 1, ws_u2: 0 });
  });

  it('REQ-755: with metering off every count is live over the month and no counter is read', async () => {
    const u = await usage('ws_u1', { counters: false });
    expect(u.get('runs')?.used).toBe(2);
    expect(u.get('steps')?.used).toBe(1);
    expect(u.get('ai_spend_micros')?.used).toBe(540);
  });

  it("REQ-755: the AI spend line counts the operator's key (ledger and calls outside runs), or all spend when asked", async () => {
    const operator = await usage('ws_u1');
    expect(operator.get('ai_spend_micros')?.used).toBe(countedDays * 300 + 540);
    expect(byWs(operator.get('ai_spend_micros'))).toEqual({ ws_u1: 500, ws_u2: 40 });
    const all = await usage('ws_u1', { ai: 'ai_spend_micros' });
    expect(all.get('ai_spend_micros')?.used).toBe(countedDays * 1000 + 1240);
    expect(byWs(all.get('ai_spend_micros'))).toEqual({ ws_u1: 500, ws_u2: 740 });
  });

  it('REQ-755: members, workspaces and workflows are counted live, members by workspace role', async () => {
    const u = await usage('ws_u1');
    expect(u.get('members')?.used).toBe(3);
    expect(byWs(u.get('members'))).toEqual({ ws_u1: 2, ws_u2: 1 });
    expect(u.get('workspaces')?.used).toBe(2);
    // One workspace each is the count itself, so there is no split to show.
    expect(u.get('workspaces')?.byWorkspace).toEqual([]);
    expect(u.get('workflows')?.used).toBe(3);
    expect(byWs(u.get('workflows'))).toEqual({ ws_u1: 2, ws_u2: 1 });
  });

  it('REQ-755: storage is the stored bytes of run inputs, step outputs, samples and knowledge-base chunks', async () => {
    const before = await usage('ws_u1');
    const input1 = await size('{"order": 1}', 'jsonb');
    const input2 = await size('{"order": 2}', 'jsonb');
    const outputs =
      (await size('{"sent": true}', 'jsonb')) + (await size('{"copied": true}', 'jsonb'));
    expect(before.get('storage_bytes')?.used).toBe(input1 + input2 + outputs);
    expect(byWs(before.get('storage_bytes'))).toEqual({ ws_u1: input1 + outputs, ws_u2: input2 });
    await db.pool.query(
      `INSERT INTO workflow_samples (workspace_id, workflow_id, id, kind, name, data, expires_at)
       VALUES ('ws_u2', $1, 'smp_usage1', 'trigger', 's', '{"sample": "data"}',
               now() + interval '1 day')`,
      [wfU2],
    );
    await db.pool.query(`INSERT INTO knowledge_bases (workspace_id, name, embedding_model)
        VALUES ('ws_u2', 'kb', 'e')`);
    const doc = await db.pool.query<{ id: string }>(
      `INSERT INTO kb_documents (workspace_id, kb_name, title, bytes, chunk_count)
       VALUES ('ws_u2', 'kb', 'd', 5, 1) RETURNING id`,
    );
    await db.pool.query(
      `INSERT INTO kb_chunks (workspace_id, kb_name, document_id, seq, text, embedding)
       VALUES ('ws_u2', 'kb', $1, 0, 'hello', $2::vector)`,
      [doc.rows[0]?.id, EMBEDDING],
    );
    const added =
      (await size('{"sample": "data"}', 'jsonb')) +
      (await size('hello', 'text')) +
      (await size(EMBEDDING, 'vector'));
    const after = await usage('ws_u1');
    expect(after.get('storage_bytes')?.used).toBe(input1 + input2 + outputs + added);
    expect(byWs(after.get('storage_bytes'))).toEqual({
      ws_u1: input1 + outputs,
      ws_u2: input2 + added,
    });
  });

  it('REQ-755: with metering on, an org the rollup has not counted this month reads every number live', async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_x', 'X');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_x1', 'org_x', 'X1');
      INSERT INTO users (id, email) VALUES ('usr_x_owner', 'xo@example.test');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_x_owner', 'org_x', 'owner')`);
    const wfX = await insertWorkflow(db.pool, { workspaceId: 'ws_x1' });
    // The first of the month is before yesterday from the 3rd on, where counters would stand in.
    await run('ws_x1', wfX, new Date(monthStart + 3_600_000), '{"x": 1}');
    await run('ws_x1', wfX, new Date(), '{"x": 2}');
    const x = await usage('ws_x1', { user: 'usr_x_owner', counters: true });
    expect(x.get('runs')?.used).toBe(2);
    expect(byWs(x.get('runs'))).toEqual({ ws_x1: 2 });
  });

  it('REQ-755: storage counts a large value as stored, after compression, not as its text length', async () => {
    const big = JSON.stringify({ text: 'relay '.repeat(20_000) });
    const before = (await usage('ws_u1')).get('storage_bytes')?.used ?? 0;
    await run('ws_u1', wfU1, new Date(), big);
    const after = (await usage('ws_u1')).get('storage_bytes')?.used ?? 0;
    expect(after - before).toBeGreaterThan(0);
    expect(after - before).toBeLessThan(big.length / 10);
  });

  it("REQ-755: no row of another org is counted, and the other org's counts are its own", async () => {
    const v = await usage('ws_v1', { user: STRANGER });
    expect(v.get('runs')?.used).toBe(countedDays * 5000 + 1);
    expect(byWs(v.get('runs'))).toEqual({ ws_v1: 1 });
    expect(v.get('ai_spend_micros')?.used).toBe(9999 + 8888);
    expect(v.get('workspaces')?.used).toBe(1);
  });

  it("REQ-755: only the org's owners and admins may read, through the api role, in one of its workspaces", async () => {
    expect((await usage('ws_u1', { user: ADMIN })).get('workspaces')?.used).toBe(2);
    await expect(usage('ws_u1', { user: MEMBER })).rejects.toMatchObject({ code: '42501' });
    // The owner of another org, naming this org's workspace, is refused too.
    await expect(usage('ws_u1', { user: STRANGER })).rejects.toMatchObject({ code: '42501' });
    const client = await db.pool.connect();
    const asRole = async (role: string, workspaceId: string | null) => {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${role}`);
      if (workspaceId !== null) {
        await client.query("SELECT set_config('relay.workspace_id', $1, true)", [workspaceId]);
      }
    };
    const call = (meter: string) =>
      client.query(
        `SELECT used FROM relay_org_usage($1, false, $2)
          WHERE metric = 'workspaces' AND workspace_id IS NULL`,
        [OWNER, meter],
      );
    try {
      await asRole('relay_api', null);
      await expect(call('ai_spend_micros')).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await asRole('relay_api', 'ws_u1');
      await expect(call('runs')).rejects.toMatchObject({ code: '22023' });
      await client.query('ROLLBACK');
      await asRole('relay_api', 'ws_u1');
      expect((await call('ai_spend_micros')).rows).toEqual([{ used: '2' }]);
      await client.query('ROLLBACK');
      await asRole('relay_worker', 'ws_u1');
      await expect(call('ai_spend_micros')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-755: an operator call before yesterday stays in the AI total with counters on, and the split never exceeds it', async () => {
    for (const [ai, expected] of [
      ['ai_operator_spend_micros', 100 + 60 + 7],
      ['ai_spend_micros', 100 + 200 + 60 + 7],
    ] as const) {
      for (const counters of [true, false]) {
        const u = await usage('ws_w1', { user: OWNER_W, ai, counters });
        const line = u.get('ai_spend_micros');
        // Nothing was purged, so the total is exactly the split's sum.
        expect([ai, counters, line?.used]).toEqual([ai, counters, expected]);
        expect(byWs(line)).toEqual({ ws_w1: expected, ws_w2: 0 });
      }
    }
  });

  it('REQ-755: an archived workspace is still in the split and in storage', async () => {
    const u = await usage('ws_w1', { user: OWNER_W });
    expect(byWs(u.get('runs'))).toEqual({ ws_w1: 1, ws_w2: 1 });
    expect(byWs(u.get('steps'))).toEqual({ ws_w1: 0, ws_w2: 1 });
    expect(byWs(u.get('workflows'))).toEqual({ ws_w1: 1, ws_w2: 1 });
    const archived =
      (await size('{"archived": "input"}', 'jsonb')) +
      (await size('{"archived": "output"}', 'jsonb'));
    const own = await size('{"w": 1}', 'jsonb');
    expect(byWs(u.get('storage_bytes'))).toEqual({ ws_w1: own, ws_w2: archived });
    expect(u.get('storage_bytes')?.used).toBe(own + archived);
  });

  it('REQ-755: a read past its statement timeout fails as OrgUsageTimeoutError and keeps nothing', async () => {
    const blocker = await db.pool.connect();
    try {
      // A table the count reads, held so the read waits until its own timeout cancels it.
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE workflow_samples IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      const pending = usage('ws_u1', { timeoutMs: 200 });
      await expect(pending).rejects.toBeInstanceOf(OrgUsageTimeoutError);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    // The timeout was the transaction's own: the next read on the pool runs as before.
    expect((await usage('ws_u1')).get('workspaces')?.used).toBe(2);
    expect(ORG_USAGE_TIMEOUT_MS).toBe(5_000);
  });

  it('REQ-755: the period is the UTC month and counted_at the latest rollup of the org, null with metering off', async () => {
    const period = (counters: boolean) =>
      read('ws_u1', counters).transaction(async (repo) => ({ ok: true, p: await repo.period() }));
    const on = (await period(true)).p;
    expect(on.start.getTime()).toBe(monthStart);
    expect(on.end.toISOString().slice(8)).toBe('01T00:00:00.000Z');
    expect(on.end.getTime()).toBeGreaterThan(monthStart + 27 * DAY_MS);
    // Org V's rows were counted later, but only org U's are read.
    expect(on.countedAt?.toISOString()).toBe(COUNTED_AT);
    expect((await period(false)).p.countedAt).toBeNull();
  });
});

describe('plan storage (REQ-752 part four)', () => {
  const plan = (workspaceId: string, timeoutMs?: number) =>
    createUnitOfWork(
      createDb(db.pool),
      (ex) =>
        createPlanUsageRepository(
          ex,
          timeoutMs === undefined ? { counters: false } : { counters: false, timeoutMs },
        ),
      { workspaceId },
    );

  it("REQ-752: the plan gate's storage total is the usage page's storage_bytes, for the transaction's org", async () => {
    for (const [ws, user] of [
      ['ws_u2', OWNER],
      ['ws_w1', OWNER_W],
      ['ws_v1', STRANGER],
    ] as const) {
      const page = (await usage(ws, { user })).get('storage_bytes')?.used;
      const gate = await plan(ws).transaction(async (p) => ({ ok: true, n: await p.storage() }));
      expect([ws, gate.n]).toEqual([ws, page]);
    }
  });

  it('REQ-752: the storage read restores the transaction statement timeout it shortened', async () => {
    // The write that follows the check (a KB upload's chunks) keeps the pool's own timeout.
    const timeout = sql<{ t: string }>`SELECT current_setting('statement_timeout') AS t`;
    const res = await createUnitOfWork(
      createDb(db.pool),
      (ex) => ({ repo: createPlanUsageRepository(ex, { counters: false }), ex }),
      { workspaceId: 'ws_u1' },
    ).transaction(async ({ repo, ex }) => {
      const before = (await timeout.execute(ex)).rows[0]?.t;
      await repo.storage();
      return { ok: true, before, after: (await timeout.execute(ex)).rows[0]?.t };
    });
    expect(res.before).toBeDefined();
    expect(res.after).toBe(res.before);
  });

  it('REQ-752: a storage read past its timeout fails as OrgUsageTimeoutError', async () => {
    const blocker = await db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE workflow_samples IN ACCESS EXCLUSIVE MODE');
      const pending = plan('ws_u1', 200).transaction(async (p) => ({
        ok: true,
        n: await p.storage(),
      }));
      await expect(pending).rejects.toBeInstanceOf(OrgUsageTimeoutError);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it("REQ-752: a JSON value's estimate is at least what a row stores for it", async () => {
    const value = { sample: 'data', n: [1, 2, 3] };
    const est = await plan('ws_u1').transaction(async (p) => ({
      ok: true,
      n: await p.jsonBytes(value),
    }));
    expect(est.n).toBeGreaterThanOrEqual(await size(JSON.stringify(value), 'jsonb'));
  });

  it('REQ-752: only the api role may read storage, and only with a workspace set', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await expect(client.query('SELECT relay_plan_storage()')).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_v1', true)");
      const v = await client.query<{ n: string }>('SELECT relay_plan_storage() AS n');
      expect(Number(v.rows[0]?.n)).toBeGreaterThan(0);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_v1', true)");
      await expect(client.query('SELECT relay_plan_storage()')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
