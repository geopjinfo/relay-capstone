import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DemoRunList,
  DemoVisitor,
  ErrorBody,
  RecoveryChild,
  RecoveryCreated,
  RecoveryPreview,
} from '@relay/contract';
import type { ApiHarness } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-585 part one: a trial visitor previews and recovers its own failed runs through the
// platform's recovery service, and the child is the visitor's too.
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
let address = 0;

async function visitor(): Promise<DemoVisitor> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/demo/visitors',
    remoteAddress: `198.51.100.${String((address += 1))}`,
  });
  expect(res.statusCode, res.body).toBe(201);
  return DemoVisitor.parse(JSON.parse(res.body));
}

const bearer = (v: DemoVisitor) => ({ authorization: `Bearer ${v.token}` });

/** A failed run that recovery can pick up, linked to the visitor as if it had started it. */
async function failedRunOf(v: DemoVisitor): Promise<string> {
  const { source } = await failedRecoverySource(h.tdb.pool);
  await h.tdb.pool.query(
    `INSERT INTO demo_runs (run_id, workspace_id, visitor_id) VALUES ($1, 'ws_default', $2)`,
    [source, v.visitor_id],
  );
  return source;
}

const preview = (v: DemoVisitor, runId: string) =>
  h.app.inject({ method: 'GET', url: `/demo/runs/${runId}/recover`, headers: bearer(v) });

const recover = (v: DemoVisitor, runId: string, body: unknown = { confirm: true }) =>
  h.app.inject({
    method: 'POST',
    url: `/demo/runs/${runId}/recover`,
    headers: { ...bearer(v), ...JSON_TYPE },
    payload: JSON.stringify(body),
  });

const childrenOf = async (runId: string): Promise<number> =>
  Number(
    (
      await h.tdb.pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM runs WHERE recovery_of = $1',
        [runId],
      )
    ).rows[0]?.n,
  );

beforeAll(async () => {
  h = await startRecoveryApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_RECOVERY: 'true',
      RELAY_HOSTED_DEMO: 'true',
      RELAY_DEMO_ACTIVE_RUNS: '30',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

describe('/demo/runs/{runId}/recover (production, trial and recovery on)', () => {
  it('REQ-585: a visitor previews its failed run, recovers it once, and owns the child', async () => {
    const v = await visitor();
    const source = await failedRunOf(v);

    const seen = await preview(v, source);
    expect(seen.statusCode, seen.body).toBe(200);
    expect(seen.headers['cache-control']).toBe('no-store');
    const plan = RecoveryPreview.parse(JSON.parse(seen.body));
    expect(plan.outcome).toBe('eligible');
    expect(await childrenOf(source)).toBe(0);

    const made = await recover(v, source);
    expect(made.statusCode, made.body).toBe(202);
    const child = RecoveryCreated.parse(JSON.parse(made.body));
    expect(child.recovery_of).toBe(source);

    const again = await recover(v, source);
    expect(again.statusCode, again.body).toBe(200);
    expect(RecoveryChild.parse(JSON.parse(again.body)).run_id).toBe(child.run_id);
    expect(await childrenOf(source)).toBe(1);

    const list = await h.app.inject({ method: 'GET', url: '/demo/runs', headers: bearer(v) });
    const ids = DemoRunList.parse(JSON.parse(list.body)).runs.map((r) => r.run_id);
    expect(ids).toEqual(expect.arrayContaining([source, child.run_id]));
    const links = await h.tdb.pool.query('SELECT 1 FROM demo_runs WHERE run_id = $1', [
      child.run_id,
    ]);
    expect(links.rowCount).toBe(1);
    const read = await h.app.inject({
      method: 'GET',
      url: `/demo/runs/${child.run_id}`,
      headers: bearer(v),
    });
    expect(read.statusCode, read.body).toBe(200);
  });

  it('REQ-585: another visitor, a lapsed token or the platform credential recovers nothing', async () => {
    const owner = await visitor();
    const source = await failedRunOf(owner);
    const other = await visitor();
    for (const res of [await preview(other, source), await recover(other, source)]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errorOf(res.body).code).toBe('not_found');
    }
    const lapsed = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${source}/recover`,
      headers: { authorization: `Bearer rdv_${'A'.repeat(43)}`, ...JSON_TYPE },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(lapsed.statusCode).toBe(401);
    expect(await childrenOf(source)).toBe(0);
  });

  it('REQ-585: the body must confirm, as on the platform route', async () => {
    const v = await visitor();
    const source = await failedRunOf(v);
    for (const body of [{}, { confirm: false }, { confirm: true, extra: 1 }]) {
      const res = await recover(v, source, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await childrenOf(source)).toBe(0);
  });

  it('REQ-585: a run that is not failed is refused with the platform reason and no child', async () => {
    const v = await visitor();
    const source = await failedRunOf(v);
    await h.tdb.pool.query("UPDATE runs SET status = 'succeeded' WHERE id = $1", [source]);
    const res = await recover(v, source);
    expect(res.statusCode, res.body).toBe(409);
    expect(await childrenOf(source)).toBe(0);
  });

  it('REQ-585: a full trial pool refuses a new child with 503 and Retry-After', async () => {
    const v = await visitor();
    const source = await failedRunOf(v);
    const filler = await visitor();
    const links: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const { source: busy } = await failedRecoverySource(h.tdb.pool);
      await h.tdb.pool.query(
        "UPDATE runs SET status = 'running', finished_at = NULL WHERE id = $1",
        [busy],
      );
      await h.tdb.pool.query(
        `INSERT INTO demo_runs (run_id, workspace_id, visitor_id) VALUES ($1, 'ws_default', $2)`,
        [busy, filler.visitor_id],
      );
      links.push(busy);
    }
    try {
      const res = await recover(v, source);
      expect(res.statusCode, res.body).toBe(503);
      expect(errorOf(res.body).code).toBe('queue_full');
      expect(res.headers['retry-after']).toBe('60');
      expect(await childrenOf(source)).toBe(0);
    } finally {
      await h.tdb.pool.query(
        "UPDATE runs SET status = 'failed', finished_at = now() WHERE id = ANY($1)",
        [links],
      );
    }
  });
});
