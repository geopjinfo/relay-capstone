import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPool,
  createRepositories,
  ORG_DUE_BUDGET,
  ORG_DUE_CAP,
  type Database,
  type DueByOrg,
} from '@relay/db';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-745: the per-org due-work read behind relay_org_jobs_due. It runs every 30 s per worker,
// not per claim, but it must still stay off a jobs scan with one org's deep backlog.
const DEEP_DUE = 10_000;
const LIGHT_ORGS = 20;
const READ_BUDGET_MS = 50;

let db: TestDatabase;
let pool: pg.Pool;
let kdb: Kysely<Database>;
const seen: CompiledQuery[] = [];

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Loops'?: number;
  readonly Plans?: readonly PlanNode[];
}
interface ExplainResult {
  readonly Plan: PlanNode;
  readonly 'Execution Time': number;
}
const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

let seq = 0;
/** An org with one workspace, so the jobs trigger fills org_id from it. */
async function org(id: string): Promise<string> {
  const ws = `ws_${id}`;
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [id]);
  await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [ws, id]);
  return ws;
}

/** `count` jobs in a workspace, all in one state with one run_at offset and priority credit. */
async function jobs(
  ws: string,
  count: number,
  opts: { state?: 'ready' | 'leased' | 'parked'; offsetMs?: number; priorityMs?: number } = {},
): Promise<void> {
  const wf = await insertWorkflow(db.pool, { workspaceId: ws });
  seq += 1;
  const prefix = `run_d${String(seq)}_`;
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       workspace_id)
     SELECT $1 || g, w.id, w.definition, 'queued', 'manual', md5(g::text), $3
       FROM workflows w, generate_series(1, $4::int) g WHERE w.id = $2`,
    [prefix, wf, ws, count],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, priority_ms, workspace_id, lease_owner,
                       lease_expires_at)
     SELECT $1 || g, $2, now() + $3 * interval '1 millisecond' + g * interval '1 ms', $4, $5,
            CASE WHEN $2 = 'leased' THEN 'w1' END,
            CASE WHEN $2 = 'leased' THEN now() + interval '1 minute' END
       FROM generate_series(1, $6::int) g`,
    [prefix, opts.state ?? 'ready', opts.offsetMs ?? -60_000, opts.priorityMs ?? 0, ws, count],
  );
}

async function dueByOrg(topN: number): Promise<DueByOrg> {
  return createRepositories(kdb).jobs.dueByOrg(topN);
}

async function explain(query: CompiledQuery): Promise<ExplainResult> {
  const res = await db.pool.query<{ 'QUERY PLAN': readonly ExplainResult[] }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`,
    [...query.parameters],
  );
  const plan = res.rows[0]?.['QUERY PLAN'][0];
  if (plan === undefined) throw new Error('EXPLAIN returned no plan');
  return plan;
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  kdb = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    log: (event) => {
      if (event.level === 'query') seen.push(event.query);
    },
  });
}, 60_000);
afterAll(async () => {
  await kdb.destroy();
  await db.drop();
});

describe('per-org due work (REQ-745)', () => {
  it('REQ-745: counts due ready jobs for the top N orgs, most first, and sums the rest as other', async () => {
    const a = await org('org_a');
    const b = await org('org_b');
    const c = await org('org_c');
    await jobs(a, 5);
    await jobs(b, 3);
    await jobs(c, 3);
    await jobs('ws_default', 1);
    // Not due work: future, leased, parked, or still inside its priority credit.
    await jobs(a, 4, { offsetMs: 60_000 });
    await jobs(b, 4, { state: 'leased' });
    await jobs(c, 4, { state: 'parked' });
    await jobs(c, 2, { offsetMs: -1_000, priorityMs: 60_000 });
    // An org with only future work has nothing due and isn't listed.
    await jobs(await org('org_later'), 2, { offsetMs: 60_000 });

    expect(await dueByOrg(2)).toEqual({
      top: [
        { orgId: 'org_a', due: 5 },
        { orgId: 'org_b', due: 3 },
      ],
      other: 4,
      partial: false,
    });
    expect(await dueByOrg(10)).toEqual({
      top: [
        { orgId: 'org_a', due: 5 },
        { orgId: 'org_b', due: 3 },
        { orgId: 'org_c', due: 3 },
        { orgId: 'org_default', due: 1 },
      ],
      other: 0,
      partial: false,
    });
    await expect(dueByOrg(0)).rejects.toThrow(RangeError);
  });

  it('REQ-745: the read walks the ready org index, never scans jobs, and stays cheap with a deep backlog', async () => {
    await db.pool.query(`TRUNCATE jobs CASCADE`);
    await jobs(await org('org_deep'), DEEP_DUE);
    for (let n = 0; n < LIGHT_ORGS; n++) await jobs(await org(`org_l${String(n)}`), 1);
    await db.pool.query('ANALYZE jobs');

    seen.length = 0;
    const out = await dueByOrg(10);
    expect(out.top[0]).toEqual({ orgId: 'org_deep', due: DEEP_DUE });
    expect(out.top).toHaveLength(10);
    expect(out.other).toBe(LIGHT_ORGS - 9);
    const query = seen.find((q) => q.sql.includes('WITH RECURSIVE walk'));
    if (query === undefined) throw new Error('dueByOrg sent no statement');

    await explain(query);
    const runs = [await explain(query), await explain(query), await explain(query)];
    const all = runs.flatMap((p) => nodes(p.Plan));
    expect(
      all.filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'jobs'),
    ).toEqual([]);
    expect(all.some((n) => n['Index Name'] === 'jobs_ready_org_run_at_idx')).toBe(true);
    expect(Math.min(...runs.map((p) => p['Execution Time']))).toBeLessThan(READ_BUDGET_MS);
  });

  it('REQ-745: orgs above the per-org cap read as the cap, still ranked, with the rest counted', async () => {
    await db.pool.query(`TRUNCATE jobs CASCADE`);
    for (const id of ['org_cap_b', 'org_cap_a', 'org_cap_c']) {
      await jobs(await org(id), ORG_DUE_CAP + 1);
    }
    await jobs(await org('org_cap_light'), 3);
    await jobs(await org('org_cap_tiny'), 1);

    expect(await dueByOrg(3)).toEqual({
      top: ['org_cap_a', 'org_cap_b', 'org_cap_c'].map((orgId) => ({ orgId, due: ORG_DUE_CAP })),
      other: 4,
      partial: false,
    });
  }, 60_000);

  it('REQ-745: with more flooded orgs than the budget covers, the read stops at the budget, says so, and stays bounded', async () => {
    // On top of the last test's three flooded orgs and two light ones, nine more flooded orgs.
    // The walk goes in org id order and each org costs one probe plus its counted jobs, so the
    // budget covers org_cap_a to org_cap_x5 whole, part of org_cap_x6, and none of x7 or x8.
    for (let n = 0; n < 9; n++) await jobs(await org(`org_cap_x${String(n)}`), ORG_DUE_CAP + 1);
    await db.pool.query('ANALYZE jobs');

    seen.length = 0;
    const out = await dueByOrg(20);
    expect(out.partial).toBe(true);
    const flooded = ['org_cap_a', 'org_cap_b', 'org_cap_c'].concat(
      [0, 1, 2, 3, 4, 5].map((n) => `org_cap_x${String(n)}`),
    );
    const lastDue =
      ORG_DUE_BUDGET - 3 * (ORG_DUE_CAP + 1) - (3 + 1) - (1 + 1) - 6 * (ORG_DUE_CAP + 1) - 1;
    expect(out).toEqual({
      top: [
        ...flooded.map((orgId) => ({ orgId, due: ORG_DUE_CAP })),
        { orgId: 'org_cap_x6', due: lastDue },
        { orgId: 'org_cap_light', due: 3 },
        { orgId: 'org_cap_tiny', due: 1 },
      ],
      other: 0,
      partial: true,
    });
    // Still ranked under a top N, with the walked rest summed.
    const top3 = await dueByOrg(3);
    expect(top3.top.map((o) => o.orgId)).toEqual(['org_cap_a', 'org_cap_b', 'org_cap_c']);
    expect(top3.other).toBe(6 * ORG_DUE_CAP + lastDue + 4);
    const query = seen.find((q) => q.sql.includes('WITH RECURSIVE walk'));
    if (query === undefined) throw new Error('dueByOrg sent no statement');

    const plan = await explain(query);
    const jobScans = nodes(plan.Plan).filter((n) => n['Relation Name'] === 'jobs');
    expect(jobScans.filter((n) => n['Node Type'] === 'Seq Scan')).toEqual([]);
    const visited = jobScans.reduce(
      (sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1),
      0,
    );
    // One probe per org walked plus each counted job: the budget, whatever the flood.
    expect(visited).toBeLessThanOrEqual(ORG_DUE_BUDGET + 20);
    expect(plan['Execution Time']).toBeLessThan(2_000);
  }, 120_000);

  it('REQ-745: one worker reads at a time; the read lock is held for its transaction only', async () => {
    const other = (): Promise<boolean> => createRepositories(kdb).jobs.tryLockOrgDueRead();
    await kdb.transaction().execute(async (trx) => {
      expect(await createRepositories(trx).jobs.tryLockOrgDueRead()).toBe(true);
      expect(await other()).toBe(false);
    });
    expect(await other()).toBe(true);
    // Taken outside a transaction it ends with its statement, so nothing is left held.
    expect(await other()).toBe(true);
  });
});
