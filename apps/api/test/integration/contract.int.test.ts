import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  API_ERROR_CODES,
  PRODUCTION_ONLY_ERROR_CODES,
  ApprovalList,
  CancelResponse,
  DecisionResponse,
  ErrorBody,
  Run,
  TriggerResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowList,
} from '@relay/contract';
import { ERROR_DESCRIPTIONS, ERROR_STATUS } from '../../src/controllers/error-map.js';
import { AUTH, seedsJson, startApi, type ApiHarness } from '../support/api-harness.js';
import { pauseAtApproval } from '../support/pause.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

// The committed document. `pnpm openapi:update` rewrites it after an intended route change.
const SNAPSHOT = new URL('../../openapi.json', import.meta.url);
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const EXPENSE_SECRET = { 'x-relay-secret': 'whsec_expense_774' };

const call = (method: 'GET' | 'POST' | 'PUT', url: string, body?: string, extra = {}) =>
  h.app.inject({
    method,
    url,
    headers: { ...(method === 'GET' ? AUTH : JSON_HEADERS), ...extra },
    ...(body === undefined ? {} : { payload: body }),
  });
const parsed = <T>(schema: z.ZodType<T>, res: { statusCode: number; body: string }): T => {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return schema.parse(JSON.parse(res.body));
};
async function expenseRun(amount: number): Promise<string> {
  const res = await call(
    'POST',
    '/hooks/wf_expense_approval',
    JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: amount, description: 'c' }),
    { 'content-type': 'application/json', ...EXPENSE_SECRET },
  );
  return parsed(TriggerResponse, res).run_id;
}

async function openApiText(): Promise<string> {
  const doc = JSON.stringify(h.app.swagger());
  // A file path, not a URL path, so a checkout under a path with spaces finds the config too.
  const options = await resolveConfig(fileURLToPath(SNAPSHOT), { editorconfig: true });
  if (options === null) throw new Error('no Prettier config found for openapi.json');
  return format(doc, { ...options, parser: 'json' });
}

describe('contract', () => {
  it('REQ-446: graded exposes no settings routes in HTTP or OpenAPI', async () => {
    expect(
      Object.keys(h.app.swagger().paths ?? {}).filter((path) => path.startsWith('/settings/')),
    ).toEqual([]);
    const url = '/settings/runtime/api_key';
    for (const response of [
      await call('GET', '/settings/runtime'),
      await call('GET', url),
      await call('PUT', url, JSON.stringify({ version: 0, value: 100 })),
      await call('GET', '/settings/retention'),
      await call('PUT', '/settings/retention', JSON.stringify({ run_retention_days: 90 })),
    ]) {
      expect(response.statusCode).toBe(404);
    }
  });

  it('REQ-085: the committed openapi.json matches the generated document', async () => {
    const generated = await openApiText();
    if (process.env['UPDATE_OPENAPI'] === '1') {
      // Update mode would make this test always pass, so CI may never run it.
      expect(process.env['CI'], 'UPDATE_OPENAPI is for a local run only').toBeUndefined();
      writeFileSync(SNAPSHOT, generated);
    }
    expect(existsSync(SNAPSHOT), 'run pnpm openapi:update').toBe(true);
    expect(generated, 'routes changed: run pnpm openapi:update and commit openapi.json').toBe(
      readFileSync(SNAPSHOT, 'utf8'),
    );
  });

  it('REQ-085: the document lists every fixed route from the contract', () => {
    // pack/docs/API_CONTRACT.md "Fixed routes", plus cancel (its own section).
    const fixed = [
      ['get', '/workflows'],
      ['post', '/workflows'],
      ['post', '/workflows/{workflowId}/publish'],
      ['post', '/workflows/{workflowId}/trigger'],
      ['post', '/hooks/{workflowId}'],
      ['get', '/runs/{runId}'],
      ['get', '/approvals'],
      ['post', '/approvals/{approvalId}/approve'],
      ['post', '/runs/{runId}/cancel'],
    ] as const;
    const { paths } = z
      .object({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) })
      .parse(h.app.swagger());
    for (const [method, path] of fixed) {
      expect(paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }
  });

  it('REQ-085: every error code has a status in error-map.ts and a row in the catalogue', () => {
    const description = z
      .object({ info: z.object({ description: z.string() }) })
      .parse(h.app.swagger()).info.description;
    const graded = API_ERROR_CODES.filter((code) => !PRODUCTION_ONLY_ERROR_CODES.includes(code));
    for (const code of API_ERROR_CODES) expect(ERROR_DESCRIPTIONS[code], code).not.toBe('');
    for (const code of graded) {
      expect(description, code).toContain(
        `| \`${code}\` | ${String(ERROR_STATUS[code])} | ${ERROR_DESCRIPTIONS[code]} |`,
      );
    }
    expect(description.match(/^\| `[a-z_]+` \| \d{3} \|/gm)).toHaveLength(graded.length);
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...API_ERROR_CODES].sort());
  });

  it('REQ-448: the graded document never names a production-only error code', () => {
    const doc = JSON.stringify(h.app.swagger());
    expect(PRODUCTION_ONLY_ERROR_CODES.length).toBeGreaterThan(0);
    for (const code of PRODUCTION_ONLY_ERROR_CODES) expect(doc, code).not.toContain(code);
    expect(Object.keys(h.app.swagger().paths ?? {})).not.toEqual(
      expect.arrayContaining(['/projects']),
    );
  });

  it('REQ-085: each seed POSTed under a new id reads back field for field, secret redacted', async () => {
    const { workflows } = z.object({ workflows: z.array(WorkflowDefinition) }).parse(seedsJson);
    expect(workflows).toHaveLength(4);
    for (const seed of workflows) {
      const def = { ...seed, id: `${seed.id}_rt` };
      const created = await call('POST', '/workflows', JSON.stringify(def));
      expect(created.statusCode, created.body).toBe(201);
      const read = parsed(Workflow, await call('GET', `/workflows/${def.id}`));
      const expected =
        def.trigger.secret === undefined
          ? def
          : { ...def, trigger: { ...def.trigger, secret: '[Redacted]' } };
      expect(read.definition).toStrictEqual(expected);
    }
  });

  it('REQ-085: every smoke section answers in the contract schemas', async () => {
    // [1] list
    parsed(WorkflowList, await call('GET', '/workflows'));
    // [2] create, publish, manual trigger, trace
    const def = {
      id: 'wf_contract_min',
      name: 'Contract',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#c', message: 'hi' },
          next: null,
        },
      ],
    };
    const created = await call('POST', '/workflows', JSON.stringify(def));
    expect(created.statusCode).toBe(201);
    parsed(Workflow, created);
    parsed(Workflow, await call('POST', `/workflows/${def.id}/publish`));
    const run = parsed(
      TriggerResponse,
      await call('POST', `/workflows/${def.id}/trigger`, '{"input":{}}'),
    );
    parsed(Run, await call('GET', `/runs/${run.run_id}`));
    // [3] a rejected publish
    const bad = { ...def, id: 'wf_contract_bad', nodes: [{ ...def.nodes[0], type: 'teleport' }] };
    parsed(Workflow, await call('POST', '/workflows', JSON.stringify(bad)));
    const rejected = await call('POST', '/workflows/wf_contract_bad/publish');
    expect(rejected.statusCode).toBe(422);
    ErrorBody.parse(JSON.parse(rejected.body));
    // [4] webhook: wrong secret, right secret
    const wrong = await call('POST', '/hooks/wf_expense_approval', '{}', {
      'content-type': 'application/json',
      'x-relay-secret': 'wrong',
    });
    expect(wrong.statusCode).toBe(403);
    ErrorBody.parse(JSON.parse(wrong.body));
    const none = await call('POST', '/hooks/wf_expense_approval', '{}', {
      'content-type': 'application/json',
    });
    expect(none.statusCode).toBe(401);
    ErrorBody.parse(JSON.parse(none.body));
    // [5] approvals: list, approve
    const runId = await expenseRun(250);
    await pauseAtApproval(h.db, runId, { approvalId: 'apr_contract_1' });
    // A trace with a step row, so the strict Step schema checks a real step.
    const paused = parsed(Run, await call('GET', `/runs/${runId}`));
    expect(paused.steps.length).toBeGreaterThan(0);
    const pending = parsed(ApprovalList, await call('GET', '/approvals?status=pending'));
    expect(pending.map((a) => a.id)).toContain('apr_contract_1');
    parsed(DecisionResponse, await call('POST', '/approvals/apr_contract_1/approve'));
    // [6] cancel (the console's path for a runaway); unknown ids are the contract 404
    parsed(CancelResponse, await call('POST', `/runs/${await expenseRun(10)}/cancel`));
    const missing = await call('GET', '/runs/run_nope');
    expect(missing.statusCode).toBe(404);
    ErrorBody.parse(JSON.parse(missing.body));
  });

  it('REQ-085: publish, approve, reject and cancel take an empty JSON body', async () => {
    const created = await call(
      'POST',
      '/workflows',
      JSON.stringify({
        id: 'wf_contract_empty',
        name: 'Empty body',
        trigger: { type: 'manual' },
        entry: 'hello',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
        nodes: [{ id: 'hello', type: 'delay', params: { seconds: 1 }, next: null }],
      }),
    );
    expect(created.statusCode).toBe(201);
    const a = await expenseRun(250);
    await pauseAtApproval(h.db, a, { approvalId: 'apr_contract_2' });
    const b = await expenseRun(250);
    await pauseAtApproval(h.db, b, { approvalId: 'apr_contract_3' });
    const c = await expenseRun(10);
    for (const url of [
      '/workflows/wf_contract_empty/publish',
      '/approvals/apr_contract_2/approve',
      '/approvals/apr_contract_3/reject',
      `/runs/${c}/cancel`,
    ]) {
      // `call` sends Content-Type: application/json on a POST, here with an empty body.
      // smoke_test.py's urllib sends Content-Length: 0 on a bodyless POST.
      const res = await call('POST', url, undefined, { 'content-length': '0' });
      expect(res.statusCode, `${url}: ${res.body}`).toBeGreaterThanOrEqual(200);
      expect(res.statusCode, `${url}: ${res.body}`).toBeLessThan(300);
    }
  });
});
