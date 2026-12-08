import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  MAX_TEST_CASES,
  TestCase,
  TestCaseList,
  TestCaseRunResponse,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

// Look the order up, then say whether it shipped.
function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Cases ${id}`,
    trigger: { type: 'manual' },
    entry: 'lookup',
    limits: { max_steps: 10, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'lookup',
        type: 'http_request',
        params: { method: 'GET', url: 'http://localhost:9210/orders/{{trigger.body.order_id}}' },
        next: 'shipped',
      },
      {
        id: 'shipped',
        type: 'condition',
        params: { left: '{{nodes.lookup.output.body.state}}', op: 'equals', right: 'shipped' },
        on_true: 'say',
        on_false: 'hold',
      },
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#ops', message: 'shipped' },
        next: null,
      },
      {
        id: 'hold',
        type: 'notify',
        params: { channel: 'chat', to: '#ops', message: 'held' },
        next: null,
      },
    ],
  };
}

const call = (
  h: ApiHarness,
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  url: string,
  payload?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function create(id: string): Promise<void> {
  const res = await call(prod, 'POST', '/workflows', def(id));
  expect(res.statusCode, res.body).toBe(201);
}
const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;

const shippedCase = {
  trigger: { body: { order_id: 'ord_1' } },
  http: { lookup: { status: 200, body: { state: 'shipped' } } },
  expect: { status: 'succeeded', path: ['lookup', 'shipped', 'say'], sends: ['say'] },
};

describe('saved workflow test cases (REQ-337)', () => {
  it('REQ-337: a case is saved, listed, replaced by revision and deleted, and reads back as the case file', async () => {
    await create('wf_tc_crud');
    const put = await call(prod, 'PUT', '/workflows/wf_tc_crud/test-cases/ships', {
      case: shippedCase,
      revision: 0,
    });
    expect(put.statusCode, put.body).toBe(200);
    const saved = TestCase.parse(JSON.parse(put.body));
    expect(saved).toMatchObject({ name: 'ships', revision: 1 });
    // The stored case is the relay/tests file, byte for byte after formatting.
    expect(JSON.stringify(saved.case)).toBe(JSON.stringify(shippedCase));

    const listed = TestCaseList.parse(
      JSON.parse((await call(prod, 'GET', '/workflows/wf_tc_crud/test-cases')).body),
    );
    expect(listed.test_cases.map((c) => c.name)).toEqual(['ships']);

    // 0 creates only; a stale revision is refused; the current one replaces.
    const again = await call(prod, 'PUT', '/workflows/wf_tc_crud/test-cases/ships', {
      case: shippedCase,
      revision: 0,
    });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again.body)).toBe('revision_conflict');
    const replaced = await call(prod, 'PUT', '/workflows/wf_tc_crud/test-cases/ships', {
      case: { ...shippedCase, expect: { status: 'succeeded' } },
      revision: 1,
    });
    expect(TestCase.parse(JSON.parse(replaced.body)).revision).toBe(2);

    expect((await call(prod, 'DELETE', '/workflows/wf_tc_crud/test-cases/ships')).statusCode).toBe(
      204,
    );
    const gone = await call(prod, 'DELETE', '/workflows/wf_tc_crud/test-cases/ships');
    expect(gone.statusCode).toBe(404);
  });

  it('REQ-337: running the saved cases reports each pass and each missed expectation', async () => {
    await create('wf_tc_run');
    const notShipped = {
      trigger: { body: { order_id: 'ord_2' } },
      http: { lookup: { status: 200, body: { state: 'held' } } },
      // Wrong on purpose: this order is held, so `hold` sends, not `say`.
      expect: { sends: ['say'] },
    };
    for (const [name, body] of [
      ['ships', shippedCase],
      ['held', notShipped],
    ] as const) {
      const res = await call(prod, 'PUT', `/workflows/wf_tc_run/test-cases/${name}`, {
        case: body,
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    const run = await call(prod, 'POST', '/workflows/wf_tc_run/test-cases/run');
    expect(run.statusCode, run.body).toBe(200);
    const report = TestCaseRunResponse.parse(JSON.parse(run.body));
    expect(report).toMatchObject({ workflow_id: 'wf_tc_run', passed: 1, failed: 1 });
    const byName = new Map(report.results.map((r) => [r.name, r]));
    expect(byName.get('ships')).toMatchObject({
      status: 'passed',
      mismatches: [],
      end_status: 'succeeded',
    });
    expect(byName.get('held')?.status).toBe('failed');
    expect(byName.get('held')?.mismatches.join('\n')).toContain('sends');
  });

  it('REQ-337: a workflow keeps at most 20 cases, refuses an unknown key and a bad name', async () => {
    await create('wf_tc_cap');
    for (let i = 0; i < MAX_TEST_CASES; i += 1) {
      const res = await call(prod, 'PUT', `/workflows/wf_tc_cap/test-cases/c${String(i)}`, {
        case: {},
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    const over = await call(prod, 'PUT', '/workflows/wf_tc_cap/test-cases/one_more', { case: {} });
    expect(over.statusCode).toBe(409);
    expect(errorCode(over.body)).toBe('test_case_limit_reached');
    // Replacing one of the 20 is still fine.
    const replace = await call(prod, 'PUT', '/workflows/wf_tc_cap/test-cases/c0', {
      case: { expect: { status: 'succeeded' } },
    });
    expect(replace.statusCode).toBe(200);

    const unknown = await call(prod, 'PUT', '/workflows/wf_tc_cap/test-cases/c1', {
      case: { definition: def('wf_tc_cap') },
    });
    expect(unknown.statusCode).toBe(400);
    const badName = await call(prod, 'PUT', '/workflows/wf_tc_cap/test-cases/a.b', { case: {} });
    expect(badName.statusCode).toBe(400);
    const noWorkflow = await call(prod, 'PUT', '/workflows/wf_tc_none/test-cases/x', { case: {} });
    expect(noWorkflow.statusCode).toBe(404);
  });

  it('REQ-337: a case over 64 KiB is refused, and a revision for a case that is not there conflicts', async () => {
    await create('wf_tc_limits');
    const big = await call(prod, 'PUT', '/workflows/wf_tc_limits/test-cases/big', {
      case: { trigger: { body: { text: 'x'.repeat(70 * 1024) } } },
    });
    expect(big.statusCode).toBe(413);
    expect(errorCode(big.body)).toBe('payload_too_large');
    const missing = await call(prod, 'PUT', '/workflows/wf_tc_limits/test-cases/absent', {
      case: {},
      revision: 3,
    });
    expect(missing.statusCode).toBe(409);
    expect(errorCode(missing.body)).toBe('revision_conflict');
    const listed = TestCaseList.parse(
      JSON.parse((await call(prod, 'GET', '/workflows/wf_tc_limits/test-cases')).body),
    );
    expect(listed.test_cases).toEqual([]);
  });

  it("REQ-337: a workflow that wouldn't publish runs every case as invalid, with publish's reason", async () => {
    // A draft is saved as written; publish's checks are what the simulator runs first.
    const draft = def('wf_tc_invalid');
    const nodes: unknown[] = Array.isArray(draft['nodes'])
      ? Array.from<unknown>(draft['nodes'])
      : [];
    const res0 = await call(prod, 'POST', '/workflows', {
      ...draft,
      nodes: [...nodes, { id: 'extra', type: 'notify', params: { channel: 'fax' }, next: null }],
    });
    expect(res0.statusCode, res0.body).toBe(201);
    const res = await call(prod, 'PUT', '/workflows/wf_tc_invalid/test-cases/ships', {
      case: shippedCase,
    });
    expect(res.statusCode, res.body).toBe(200);
    const run = await call(prod, 'POST', '/workflows/wf_tc_invalid/test-cases/run');
    expect(run.statusCode, run.body).toBe(200);
    const report = TestCaseRunResponse.parse(JSON.parse(run.body));
    expect(report).toMatchObject({ passed: 0, failed: 1 });
    expect(report.results[0]).toMatchObject({ status: 'invalid', end_status: null });
    expect(report.results[0]?.mismatches.join('\n')).toMatch(/extra|channel/);
  });

  it("REQ-337: the graded profile doesn't serve test cases", async () => {
    const res = await call(graded, 'GET', '/workflows/wf_any/test-cases');
    expect(res.statusCode).toBe(404);
    expect(errorCode(res.body)).toBe('not_found');
  });
});
