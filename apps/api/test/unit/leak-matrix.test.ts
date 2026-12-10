import { describe, expect, it } from 'vitest';
import type { LeakTenant } from '../leak/seed-extras.js';
import { LEAK_MATRIX, paramValue } from '../leak/leak-matrix.js';
import { PRODUCTION_OPERATIONS } from '../leak/openapi-doc.js';
import { sampleRequest, sampleValue } from '../leak/sample-request.js';

const OPERATIONS = [...PRODUCTION_OPERATIONS.keys()];

const B: LeakTenant = {
  orgId: 'org_b',
  workspaceId: 'ws_b',
  userId: 'usr_b',
  userEmail: 'b@example.com',
  apiKeyId: 'key_b',
  apiKeyToken: 'rly_test_x',
  workflowId: 'wf_b',
  runId: 'run_b',
  approvalId: 'apr_b',
  secretName: 'SECRET_B',
  connectionName: 'Conn_B',
  sampleId: 'smp_b',
  captureId: 'cap_b',
  testCase: 'b_case',
  commentThreadId: 'cmt_b',
  knowledgeBase: 'b-kb',
  kbDocumentId: '7',
  evalSuite: 'b-suite',
  evalRunId: 'evr_b',
  spendAnomalyId: 'san_b',
  bulkActionId: 'bulk_b',
  acceptanceId: 'acc_b',
  workspaceTemplateId: 'b-template',
  projectId: 'prj_b',
  prompt: 'b-prompt',
  bindingTenant: 'b-tenant',
  reviewId: 'rev_b',
  waitpointId: 'wpt_b',
  slackTeamId: 'TB',
  slackUserId: 'UB',
  teamsTenantId: 'tid-b',
  aadObjectId: 'aad-b',
  integration: 'BApi',
  operationId: 'b_op',
  webhookId: 'whk_b',
  deliveryId: 'msg_b',
  orgSlug: 'b-org',
  workspaceSlug: 'b-ws',
  ssoDomain: 'b.example',
  inviteId: 'inv_b1',
  supportGrantId: 'sgr_b',
  settingValue: 1,
  orgSettingValue: 2,
};

const paramsOf = (op: string): string[] => [...op.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '');
const pathOf = (op: string): string => op.split(' ')[1] ?? '';

describe('cross-tenant leak matrix', () => {
  it('REQ-760: every operation in openapi.production.json has a matrix entry, and no entry is stale', () => {
    expect(OPERATIONS.length).toBeGreaterThan(280);
    const missing = OPERATIONS.filter((op) => !(op in LEAK_MATRIX));
    const stale = Object.keys(LEAK_MATRIX).filter((op) => !OPERATIONS.includes(op));
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it('REQ-780: every operator route is in the matrix as a probe of B, or a list that must answer 404, never exempt', () => {
    const operator = OPERATIONS.filter((op) => pathOf(op).startsWith('/operator/'));
    expect(operator).toHaveLength(9);
    for (const op of operator) {
      const c = LEAK_MATRIX[op];
      if (c?.kind === 'probe') expect(c.status, op).toBeUndefined();
      else expect(c, op).toMatchObject({ kind: 'list', status: [404] });
    }
  });

  it('REQ-760: a probe resolves every path parameter to a tenant B value', () => {
    for (const [op, c] of Object.entries(LEAK_MATRIX)) {
      if (c.kind !== 'probe' && c.kind !== 'upsert') continue;
      for (const p of paramsOf(op))
        expect(paramValue(pathOf(op), p, B), `${op} {${p}}`).toBeDefined();
    }
  });

  it('REQ-760: no entry waits on seed data', () => {
    const unseeded = Object.entries(LEAK_MATRIX).filter(([, c]) => c.kind === 'unseeded');
    expect(unseeded.map(([op]) => op)).toEqual([]);
  });

  it('REQ-760: a route with no tenant id in its path is a list or a write, not a probe', () => {
    for (const [op, c] of Object.entries(LEAK_MATRIX)) {
      if (paramsOf(op).length > 0 || c.kind === 'exempt') continue;
      expect(['list', 'write'], op).toContain(c.kind);
      expect(c.kind === 'list', op).toBe(op.startsWith('GET '));
    }
  });

  it('REQ-760: an exemption or an answer other than the default says why', () => {
    for (const [op, c] of Object.entries(LEAK_MATRIX)) {
      if (c.kind === 'exempt') expect(c.reason.length, op).toBeGreaterThan(30);
      if (c.kind === 'exempt' || c.kind === 'unseeded' || c.status === undefined) continue;
      expect(c.reason?.length ?? 0, op).toBeGreaterThan(30);
      // A 2xx on a probe would mean A reached B's resource.
      if (c.kind === 'probe') for (const s of c.status) expect(s, op).toBeGreaterThanOrEqual(400);
    }
  });
});

describe('request sampling', () => {
  it('REQ-760: fills required fields with values their schema accepts', () => {
    expect(
      sampleValue({
        type: 'object',
        required: ['role', 'id', 'confirm', 'n', 'sha', 'opt'],
        properties: {
          role: { type: 'string', enum: ['owner', 'viewer'] },
          id: { type: 'string', pattern: '^usr_.*' },
          confirm: { type: 'boolean' },
          n: { type: 'integer', minimum: 1, maximum: 10 },
          sha: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          opt: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 9 }] },
        },
      }),
    ).toEqual({
      role: 'owner',
      id: 'usr_probe',
      confirm: true,
      n: 10,
      sha: '0'.repeat(64),
      opt: 'probexxxx',
    });
  });

  it('REQ-760: sends required headers and query, and a body only when the route takes JSON', () => {
    expect(
      sampleRequest({
        parameters: [
          {
            in: 'header',
            name: 'If-Match',
            required: true,
            schema: { type: 'string', pattern: '^"(\\d+)"$' },
          },
          { in: 'query', name: 'from', required: true, schema: { type: 'string' } },
          { in: 'query', name: 'cursor', schema: { type: 'string' } },
        ],
      }),
    ).toEqual({ headers: { 'if-match': '"1"' }, query: { from: 'probe' }, payload: undefined });
  });
});
