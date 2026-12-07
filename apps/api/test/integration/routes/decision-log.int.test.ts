import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DecisionLogPage, ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

interface Seeded {
  readonly id: string;
  readonly workflow: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'closed';
  readonly by?: string;
  readonly at?: string;
  readonly comment?: string;
}

/** One run per approval on a seeded workflow, written straight to the tables. */
async function seedApprovals(h: ApiHarness, rows: readonly Seeded[]): Promise<void> {
  for (const [i, r] of rows.entries()) {
    const runId = `run_dlog_${String(i)}`;
    await h.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
       SELECT $1, w.id, w.definition, 'running', 'manual', '{}', md5($1) FROM workflows w
        WHERE w.id = $2`,
      [runId, r.workflow],
    );
    await h.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
       VALUES ($1, 1, 'gate', 'approval', 'waiting')`,
      [runId],
    );
    const decided = r.status === 'approved' || r.status === 'rejected';
    await h.tdb.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status, decided_by,
                              decided_at, decided_via, comment, created_at)
       VALUES ($1, $2, 'gate', 1, 'Refund?', $3, $4, $5, $6, $7, '2026-01-01T00:00:00Z')`,
      [
        r.id,
        runId,
        r.status,
        decided ? (r.by ?? 'demo-approver') : null,
        decided ? (r.at ?? null) : null,
        decided ? 'demo_token' : null,
        r.comment ?? null,
      ],
    );
  }
}

describe('decisions log (REQ-371, production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    await h.seed();
    await seedApprovals(h, [
      {
        id: 'apr_d1',
        workflow: 'wf_support_triage',
        status: 'approved',
        at: '2026-03-01T10:00:00Z',
        by: 'maya',
      },
      {
        id: 'apr_d2',
        workflow: 'wf_support_triage',
        status: 'rejected',
        at: '2026-03-02T10:00:00Z',
        by: 'arjun',
        comment: '=HYPERLINK("http://x.test")',
      },
      {
        id: 'apr_d3',
        workflow: 'wf_slow_fulfillment',
        status: 'approved',
        at: '2026-03-03T10:00:00Z',
        by: 'maya',
        comment: 'ok, "shipped"',
      },
      {
        id: 'apr_d4',
        workflow: 'wf_slow_fulfillment',
        status: 'approved',
        at: '2026-03-03T10:00:00Z',
        by: 'maya',
      },
      { id: 'apr_d5', workflow: 'wf_support_triage', status: 'pending' },
      { id: 'apr_d6', workflow: 'wf_support_triage', status: 'closed' },
    ]);
  });
  afterAll(async () => {
    await h.close();
  });

  const get = (url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });
  const ids = async (query: string) => {
    const res = await get(`/approvals/decisions${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return DecisionLogPage.parse(JSON.parse(res.body)).decisions.map((d) => d.id);
  };

  it('REQ-371: lists decided approvals only, newest decision first, with ties broken by id', async () => {
    expect(await ids('')).toEqual(['apr_d4', 'apr_d3', 'apr_d2', 'apr_d1']);
  });

  it('REQ-371: filters by decider, workflow, outcome and time, combined with AND', async () => {
    expect(await ids('?decider=maya')).toEqual(['apr_d4', 'apr_d3', 'apr_d1']);
    expect(await ids('?workflowId=wf_slow_fulfillment')).toEqual(['apr_d4', 'apr_d3']);
    expect(await ids('?outcome=rejected')).toEqual(['apr_d2']);
    expect(await ids('?from=2026-03-02T00:00:00.000Z&to=2026-03-03T10:00:00.000Z')).toEqual([
      'apr_d2',
    ]);
    expect(await ids('?decider=maya&workflowId=wf_support_triage')).toEqual(['apr_d1']);
    expect(await ids('?decider=nobody')).toEqual([]);
  });

  it('REQ-371: pages by cursor with nothing skipped or repeated, and refuses a forged cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const q: string =
        cursor === '' ? '?limit=1' : `?limit=1&cursor=${encodeURIComponent(cursor)}`;
      const res = await get(`/approvals/decisions${q}`);
      const page = DecisionLogPage.parse(JSON.parse(res.body));
      seen.push(...page.decisions.map((d) => d.id));
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(['apr_d4', 'apr_d3', 'apr_d2', 'apr_d1']);
    const forged = await get('/approvals/decisions?cursor=not-a-cursor');
    expect(forged.statusCode).toBe(400);
    expect(errorOf(forged.body).code).toBe('invalid_request');
    expect((await get('/approvals/decisions?outcome=closed')).statusCode).toBe(400);
  });

  it('REQ-371: exports the filtered decisions as CSV with formula cells escaped, and audits the export', async () => {
    const res = await get('/approvals/decisions/export?workflowId=wf_support_triage');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain('approval-decisions.csv');
    const lines = res.body.trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'id,decided_at,status,decided_by,decided_by_user_id,decided_via,decided_role,comment,workflow_id,run_id,node_id,step_seq,message,created_at',
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(
      `apr_d2,2026-03-02T10:00:00.000Z,rejected,arjun,,,,"'=HYPERLINK(""http://x.test"")"`,
    );
    expect(lines[2]?.startsWith('apr_d1,')).toBe(true);
    const audit = await h.tdb.pool.query<{ summary: { rows: number; filter: unknown } }>(
      `SELECT summary FROM audit_events WHERE action = 'decisions_exported' ORDER BY id DESC LIMIT 1`,
    );
    expect(audit.rows[0]?.summary).toMatchObject({
      rows: 2,
      filter: { workflowId: 'wf_support_triage' },
    });
  });
});

describe('decisions log under graded (REQ-371)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-371: graded has no decisions log; the path reads as an approval id, as in v1', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/approvals/decisions', headers: AUTH });
    expect(res.statusCode).toBe(404);
  });
});
