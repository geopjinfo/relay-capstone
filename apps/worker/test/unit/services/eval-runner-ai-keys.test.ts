import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { ClaimedEvalRun, EvalWorkRepository, NewEvalResult, OperatorUsage } from '@relay/db';
import { loadCatalog, type AiProvider, type AiResponse } from '@relay/engine';
import { createAiKeyPolicy, withOrgRoutes } from '../../../src/services/ai-key-policy.js';
import { createEvalRunner, type EvalRunnerDeps } from '../../../src/services/eval-runner.js';

// REQ-754 part two (D-2235): in multi mode an unrouted eval run picks its key as a run's ai step
// does: the operator's only on a granted plan (and booked), else the tenant mock, else it fails
// ai_key_required before any call. A routed run is on the workspace's own key and never asks.

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  required: ['category'],
};

function run(over: Partial<ClaimedEvalRun> = {}): ClaimedEvalRun {
  return {
    id: 'evr_00000000-0000-0000-0000-000000000754',
    workspaceId: 'ws_tenant',
    model: null,
    route: null,
    routeVersion: null,
    prompt: 'Classify: {{trigger.body.subject}}',
    outputSchema: SCHEMA,
    cases: [{ id: 'refund', input: { subject: 'Refund' }, expected: { category: 'billing' } }],
    done: new Set(),
    ...over,
  };
}

function fakeRepo(claim: ClaimedEvalRun) {
  const recorded: NewEvalResult[] = [];
  const finished: unknown[] = [];
  let claimed = false;
  const repo: EvalWorkRepository = {
    pinRoute: () => Promise.resolve(true),
    defer: () => Promise.resolve(),
    claim: () => {
      if (claimed) return Promise.resolve(null);
      claimed = true;
      return Promise.resolve(claim);
    },
    fireDue: () => Promise.resolve({ fired: [], failed: [] }),
    heartbeat: () => Promise.resolve(true),
    record: (_id, _owner, r) => {
      recorded.push(r);
      return Promise.resolve(true);
    },
    finish: (_id, _owner, outcome) => {
      finished.push(outcome);
      return Promise.resolve(true);
    },
    release: () => Promise.resolve(),
    price: (model) =>
      Promise.resolve(
        model === 'gpt-op'
          ? { inputPerMillionMicros: 1_000_000n, outputPerMillionMicros: 2_000_000n }
          : null,
      ),
  };
  return { repo, recorded, finished };
}

function counting(model: string, onAnswer?: () => void) {
  const calls = { n: 0 };
  const p: AiProvider = {
    complete: () => {
      calls.n += 1;
      onAnswer?.();
      const answer: AiResponse = {
        text: '{"category":"billing"}',
        model,
        usage: { prompt: 100, completion: 10 },
        finishReason: 'stop',
      };
      return Promise.resolve(answer);
    },
  };
  return { p, calls };
}

function setup(opts: {
  granted: boolean;
  mock?: AiProvider;
  claim?: ClaimedEvalRun;
  single?: boolean;
  runKeys?: EvalRunnerDeps['runKeys'];
  /** The booking insert throws, as a row the table refuses would. */
  failBooking?: boolean;
  /** The worker shuts down while the case's answer comes back. */
  stopOnAnswer?: boolean;
  /** Org routes on a worker with no other policy, so an unrouted run is answered `install`. */
  orgRoutesOnly?: boolean;
}) {
  const shutdown = new AbortController();
  const operator = counting(
    'gpt-op',
    opts.stopOnAnswer === true
      ? () => {
          shutdown.abort();
        }
      : undefined,
  );
  const { repo, recorded, finished } = fakeRepo(opts.claim ?? run());
  const booked: { workspaceId: string; usage: OperatorUsage }[] = [];
  const asked: string[] = [];
  const policy = createAiKeyPolicy({
    grants: {
      granted: (ws) => {
        asked.push(ws);
        return Promise.resolve(opts.granted);
      },
    },
    mock: opts.mock ?? null,
  });
  const routes = withOrgRoutes({
    routes: new Map([['org_routed', counting('routed').p]]),
    orgOf: () => undefined,
    next: null,
  });
  const runner = createEvalRunner({
    repo,
    provider: operator.p,
    ai: { model: 'gpt-op', maxTokens: 256, timeoutMs: 5_000, allowed: null },
    spec: catalog.node('ai'),
    owner: 'worker-a',
    leaseSeconds: 60,
    heartbeatMs: 20_000,
    shutdown: shutdown.signal,
    log: pino({ level: 'silent' }),
    ...(opts.runKeys === undefined ? {} : { runKeys: opts.runKeys }),
    ...(opts.single === true
      ? {}
      : {
          operatorKey: {
            policy: opts.orgRoutesOnly === true ? routes : policy,
            book: (workspaceId, usage) => {
              if (opts.failBooking === true)
                return Promise.reject(new Error('new row violates check constraint'));
              booked.push({ workspaceId, usage });
              return Promise.resolve();
            },
          },
        }),
  });
  return { runner, operator, recorded, finished, booked, asked };
}

describe('eval runs and the operator key (REQ-754 part two)', () => {
  it('REQ-754: an unrouted run of an org without the grant fails ai_key_required before any call', async () => {
    const t = setup({ granted: false });
    expect(await t.runner.pass()).toBe(1);
    expect(t.operator.calls.n).toBe(0);
    expect(t.recorded).toEqual([]);
    expect(t.booked).toEqual([]);
    expect(t.finished).toEqual([
      expect.objectContaining({ state: 'failed', code: 'ai_key_required' }),
    ]);
    expect(t.asked).toEqual(['ws_tenant']);
  });

  it("REQ-754: on a granted plan each case runs on the operator's key and is booked with its cost", async () => {
    const t = setup({ granted: true });
    await t.runner.pass();
    expect(t.operator.calls.n).toBe(1);
    expect(t.finished).toEqual([{ state: 'succeeded' }]);
    // 100 prompt tokens at $1/M and 10 completion at $2/M: 100 + 20 micros.
    expect(t.recorded[0]?.costMicros).toBe(120n);
    expect(t.booked).toEqual([
      {
        workspaceId: 'ws_tenant',
        usage: {
          origin: 'eval',
          ref: 'evr_00000000-0000-0000-0000-000000000754',
          model: 'gpt-op',
          modelRequested: 'gpt-op',
          promptTokens: 100,
          completionTokens: 10,
          costMicros: 120n,
        },
      },
    ]);
  });

  it('REQ-754: without the grant a run uses the tenant mock when the worker has one, and books nothing', async () => {
    const mock = counting('mock-1');
    const t = setup({ granted: false, mock: mock.p });
    await t.runner.pass();
    expect(t.operator.calls.n).toBe(0);
    expect(mock.calls.n).toBe(1);
    expect(t.recorded[0]?.outcome).toBe('pass');
    expect(t.booked).toEqual([]);
  });

  it("REQ-754: a routed run uses the workspace's own run key and never asks for the grant", async () => {
    const t = setup({
      granted: false,
      claim: run({ route: 'triage' }),
      runKeys: { open: () => Promise.resolve({ ok: true, apiKey: 'prk_own', keyId: 'run:ws' }) },
    });
    await t.runner.pass();
    expect(t.asked).toEqual([]);
    expect(t.operator.calls.n).toBe(1);
    expect(t.booked).toEqual([]);
    expect(t.finished).toEqual([{ state: 'succeeded' }]);
  });

  it('REQ-754: single mode builds no gate, so a run uses the worker provider as before', async () => {
    const t = setup({ granted: false, single: true });
    await t.runner.pass();
    expect(t.operator.calls.n).toBe(1);
    expect(t.asked).toEqual([]);
    expect(t.booked).toEqual([]);
    expect(t.finished).toEqual([{ state: 'succeeded' }]);
  });

  it("REQ-719: an unrouted run on a worker that only routes orgs is answered 'install' and runs on the run's provider, booking nothing", async () => {
    const t = setup({ granted: false, orgRoutesOnly: true });
    await t.runner.pass();
    expect(t.operator.calls.n).toBe(1);
    expect(t.asked).toEqual([]);
    expect(t.booked).toEqual([]);
    expect(t.recorded).toEqual([expect.objectContaining({ outcome: 'pass' })]);
    expect(t.finished).toEqual([{ state: 'succeeded' }]);
  });

  it('REQ-754: a booking that fails is logged and the case is still stored, so the run finishes instead of looping paid reclaims', async () => {
    const t = setup({ granted: true, failBooking: true });
    expect(await t.runner.pass()).toBe(1);
    expect(t.operator.calls.n).toBe(1);
    expect(t.recorded).toEqual([expect.objectContaining({ outcome: 'pass', costMicros: 120n })]);
    expect(t.finished).toEqual([{ state: 'succeeded' }]);
  });

  it("REQ-754: a case answered on the operator's key is booked even when the worker stops right after the answer", async () => {
    const t = setup({ granted: true, stopOnAnswer: true });
    await t.runner.pass();
    expect(t.operator.calls.n).toBe(1);
    // Not stored: the next holder runs the case again, and that call is booked again.
    expect(t.recorded).toEqual([]);
    expect(t.finished).toEqual([]);
    expect(t.booked.map((b) => [b.workspaceId, b.usage.promptTokens, b.usage.costMicros])).toEqual([
      ['ws_tenant', 100, 120n],
    ]);
  });
});
