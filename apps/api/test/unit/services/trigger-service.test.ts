import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';
import { createHmac } from 'node:crypto';
import { createLocalSecretCipher } from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { CreateRunOutcome, NewRun, RunState, TriggerTarget } from '@relay/db';
import { UNLIMITED_PLAN } from '@relay/engine';
import { createTriggerController } from '../../../src/controllers/trigger-controller.js';
import {
  type ChildTriggerRepositories,
  createTriggerService,
  type TriggerRepositories,
} from '../../../src/services/trigger-service.js';
import { requestDigest } from '../../../src/lib/canonical-json.js';

const log = pino({ level: 'silent' });

const workflow: TriggerTarget = {
  id: 'wf_a',
  status: 'published',
  version: 1,
  definition: {
    id: 'wf_a',
    name: 'A',
    trigger: { type: 'manual' },
    entry: 'n',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [{ id: 'n', type: 'notify', params: {}, next: null }],
  },
};

/** Fake repositories: createQueued answers from `outcomes` in order; commits are recorded. */
function fakeUow(outcomes: CreateRunOutcome['kind'][], serving = workflow, original = stub) {
  const committed: string[] = [];
  const created: NewRun[] = [];
  const audit = fakeAudit();
  let reads = 0;
  const repos: TriggerRepositories = {
    workflows: {
      getTriggerTarget: () => {
        reads += 1;
        return Promise.resolve(serving);
      },
    },
    runs: {
      load: (id) => Promise.resolve({ ...original, id, status: 'failed', workflowVersion: 1 }),
      createQueued: (run) => {
        created.push(run);
        const kind = outcomes.shift() ?? 'created';
        if (kind === 'created') {
          return Promise.resolve({ kind, run: { ...stub, id: run.runId } });
        }
        if (kind === 'duplicate') return Promise.resolve({ kind, runId: 'run_taken' });
        return Promise.resolve({ kind });
      },
    },
    jobs: {
      enqueue: (runId) => {
        committed.push(runId);
        return Promise.resolve();
      },
    },
    audit,
  };
  return {
    uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
    repos,
    committed,
    created,
    audited: audit.events,
    reads: () => reads,
  };
}

const stub: RunState = {
  id: '',
  workflowId: 'wf_a',
  status: 'queued',
  snapshot: workflow.definition,
  triggerType: 'manual',
  input: {},
  currentNodeId: 'n',
  stepsExecuted: 0,
  aiTokensUsed: 0,
  error: null,
  cancelRequestedAt: null,
  reclaimCount: 0,
  traceId: null,
  traceParent: null,
  createdAt: new Date(0),
  startedAt: null,
  finishedAt: null,
  workspaceId: 'ws_default',
  secretPins: {},
};

let n = 0;
let ended = 0;
const ids = {
  runId: () => `run_${String((n += 1))}`,
  runTrace: () => ({
    traceId: 't'.repeat(32),
    traceParent: `00-${'t'.repeat(32)}-${'s'.repeat(16)}-01`,
    end: () => {
      ended += 1;
    },
  }),
};

describe('trigger service', () => {
  it('REQ-238: consumer-created handlers leave queue logging to the committed route', async () => {
    const f = fakeUow([], servingHandler);
    const routeLog = pino({ level: 'silent' });
    const info = vi.spyOn(routeLog, 'info');
    const result = await createTriggerService({ uow: f.uow, ...ids }).failureIn(
      {
        ...f.repos,
        runs: { ...f.repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) },
      },
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: servingHandler.id,
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      routeLog,
    );
    expect(result).toMatchObject({ ok: true });
    expect(f.created).toHaveLength(1);
    expect(info).not.toHaveBeenCalled();
  });

  it('REQ-238: replaying a routed failure returns the existing run before checking the republished handler', async () => {
    const f = fakeUow([]);
    const repos = {
      ...f.repos,
      runs: {
        ...f.repos.runs,
        findFailureHandlerRunId: (failureOf: string) =>
          Promise.resolve(failureOf === 'run_failed' ? 'run_handler' : null),
      },
    };
    const res = await createTriggerService({ uow: f.uow, ...ids }).failureIn(
      repos,
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: workflow.id,
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    expect(res).toEqual({ ok: true, value: { runId: 'run_handler', replayed: true } });
    expect(f.reads()).toBe(0);
    expect(f.created).toHaveLength(0);
    expect(f.committed).toHaveLength(0);
  });

  it('REQ-238: a manual run cannot be re-run against a serving handler version', async () => {
    const serving: TriggerTarget = {
      ...workflow,
      version: 2,
      definition: { ...workflow.definition, trigger: { type: 'on_failure' } },
    };
    const f = fakeUow([], serving);
    const svc = createTriggerService({ uow: f.uow, ...ids });
    const res = await svc.rerun(
      'run_old',
      { version: 'current', input: { caller: true } },
      log,
      TEST_SOURCE,
    );
    expect(res).toEqual(await svc.manual(workflow.id, {}, log, TEST_SOURCE));
    expect(res).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(f.created).toHaveLength(0);

    expect(await svc.rerun('run_old', { version: 'original' }, log, TEST_SOURCE)).toMatchObject({
      ok: true,
      value: { workflowVersion: 1 },
    });
  });

  const handlerSnapshot = { ...workflow.definition, trigger: { type: 'on_failure' } } as const;
  const servingHandler = { ...workflow, version: 2, definition: handlerSnapshot };

  it('REQ-460: a failure handler run pins its connections from the repositories it is given, or is refused', async () => {
    const usesCrm: TriggerTarget = {
      ...servingHandler,
      definition: {
        ...handlerSnapshot,
        nodes: [
          {
            id: 'n',
            type: 'http_request',
            params: {
              method: 'POST',
              url: 'https://crm.example.test/hook',
              headers: { Authorization: { $connection: 'crm' } },
            },
            next: null,
          },
        ],
      },
    };
    const route = async (current: Map<string, number>) => {
      const f = fakeUow([], usesCrm);
      const res = await createTriggerService({ uow: f.uow, connections: true, ...ids }).failureIn(
        {
          ...f.repos,
          runs: { ...f.repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) },
          connections: { currentVersions: () => Promise.resolve(current) },
        },
        {
          runId: 'run_failed',
          workflowId: 'wf_source',
          handlerId: usesCrm.id,
          errorCode: 'timeout',
          nodeId: null,
          failedAt: new Date(0),
          input: {},
          succeeded: [],
        },
        log,
      );
      return { res, created: f.created };
    };
    const pinned = await route(new Map([['crm', 4]]));
    expect(pinned.res).toMatchObject({ ok: true });
    expect(pinned.created.map((r) => r.connectionPins)).toEqual([{ crm: 4 }]);
    const missing = await route(new Map());
    expect(missing.res).toMatchObject({ ok: false, error: { code: 'connection_missing' } });
    expect(missing.created).toEqual([]);
  });

  it.each(['original', 'current'] as const)(
    'REQ-238: %s checks the original run trigger before re-running a handler version',
    async (version) => {
      for (const triggerType of ['manual', 'webhook'] as const) {
        const f = fakeUow([], servingHandler);
        const original: RunState = {
          ...stub,
          id: 'run_old',
          status: 'failed',
          workflowVersion: 1,
          snapshot: handlerSnapshot,
          triggerType,
          rerunOf: 'run_handler',
        };
        const load = vi.fn((id: string): Promise<RunState> =>
          Promise.resolve(
            id === original.id ? original : { ...stub, id, triggerType: 'on_failure' },
          ),
        );
        const svc = createTriggerService({
          uow: { transaction: (fn) => fn({ ...f.repos, runs: { ...f.repos.runs, load } }) },
          ...ids,
        });
        expect(await svc.rerun('run_old', { version }, log, TEST_SOURCE)).toMatchObject({
          ok: false,
          error: { code: 'invalid_request' },
        });
        expect(load).toHaveBeenCalledExactlyOnceWith('run_old', { keyShare: true });
        expect(f.created).toHaveLength(0);
      }
    },
  );

  it.each(['original', 'current'] as const)(
    'REQ-238: %s preserves handler provenance after the parent of a re-run is purged',
    async (version) => {
      const f = fakeUow([], servingHandler, {
        ...stub,
        snapshot: handlerSnapshot,
        triggerType: 'on_failure',
        rerunOf: null,
        failureOf: null,
      });
      const svc = createTriggerService({ uow: f.uow, ...ids });
      const workflowVersion = version === 'original' ? 1 : 2;
      expect(await svc.rerun('run_retry', { version }, log, TEST_SOURCE)).toMatchObject({
        ok: true,
        value: { rerunOf: 'run_retry', workflowVersion },
      });
      expect(f.created).toMatchObject([
        {
          triggerType: 'on_failure',
          snapshot: handlerSnapshot,
          rerunOf: 'run_retry',
          workflowVersion,
        },
      ]);
      expect(f.created[0]).not.toHaveProperty('failureOf');
    },
  );

  it('REQ-238: a caller re-running a handler still needs queue admission', async () => {
    const f = fakeUow([], servingHandler, {
      ...stub,
      snapshot: handlerSnapshot,
      triggerType: 'on_failure',
    });
    const svc = createTriggerService({
      uow: {
        transaction: (fn) =>
          fn({ ...f.repos, jobs: { ...f.repos.jobs, dueReadyUpTo: () => Promise.resolve(3) } }),
      },
      ...ids,
      admission: { maxReadyJobs: 3, retryAfterSeconds: 30 },
    });
    expect(await svc.rerun('run_handler', { version: 'original' }, log, TEST_SOURCE)).toMatchObject(
      {
        ok: false,
        error: { code: 'queue_full' },
      },
    );
    expect(f.created).toHaveLength(0);
  });

  it("REQ-773: an overdue org still starts a failed run's handler, but a caller's re-run of one is 403", async () => {
    const overdue = { readOnlySince: () => Promise.resolve(new Date('2026-12-01T00:00:00Z')) };
    const f = fakeUow([], servingHandler, {
      ...stub,
      snapshot: handlerSnapshot,
      triggerType: 'on_failure',
    });
    const repos: TriggerRepositories = { ...f.repos, billingHolds: overdue };
    const svc = createTriggerService({
      uow: { transaction: (fn) => fn(repos) },
      ...ids,
      billingHold: { graceDays: 7 },
    });
    const handled = await svc.failureIn(
      { ...repos, runs: { ...repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) } },
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: servingHandler.id,
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    expect(handled).toMatchObject({ ok: true });
    expect(f.created).toHaveLength(1);
    expect(await svc.rerun('run_handler', { version: 'original' }, log, TEST_SOURCE)).toMatchObject(
      { ok: false, error: { code: 'forbidden' } },
    );
    expect(f.created).toHaveLength(1);
  });

  it('REQ-238: a handler re-run keeps its on_failure trigger type on a current manual version', async () => {
    const snapshot = { ...workflow.definition, on_failure: { workflow_id: 'wf_next_handler' } };
    const f = fakeUow(
      [],
      { ...workflow, version: 2, definition: snapshot },
      {
        ...stub,
        snapshot: handlerSnapshot,
        triggerType: 'on_failure',
        failureOf: 'run_failed',
      },
    );
    const svc = createTriggerService({ uow: f.uow, ...ids });
    const result = await svc.rerun('run_handler', { version: 'current' }, log, TEST_SOURCE);
    if (!result.ok) throw new Error(result.error.message);
    const rerun = f.created[0];
    if (rerun === undefined) throw new Error('no re-run created');
    expect(rerun.rerunOf).toBe('run_handler');
    expect(rerun.triggerType).toBe('on_failure');
    expect(rerun).not.toHaveProperty('failureOf');
  });

  it('REQ-238: existing manual trigger keys resolve after a workflow becomes a handler', async () => {
    const f = fakeUow([], {
      ...workflow,
      version: 2,
      definition: { ...workflow.definition, trigger: { type: 'on_failure' } },
    });
    const repos: TriggerRepositories = {
      ...f.repos,
      triggerKeys: {
        claim: ({ key }) =>
          Promise.resolve(
            key === 'existing'
              ? { kind: 'existing', runId: 'run_original', requestSha256: requestDigest({ a: 1 }) }
              : { kind: 'claimed' },
          ),
      },
    };
    const controller = createTriggerController(
      createTriggerService({ uow: { transaction: (fn) => fn(repos) }, ...ids }),
      { idempotencyKeys: true },
    );
    expect(await controller.manual('wf_a', { a: 1 }, log, TEST_SOURCE, 'existing')).toEqual({
      status: 202,
      body: { run_id: 'run_original', status: 'queued' },
      headers: { 'idempotent-replayed': 'true' },
    });
    expect(await controller.manual('wf_a', { a: 2 }, log, TEST_SOURCE, 'existing')).toMatchObject({
      status: 422,
      body: { error: { code: 'idempotency_key_reused' } },
    });
    expect(await controller.manual('wf_a', { a: 1 }, log, TEST_SOURCE, 'unused')).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_request' } },
    });
    expect(f.created).toHaveLength(0);
    expect(f.committed).toHaveLength(0);
  });

  it('REQ-230: a re-run of the current version is read again once when a publish lands in between', async () => {
    const f = fakeUow(['changed', 'created']);
    const svc = createTriggerService({ uow: f.uow, ...ids });
    const res = await svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(res.ok && res.value.rerunOf).toBe('run_old');
    expect(f.reads()).toBe(2);
    expect(f.created.map((r) => [r.rerunOf, r.pinVersion])).toEqual([
      ['run_old', undefined],
      ['run_old', undefined],
    ]);
    expect(f.audited.map((a) => a.action)).toEqual(['rerun']);
  });

  it('REQ-230: a re-run of the original version pins it and is not retried', async () => {
    const f = fakeUow(['changed', 'created']);
    const svc = createTriggerService({ uow: f.uow, ...ids });
    const res = await svc.rerun(
      'run_old',
      { version: 'original', input: { a: 1 } },
      log,
      TEST_SOURCE,
    );
    expect(res.ok ? null : res.error.code).toBe('workflow_changed');
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).toMatchObject({ pinVersion: true, workflowVersion: 1, input: { a: 1 } });
  });

  it('D-094: a definition that changed under the trigger is read again once', async () => {
    const f = fakeUow(['changed', 'created']);
    const res = await createTriggerService({ uow: f.uow, ...ids }).manual(
      'wf_a',
      {},
      log,
      TEST_SOURCE,
    );
    expect(res.ok).toBe(true);
    expect(f.reads()).toBe(2);
    expect(f.committed).toHaveLength(1);
  });

  it('D-094: two changes in a row give up with 409 workflow_changed', async () => {
    const f = fakeUow(['changed', 'changed', 'created']);
    const res = await createTriggerService({ uow: f.uow, ...ids }).manual(
      'wf_a',
      {},
      log,
      TEST_SOURCE,
    );
    expect(res.ok ? null : res.error.code).toBe('workflow_changed');
    expect(f.reads()).toBe(2);
    expect(f.committed).toHaveLength(0);
  });

  it('REQ-002: unpublished between read and insert is 409 workflow_not_published, no retry', async () => {
    const f = fakeUow(['not_published']);
    const res = await createTriggerService({ uow: f.uow, ...ids }).manual(
      'wf_a',
      {},
      log,
      TEST_SOURCE,
    );
    expect(res.ok ? null : res.error.code).toBe('workflow_not_published');
    expect(f.reads()).toBe(1);
  });

  it('REQ-004: the run is created from the definition as read, with a fresh run and trace id', async () => {
    const f = fakeUow([]);
    const svc = createTriggerService({ uow: f.uow, ...ids });
    await svc.manual('wf_a', { a: 1 }, log, TEST_SOURCE);
    await svc.manual('wf_a', { a: 2 }, log, TEST_SOURCE);
    expect(f.created.map((r) => r.snapshot)).toEqual([workflow.definition, workflow.definition]);
    expect(new Set(f.created.map((r) => r.runId)).size).toBe(2);
  });

  it('REQ-061: each run stores its run.trigger trace and the span ends with the attempt', async () => {
    const f = fakeUow(['changed', 'created']);
    const before = ended;
    await createTriggerService({ uow: f.uow, ...ids }).manual('wf_a', {}, log, TEST_SOURCE);
    expect(f.created.map((r) => [r.traceId, r.traceParent])).toEqual([
      ['t'.repeat(32), `00-${'t'.repeat(32)}-${'s'.repeat(16)}-01`],
      ['t'.repeat(32), `00-${'t'.repeat(32)}-${'s'.repeat(16)}-01`],
    ]);
    // One span per attempt, each ended, whether the attempt committed or not.
    expect(ended - before).toBe(2);
  });

  it('REQ-061: with tracing off the default still gives a 32-hex trace id and no traceparent', async () => {
    const f = fakeUow([]);
    await createTriggerService({ uow: f.uow, runId: ids.runId }).manual(
      'wf_a',
      {},
      log,
      TEST_SOURCE,
    );
    expect(f.created[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(f.created[0]?.traceParent).toBeNull();
  });

  it('REQ-229: a retried attempt claims the key again for its own run, and a replay inserts nothing', async () => {
    const f = fakeUow(['changed', 'created']);
    const claims: string[] = [];
    let existing: { runId: string; requestSha256: Buffer } | null = null;
    const repos = {
      ...f.repos,
      triggerKeys: {
        claim: (c: { runId: string; requestSha256: Buffer }) => {
          claims.push(c.runId);
          if (existing !== null) return Promise.resolve({ kind: 'existing' as const, ...existing });
          return Promise.resolve({ kind: 'claimed' as const });
        },
      },
    };
    const uow = { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) };
    const svc = createTriggerService({ uow, ...ids });
    const first = await svc.manual('wf_a', { a: 1 }, log, TEST_SOURCE, 'k1');
    expect(first.ok).toBe(true);
    // Each attempt claims with the run id it will insert; the rolled-back one leaves nothing.
    expect(claims).toEqual(f.created.map((r) => r.runId));
    if (!first.ok) return;
    existing = { runId: first.value.runId, requestSha256: requestDigest({ a: 1 }) };
    const before = f.created.length;
    const replay = await svc.manual('wf_a', { a: 1 }, log, TEST_SOURCE, 'k1');
    expect(replay).toEqual({ ok: true, value: { runId: first.value.runId, replayed: true } });
    expect(f.created).toHaveLength(before);
    const reused = await svc.manual('wf_a', { a: 2 }, log, TEST_SOURCE, 'k1');
    expect(reused.ok ? null : reused.error.code).toBe('idempotency_key_reused');
  });

  it('REQ-215: a new run is audited once, after its job, and a signed-in starter is recorded on it', async () => {
    const f = fakeUow(['changed', 'created']);
    const person = {
      ...TEST_SOURCE,
      actorType: 'user',
      actorId: 'usr_1',
      channel: 'console',
    } as const;
    const res = await createTriggerService({ uow: f.uow, ...ids }).manual('wf_a', {}, log, person);
    if (!res.ok) throw new Error('trigger failed');
    expect(f.created.map((r) => r.triggeredByUserId)).toEqual(['usr_1', 'usr_1']);
    expect(f.audited).toEqual([
      {
        ...person,
        area: 'runs',
        action: 'triggered',
        targetType: 'run',
        targetId: res.value.runId,
        outcome: 'success',
        summary: { workflow_id: 'wf_a', trigger_type: 'manual' },
      },
    ]);
  });

  it('REQ-215: a key or the demo token starts a run with no starter recorded; a webhook is not audited', async () => {
    const f = fakeUow([]);
    const svc = createTriggerService({ uow: f.uow, ...ids });
    await svc.manual('wf_a', {}, log, { ...TEST_SOURCE, actorType: 'api_key', actorId: 'key_1' });
    expect(f.created[0]?.triggeredByUserId).toBeNull();
    expect(f.audited.map((e) => e.actorId)).toEqual(['key_1']);
    await svc.webhook('wf_a', undefined, {}, log);
    expect(f.audited).toHaveLength(1);
  });
});

describe('webhook rate limit (REQ-260)', () => {
  const hooked: TriggerTarget = {
    ...workflow,
    definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
  };
  function hookUow() {
    let transactions = 0;
    const created: NewRun[] = [];
    const repos: TriggerRepositories = {
      workflows: { getTriggerTarget: () => Promise.resolve(hooked) },
      runs: {
        createQueued: (run) => {
          created.push(run);
          return Promise.resolve({ kind: 'created', run: { ...stub, id: run.runId } });
        },
      },
      jobs: { enqueue: () => Promise.resolve() },
      audit: fakeAudit(),
    };
    return {
      uow: {
        transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => {
          transactions += 1;
          return fn(repos);
        },
      },
      created,
      transactions: () => transactions,
    };
  }

  it('REQ-260: without a limiter a hook is one transaction, as in v1', async () => {
    const f = hookUow();
    const svc = createTriggerService({ uow: f.uow });
    expect((await svc.webhook('wf_a', 'whsec_right', {}, log)).ok).toBe(true);
    expect(f.transactions()).toBe(1);
  });

  it('REQ-260: a wrong or missing secret is refused by the pre-read alone; the limit is never asked', async () => {
    const f = hookUow();
    const asked: string[] = [];
    const svc = createTriggerService({
      uow: f.uow,
      admitWebhook: (id) => {
        asked.push(id);
        return Promise.resolve({ allowed: true });
      },
    });
    const wrong = await svc.webhook('wf_a', 'whsec_wrong', {}, log);
    expect(wrong.ok ? null : wrong.error.code).toBe('webhook_secret_invalid');
    const missing = await svc.webhook('wf_a', undefined, {}, log);
    expect(missing.ok ? null : missing.error.code).toBe('webhook_secret_missing');
    expect(asked).toEqual([]);
    expect(f.transactions()).toBe(2);
    expect(f.created).toHaveLength(0);
  });

  it('REQ-260: the right secret over the limit is 429 with Retry-After and no run; under it, the run starts', async () => {
    const f = hookUow();
    let allowed = false;
    const svc = createTriggerService({
      uow: f.uow,
      admitWebhook: () =>
        Promise.resolve(allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: 17 }),
    });
    const refused = await svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(refused).toEqual({
      ok: false,
      error: {
        code: 'rate_limited',
        message: 'Too many requests. Try again later.',
        retryAfterSeconds: 17,
      },
    });
    expect(f.created).toHaveLength(0);
    allowed = true;
    expect((await svc.webhook('wf_a', 'whsec_right', {}, log)).ok).toBe(true);
    expect(f.created).toHaveLength(1);
  });
});

describe('queue admission (REQ-261)', () => {
  /** The fake with `backlog` due ready jobs; records each cap the admission check asked with. */
  function admitting(backlog: number, target: TriggerTarget = workflow) {
    const f = fakeUow([]);
    const asked: number[] = [];
    const repos: TriggerRepositories = {
      ...f.repos,
      workflows: { getTriggerTarget: () => Promise.resolve(target) },
      jobs: {
        ...f.repos.jobs,
        dueReadyUpTo: (cap) => {
          asked.push(cap);
          return Promise.resolve(Math.min(backlog, cap));
        },
      },
      triggerKeys: {
        claim: () =>
          Promise.resolve({
            kind: 'existing',
            runId: 'run_earlier',
            requestSha256: requestDigest({}),
          }),
      },
    };
    const uow = { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) };
    const svc = createTriggerService({
      uow,
      ...ids,
      admission: { maxReadyJobs: 3, retryAfterSeconds: 30 },
    });
    return { f, svc, asked, repos };
  }

  it('REQ-261: a manual trigger with the backlog at the cap is 503 queue_full with Retry-After, and no run', async () => {
    const { f, svc, asked } = admitting(3);
    const res = await svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'queue_full',
      retryAfterSeconds: 30,
    });
    expect(asked).toEqual([3]);
    expect(f.created).toHaveLength(0);
    expect(f.committed).toHaveLength(0);
    expect(f.audited).toHaveLength(0);
  });

  it('REQ-261: a client error at the cap still answers first, and the backlog is never read', async () => {
    const draft = admitting(5, { ...workflow, status: 'draft', version: null });
    const unpublished = await draft.svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(unpublished.ok ? null : unpublished.error.code).toBe('workflow_not_published');
    expect(draft.asked).toEqual([]);
    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const wrong = admitting(5, hooked);
    const res = await wrong.svc.webhook('wf_a', 'whsec_wrong', {}, log);
    expect(res.ok ? null : res.error.code).toBe('webhook_secret_invalid');
    expect(wrong.asked).toEqual([]);
  });

  it('REQ-261: under the cap the run starts as before', async () => {
    const { f, svc } = admitting(2);
    expect((await svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(f.committed).toHaveLength(1);
  });

  it('REQ-261: a webhook and a re-run at the cap are refused the same way', async () => {
    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const h = admitting(5, hooked);
    const hook = await h.svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(hook.ok ? null : hook.error.code).toBe('queue_full');
    expect(h.f.created).toHaveLength(0);
    const r = admitting(5);
    const rerun = await r.svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(rerun.ok ? null : rerun.error.code).toBe('queue_full');
    expect(r.f.created).toHaveLength(0);
  });

  it('REQ-261: an Idempotency-Key replay is answered even at the cap; it starts nothing', async () => {
    const { f, svc, asked } = admitting(5);
    const res = await svc.manual('wf_a', {}, log, TEST_SOURCE, 'key-1');
    expect(res).toEqual({ ok: true, value: { runId: 'run_earlier', replayed: true } });
    expect(asked).toEqual([]);
    expect(f.created).toHaveLength(0);
  });

  it('REQ-261: a scheduled fire is never refused: the scheduler owns its own catch-up', async () => {
    const scheduled: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'schedule', cron: '* * * * *' } },
    };
    const { f, svc, asked, repos } = admitting(5, scheduled);
    const res = await svc.scheduledIn(repos, 'wf_a', new Date(0), log);
    expect(res.ok).toBe(true);
    expect(asked).toEqual([]);
    expect(f.committed).toHaveLength(1);
  });

  it('REQ-261: without admission the backlog is never read, as in v1', async () => {
    const f = fakeUow([]);
    let reads = 0;
    const repos: TriggerRepositories = {
      ...f.repos,
      jobs: {
        ...f.repos.jobs,
        dueReadyUpTo: () => {
          reads += 1;
          return Promise.resolve(1_000_000);
        },
      },
    };
    const svc = createTriggerService({
      uow: { transaction: (fn) => fn(repos) },
      ...ids,
    });
    expect((await svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(reads).toBe(0);
  });
});

describe('intake hold gate (REQ-385)', () => {
  /** A fake whose workflow is `held` with `waiting` held runs; records the gate's calls. */
  function gated(held: boolean, waiting: number, target: TriggerTarget = workflow) {
    const f = fakeUow([]);
    const asked: (number | null)[] = [];
    const enqueued: { runId: string; held: boolean }[] = [];
    const repos: TriggerRepositories = {
      ...f.repos,
      workflows: { getTriggerTarget: () => Promise.resolve(target) },
      jobs: {
        ...f.repos.jobs,
        enqueueAtIntake: (runId, _priority, isHeld) => {
          enqueued.push({ runId, held: isHeld });
          return Promise.resolve();
        },
      },
      intakeHolds: {
        admission: (_id, cap) => {
          asked.push(cap);
          return Promise.resolve({
            found: true,
            held,
            heldRuns: held && cap !== null ? Math.min(waiting, cap) : 0,
          });
        },
      },
    };
    const svc = createTriggerService({
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      ...ids,
      intakeHold: { maxHeldRuns: 2, retryAfterSeconds: 300 },
    });
    return { f, svc, asked, enqueued, repos };
  }

  it('REQ-385: a run of a held workflow is accepted and enqueued held; a free one ready', async () => {
    const held = gated(true, 0);
    expect((await held.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(held.enqueued.map((e) => e.held)).toEqual([true]);
    expect(held.f.committed).toHaveLength(0);
    const free = gated(false, 0);
    expect((await free.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(free.enqueued.map((e) => e.held)).toEqual([false]);
  });

  it('REQ-385: a manual trigger, hook and re-run past the held cap are 503 queue_full, Retry-After 300, no run', async () => {
    const m = gated(true, 2);
    const res = await m.svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.ok ? null : res.error).toMatchObject({ code: 'queue_full', retryAfterSeconds: 300 });
    expect(res.ok ? '' : res.error.message).toContain('on hold with 2 or more runs waiting');
    expect(m.asked).toEqual([2]);
    expect(m.f.created).toHaveLength(0);
    expect(m.f.audited).toHaveLength(0);
    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const h = gated(true, 5, hooked);
    const hook = await h.svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(hook.ok ? null : hook.error.code).toBe('queue_full');
    expect(h.f.created).toHaveLength(0);
    const r = gated(true, 5);
    const rerun = await r.svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(rerun.ok ? null : rerun.error.code).toBe('queue_full');
    expect(r.f.created).toHaveLength(0);
  });

  it('REQ-385: a scheduled fire past the held cap is never refused; it waits held', async () => {
    const scheduled: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'schedule', cron: '* * * * *' } },
    };
    const { svc, asked, enqueued, repos } = gated(true, 50, scheduled);
    expect((await svc.scheduledIn(repos, 'wf_a', new Date(0), log)).ok).toBe(true);
    expect(asked).toEqual([null]);
    expect(enqueued.map((e) => e.held)).toEqual([true]);
  });

  it('REQ-385: with the flag off the hold is never read and the job insert is v1 enqueue', async () => {
    const f = fakeUow([]);
    let reads = 0;
    const repos: TriggerRepositories = {
      ...f.repos,
      intakeHolds: {
        admission: () => {
          reads += 1;
          return Promise.resolve({ found: true, held: true, heldRuns: 99 });
        },
      },
    };
    const svc = createTriggerService({ uow: { transaction: (fn) => fn(repos) }, ...ids });
    expect((await svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(reads).toBe(0);
    expect(f.committed).toHaveLength(1);
  });
});

describe('vendor-signed hooks behind the rate limit (REQ-469)', () => {
  const WS = 'ws_default';
  const cipher = createLocalSecretCipher(Buffer.alloc(32, 3));
  async function signedUow(scheme: 'github' | 'stripe') {
    const { dataKey, wrapped } = await cipher.newKey(WS);
    const sealed = new Map(
      ['GH', 'GH_NEXT'].map((name) => [
        name,
        cipher.seal(dataKey, { workspaceId: WS, name, version: 1 }, 'gh-secret'),
      ]),
    );
    let target: TriggerTarget = {
      ...workflow,
      definition: {
        ...workflow.definition,
        trigger: {
          type: 'webhook',
          secret: 'whsec_unused',
          signing_secret: 'GH',
          signature_scheme: scheme,
        },
      },
    };
    let opened = 0;
    const created: NewRun[] = [];
    const repos: TriggerRepositories = {
      workflows: { getTriggerTarget: () => Promise.resolve(target) },
      runs: {
        createQueued: (run) => {
          created.push(run);
          return Promise.resolve({ kind: 'created', run: { ...stub, id: run.runId } });
        },
      },
      jobs: { enqueue: () => Promise.resolve() },
      secrets: {
        currentVersions: () => Promise.resolve(new Map()),
        readKey: () => Promise.resolve(wrapped),
        activeVersions: (name) => {
          opened += 1;
          const ciphertext = sealed.get(name);
          return Promise.resolve(ciphertext === undefined ? [] : [{ version: 1, ciphertext }]);
        },
      },
      audit: fakeAudit(),
    };
    return {
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      created,
      opened: () => opened,
      setTarget: (t: TriggerTarget) => {
        target = t;
      },
      target: () => target,
    };
  }
  const body = '{"action":"opened"}';
  const signed = {
    id: undefined,
    timestamp: undefined,
    signature: undefined,
    rawBody: body,
    vendor: {
      'x-hub-signature-256': `sha256=${createHmac('sha256', 'gh-secret').update(body).digest('hex')}`,
    },
  };

  it('REQ-469: a signed delivery is verified once; the run transaction reuses the pre-read verdict', async () => {
    const f = await signedUow('github');
    const svc = createTriggerService({
      uow: f.uow,
      secrets: true,
      cipher,
      workspaceId: WS,
      admitWebhook: () => Promise.resolve({ allowed: true }),
    });
    const res = await svc.webhook('wf_a', undefined, { action: 'opened' }, log, signed);
    expect(res.ok).toBe(true);
    expect(f.created).toHaveLength(1);
    expect(f.opened()).toBe(1);
  });

  it('REQ-469: a trigger that changed its scheme between the pre-read and the run is verified again', async () => {
    const f = await signedUow('github');
    const t = f.target();
    const svc = createTriggerService({
      uow: f.uow,
      secrets: true,
      cipher,
      workspaceId: WS,
      // A publish lands while the limiter is asked: the run reads a stripe trigger.
      admitWebhook: () => {
        f.setTarget({
          ...t,
          definition: {
            ...t.definition,
            trigger: {
              type: 'webhook',
              secret: 'whsec_unused',
              signing_secret: 'GH',
              signature_scheme: 'stripe',
            },
          },
        });
        return Promise.resolve({ allowed: true });
      },
    });
    const res = await svc.webhook('wf_a', undefined, { action: 'opened' }, log, signed);
    expect(res.ok ? null : res.error.code).toBe('webhook_signature_missing');
    expect(f.created).toHaveLength(0);
  });

  it('REQ-469: a trigger that moved to another signing secret in between is verified again with it', async () => {
    const f = await signedUow('github');
    const t = f.target();
    const svc = createTriggerService({
      uow: f.uow,
      secrets: true,
      cipher,
      workspaceId: WS,
      admitWebhook: () => {
        f.setTarget({
          ...t,
          definition: {
            ...t.definition,
            trigger: {
              type: 'webhook',
              secret: 'whsec_unused',
              signing_secret: 'GH_NEXT',
              signature_scheme: 'github',
            },
          },
        });
        return Promise.resolve({ allowed: true });
      },
    });
    const res = await svc.webhook('wf_a', undefined, { action: 'opened' }, log, signed);
    expect(res.ok).toBe(true);
    expect(f.opened()).toBe(2);
  });
});

describe('concurrency and throttle keys under an intake hold (REQ-264, REQ-266, REQ-385)', () => {
  const keyedTarget: TriggerTarget = {
    ...workflow,
    definition: {
      ...workflow.definition,
      trigger: {
        type: 'manual',
        concurrency: { key: 'tenant-{{trigger.body.tenant}}', limit: 2 },
        throttle: { key: 'vendor', limit: 5, period_seconds: 60 },
      },
    },
  };

  function keyedGate(held: boolean) {
    const f = fakeUow([], keyedTarget);
    const enqueued: {
      runId: string;
      held: boolean;
      key: string | null;
      limit: number | null;
      throttle: string | null;
    }[] = [];
    const repos: ChildTriggerRepositories = {
      ...f.repos,
      runs: { ...f.repos.runs, findChildRunId: () => Promise.resolve(null) },
      workflows: { getTriggerTarget: () => Promise.resolve(keyedTarget) },
      jobs: {
        ...f.repos.jobs,
        enqueueAtIntake: (runId, _priority, isHeld, concurrency, throttle) => {
          enqueued.push({
            runId,
            held: isHeld,
            key: concurrency?.key ?? null,
            limit: concurrency?.limit ?? null,
            throttle:
              throttle === undefined
                ? null
                : `${throttle.key}/${String(throttle.limit)}/${String(throttle.periodMs)}`,
          });
          return Promise.resolve();
        },
      },
      intakeHolds: {
        admission: () => Promise.resolve({ found: true, held, heldRuns: 0 }),
      },
    };
    const svc = createTriggerService({
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      ...ids,
      concurrencyKeys: true,
      throttleKeys: true,
      intakeHold: { maxHeldRuns: 10, retryAfterSeconds: 300 },
    });
    return { f, svc, enqueued, repos };
  }

  it('REQ-264, REQ-266: a held and a free keyed run both go in through the intake insert with their key and throttle, and need the keyed claim', async () => {
    for (const held of [true, false]) {
      const g = keyedGate(held);
      expect((await g.svc.manual('wf_a', { tenant: 't1' }, log, TEST_SOURCE)).ok).toBe(true);
      expect(g.enqueued).toEqual([
        expect.objectContaining({ held, key: 'tenant-t1', limit: 2, throttle: 'vendor/5/60000' }),
      ]);
      expect(g.f.committed).toHaveLength(0);
      expect(g.f.created[0]?.concurrencyKey).toBe(true);
      expect(g.f.created[0]?.throttleKey).toBe(true);
    }
  });

  it('REQ-264, REQ-266: a call_workflow child of a held keyed workflow keeps its key and throttle and needs the keyed claim', async () => {
    const g = keyedGate(true);
    const res = await g.svc.childIn(
      g.repos,
      {
        parentRunId: 'run_parent',
        stepSeq: 2,
        workflowId: 'wf_a',
        input: { tenant: 't2' },
        depth: 1,
      },
      log,
    );
    expect(res.ok).toBe(true);
    expect(g.enqueued).toEqual([
      expect.objectContaining({
        held: true,
        key: 'tenant-t2',
        limit: 2,
        throttle: 'vendor/5/60000',
      }),
    ]);
    expect(g.f.created[0]?.concurrencyKey).toBe(true);
    expect(g.f.created[0]?.throttleKey).toBe(true);
  });
});

describe('billing dunning (REQ-773)', () => {
  const SINCE = new Date('2026-12-01T00:00:00Z');
  function overdue(since: Date | null, target: TriggerTarget = workflow) {
    const f = fakeUow([]);
    const asked: number[] = [];
    const repos: TriggerRepositories = {
      ...f.repos,
      workflows: { getTriggerTarget: () => Promise.resolve(target) },
      billingHolds: {
        readOnlySince: (days) => {
          asked.push(days);
          return Promise.resolve(since);
        },
      },
    };
    const svc = createTriggerService({
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      ...ids,
      billingHold: { graceDays: 7 },
    });
    return { f, svc, asked, repos };
  }

  it('REQ-773: past the grace a manual trigger, hook, re-run and schedule are 403 and start nothing', async () => {
    const m = overdue(SINCE);
    const res = await m.svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.ok ? null : res.error).toMatchObject({ code: 'forbidden' });
    expect(res.ok ? '' : res.error.message).toContain('overdue since 2026-12-01T00:00:00.000Z');
    expect(m.asked).toEqual([7]);
    expect(m.f.created).toHaveLength(0);
    expect(m.f.audited).toHaveLength(0);

    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const h = overdue(SINCE, hooked);
    const hook = await h.svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(hook.ok ? null : hook.error.code).toBe('forbidden');
    expect(h.f.created).toHaveLength(0);

    const r = overdue(SINCE);
    const rerun = await r.svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(rerun.ok ? null : rerun.error.code).toBe('forbidden');
    expect(r.f.created).toHaveLength(0);

    const scheduled: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'schedule', cron: '* * * * *' } },
    };
    const s = overdue(SINCE, scheduled);
    const fire = await s.svc.scheduledIn(s.repos, 'wf_a', new Date(0), log);
    expect(fire.ok ? null : fire.error.code).toBe('forbidden');
    expect(s.f.created).toHaveLength(0);
  });

  it('REQ-773: within the grace, or once paid, runs start as before', async () => {
    const m = overdue(null);
    expect((await m.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(m.f.committed).toHaveLength(1);
  });

  it('REQ-773: a call_workflow child of a run already going still starts', async () => {
    const c = overdue(SINCE);
    const child = await c.svc.childIn(
      {
        ...c.repos,
        runs: { ...c.repos.runs, findChildRunId: () => Promise.resolve(null) },
      },
      { parentRunId: 'run_parent', stepSeq: 2, depth: 1, workflowId: 'wf_a', input: {} },
      log,
    );
    expect(child.ok).toBe(true);
    expect(c.asked).toEqual([]);
  });

  it('REQ-773: with billing off the hold is never read', async () => {
    const f = fakeUow([]);
    let reads = 0;
    const repos: TriggerRepositories = {
      ...f.repos,
      billingHolds: {
        readOnlySince: () => {
          reads += 1;
          return Promise.resolve(SINCE);
        },
      },
    };
    const svc = createTriggerService({ uow: { transaction: (fn) => fn(repos) }, ...ids });
    expect((await svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(reads).toBe(0);
  });
});

describe('references by slug (REQ-705)', () => {
  it('REQ-705: a call_workflow child and a failure handler are looked up by slug, other triggers by id', async () => {
    const lookups: string[] = [];
    const f = fakeUow([], workflow);
    const record = (id: string, by?: 'id' | 'slug') => {
      lookups.push(`${by ?? 'id'}:${id}`);
      return Promise.resolve(workflow);
    };
    const svc = createTriggerService({ uow: f.uow, ...ids });
    await svc.failureIn(
      {
        ...f.repos,
        workflows: { getTriggerTarget: record },
        runs: { ...f.repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) },
      },
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: 'on-fail',
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    await svc.childIn(
      {
        ...f.repos,
        workflows: { getTriggerTarget: record },
        runs: { ...f.repos.runs, findChildRunId: () => Promise.resolve(null) },
      },
      { parentRunId: 'run_parent', stepSeq: 2, workflowId: 'child-flow', input: {}, depth: 1 },
      log,
    );
    expect(lookups).toEqual(['slug:on-fail', 'slug:child-flow']);
    // The child runs the workflow found, under its id, not the name the step used.
    expect(f.created.map((r) => r.workflowId)).toContain(workflow.id);
    expect(f.created.map((r) => r.workflowId)).not.toContain('child-flow');
  });
});

describe('org suspension (REQ-780)', () => {
  const SINCE = new Date('2026-12-09T00:00:00Z');
  function suspendedOrg(since: Date | null, target: TriggerTarget = workflow, on = true) {
    const f = fakeUow([]);
    let reads = 0;
    const repos: TriggerRepositories = {
      ...f.repos,
      workflows: { getTriggerTarget: () => Promise.resolve(target) },
      orgSuspensions: {
        suspendedSince: () => {
          reads += 1;
          return Promise.resolve(since);
        },
      },
    };
    const svc = createTriggerService({
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      ...ids,
      ...(on ? { orgSuspension: true } : {}),
    });
    return { f, svc, repos, reads: () => reads };
  }

  it("REQ-780: a suspended org's manual trigger, hook, re-run and schedule are 403 and start nothing", async () => {
    const m = suspendedOrg(SINCE);
    const res = await m.svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.ok ? null : res.error).toMatchObject({ code: 'forbidden' });
    expect(res.ok ? '' : res.error.message).toContain('suspended by the platform operator');
    expect(m.f.created).toHaveLength(0);
    expect(m.f.audited).toHaveLength(0);

    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const h = suspendedOrg(SINCE, hooked);
    const hook = await h.svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(hook.ok ? null : hook.error.code).toBe('forbidden');
    expect(h.f.created).toHaveLength(0);

    const r = suspendedOrg(SINCE);
    const rerun = await r.svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(rerun.ok ? null : rerun.error.code).toBe('forbidden');
    expect(r.f.created).toHaveLength(0);

    const scheduled: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'schedule', cron: '* * * * *' } },
    };
    const s = suspendedOrg(SINCE, scheduled);
    const fire = await s.svc.scheduledIn(s.repos, 'wf_a', new Date(0), log);
    expect(fire.ok ? null : fire.error.code).toBe('forbidden');
    expect(s.f.created).toHaveLength(0);
  });

  it("REQ-780: a suspended org's failure handler and call_workflow child, of runs already going, still start", async () => {
    const handler: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'on_failure' } },
    };
    const fh = suspendedOrg(SINCE, handler);
    const routed = await fh.svc.failureIn(
      {
        ...fh.repos,
        runs: { ...fh.repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) },
      },
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: 'wf_a',
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    expect(routed.ok, JSON.stringify(routed)).toBe(true);
    expect(fh.f.created).toHaveLength(1);

    const c = suspendedOrg(SINCE);
    const child = await c.svc.childIn(
      { ...c.repos, runs: { ...c.repos.runs, findChildRunId: () => Promise.resolve(null) } },
      { parentRunId: 'run_parent', stepSeq: 2, depth: 1, workflowId: 'wf_a', input: {} },
      log,
    );
    expect(child.ok, JSON.stringify(child)).toBe(true);
    expect(c.f.created).toHaveLength(1);
    expect(fh.reads() + c.reads()).toBe(0);
  });

  it('REQ-780: an org that is not suspended starts runs, and single mode never reads the suspension', async () => {
    const m = suspendedOrg(null);
    expect((await m.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(m.f.committed).toHaveLength(1);
    const single = suspendedOrg(SINCE, workflow, false);
    expect((await single.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(single.reads()).toBe(0);
  });
});

describe('plan run limits (REQ-752)', () => {
  function planned(used: number, max: number | null, serving = workflow) {
    const f = fakeUow([], serving);
    const counted: string[] = [];
    const repos: TriggerRepositories = {
      ...f.repos,
      plans: {
        current: () =>
          Promise.resolve({
            planKey: 'team',
            limits: { ...UNLIMITED_PLAN.limits, runs_per_month: max },
          }),
      },
      planUsage: {
        used: (metric) => {
          counted.push(metric);
          return Promise.resolve(used);
        },
      },
    };
    const svc = createTriggerService({
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      ...ids,
      planLimits: true,
    });
    return { f, svc, repos, counted };
  }

  it('REQ-752: at the month limit a manual trigger and a re-run are 409 plan_limit_reached and start nothing', async () => {
    const p = planned(100, 100);
    const res = await p.svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.runs_per_month', message: '100 of 100 used' }],
    });
    const rerun = await p.svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(rerun.ok ? null : rerun.error.code).toBe('plan_limit_reached');
    expect(p.counted).toEqual(['runs', 'runs']);
    expect(p.f.created).toHaveLength(0);
    expect(p.f.audited).toHaveLength(0);
  });

  it('REQ-752: at the month limit a webhook is 409 plan_limit_reached and starts nothing', async () => {
    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const p = planned(3, 3, hooked);
    const res = await p.svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(res.ok ? null : res.error.code).toBe('plan_limit_reached');
    expect(p.counted).toEqual(['runs']);
    expect(p.f.created).toHaveLength(0);
    expect(p.f.committed).toHaveLength(0);
  });

  it('REQ-752: at the month limit a schedule fire is refused in the fire transaction and starts nothing', async () => {
    const scheduled: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'schedule', cron: '* * * * *' } },
    };
    const p = planned(3, 3, scheduled);
    const res = await p.svc.scheduledIn(p.repos, 'wf_a', new Date(0), log);
    expect(res.ok ? null : res.error.code).toBe('plan_limit_reached');
    expect(p.f.created).toHaveLength(0);
  });

  it("REQ-752: a failed run's handler still starts at the limit, since it belongs to a run already going", async () => {
    const handler: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'on_failure' } },
    };
    const p = planned(5, 5, handler);
    const res = await p.svc.failureIn(
      {
        ...p.repos,
        runs: { ...p.repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) },
      },
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: 'wf_a',
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    expect(res.ok).toBe(true);
    expect(p.counted).toEqual([]);
    expect(p.f.created).toHaveLength(1);
  });

  it('REQ-752: a run that leaves the org at 80% carries the warning, one below it does not', async () => {
    const warned = await planned(79, 100).svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(warned).toMatchObject({
      ok: true,
      value: { planWarning: { limit: 'runs_per_month', used: 80, max: 100 } },
    });
    const quiet = await planned(78, 100).svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(quiet.ok && quiet.value.planWarning).toBeUndefined();
  });

  it('REQ-752: a call_workflow child still starts at the limit, since it belongs to a run already going', async () => {
    const p = planned(5, 5);
    const child = await p.svc.childIn(
      { ...p.repos, runs: { ...p.repos.runs, findChildRunId: () => Promise.resolve(null) } },
      { parentRunId: 'run_parent', stepSeq: 2, depth: 1, workflowId: 'wf_a', input: {} },
      log,
    );
    expect(child.ok).toBe(true);
    expect(p.counted).toEqual([]);
  });

  it('REQ-752: with no runs limit nothing is counted, and without planLimits no plan is read', async () => {
    const p = planned(1_000_000, null);
    expect((await p.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(p.counted).toEqual([]);
    const f = fakeUow([]);
    let reads = 0;
    const repos: TriggerRepositories = {
      ...f.repos,
      plans: {
        current: () => {
          reads += 1;
          return Promise.resolve(null);
        },
      },
    };
    const svc = createTriggerService({ uow: { transaction: (fn) => fn(repos) }, ...ids });
    expect((await svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(reads).toBe(0);
  });

  it('REQ-752: the trigger answer carries Relay-Plan-Warning from 80%', async () => {
    const controller = createTriggerController(planned(899, 1000).svc);
    const res = await controller.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.status).toBe(202);
    expect(res.headers).toEqual({ 'relay-plan-warning': 'runs_per_month; used=900; limit=1000' });
  });
});

describe('org queue admission (REQ-743)', () => {
  function queued(waiting: number, max: number | null, serving = workflow, orgQueue = true) {
    const f = fakeUow([], serving);
    const caps: number[] = [];
    const repos: TriggerRepositories = {
      ...f.repos,
      plans: {
        current: () =>
          Promise.resolve({
            planKey: 'free',
            limits: { ...UNLIMITED_PLAN.limits, queued_jobs: max },
          }),
      },
      planUsage: {
        used: () => Promise.resolve(0),
        queuedUpTo: (cap) => {
          caps.push(cap);
          return Promise.resolve(Math.min(waiting, cap));
        },
      },
    };
    const svc = createTriggerService({
      uow: { transaction: <T>(fn: (r: TriggerRepositories) => Promise<T>) => fn(repos) },
      ...ids,
      planLimits: true,
      ...(orgQueue ? { orgQueue: { retryAfterSeconds: 30 } } : {}),
    });
    return { f, svc, repos, caps };
  }

  it("REQ-743: with the org's queued_jobs waiting, a manual trigger and a re-run are 429 org_queue_full with Retry-After and start nothing", async () => {
    const q = queued(50, 50);
    const res = await q.svc.manual('wf_a', {}, log, TEST_SOURCE);
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'org_queue_full',
      retryAfterSeconds: 30,
      details: [{ path: 'plan.limits.queued_jobs', message: '50 or more of 50 waiting' }],
    });
    const rerun = await q.svc.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(rerun.ok ? null : rerun.error.code).toBe('org_queue_full');
    expect(q.caps).toEqual([50, 50]);
    expect(q.f.created).toHaveLength(0);
    expect(q.f.audited).toHaveLength(0);
  });

  it("REQ-743: with the org's queued_jobs waiting, a webhook is 429 org_queue_full and starts nothing", async () => {
    const hooked: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'webhook', secret: 'whsec_right' } },
    };
    const q = queued(7, 7, hooked);
    const res = await q.svc.webhook('wf_a', 'whsec_right', {}, log);
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'org_queue_full',
      retryAfterSeconds: 30,
    });
    expect(q.f.created).toHaveLength(0);
    expect(q.f.committed).toHaveLength(0);
  });

  it('REQ-743: one under the limit starts, and no limit or single mode reads nothing', async () => {
    const under = queued(49, 50);
    expect((await under.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect(under.f.created).toHaveLength(1);
    const unlimited = queued(1_000_000, null);
    expect((await unlimited.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    const off = queued(1_000_000, 5, workflow, false);
    expect((await off.svc.manual('wf_a', {}, log, TEST_SOURCE)).ok).toBe(true);
    expect([...unlimited.caps, ...off.caps]).toEqual([]);
  });

  it("REQ-743: a schedule fire, a failed run's handler and a call_workflow child are never refused by the org queue", async () => {
    const scheduled: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'schedule', cron: '* * * * *' } },
    };
    const s = queued(9, 1, scheduled);
    const fired = await s.svc.scheduledIn(s.repos, 'wf_a', new Date(0), log);
    expect(fired.ok, JSON.stringify(fired)).toBe(true);
    const handler: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'on_failure' } },
    };
    const h = queued(9, 1, handler);
    const handled = await h.svc.failureIn(
      {
        ...h.repos,
        runs: { ...h.repos.runs, findFailureHandlerRunId: () => Promise.resolve(null) },
      },
      {
        runId: 'run_failed',
        workflowId: 'wf_source',
        handlerId: 'wf_a',
        errorCode: 'timeout',
        nodeId: null,
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    expect(handled.ok).toBe(true);
    const c = queued(9, 1);
    const child = await c.svc.childIn(
      { ...c.repos, runs: { ...c.repos.runs, findChildRunId: () => Promise.resolve(null) } },
      { parentRunId: 'run_parent', stepSeq: 2, depth: 1, workflowId: 'wf_a', input: {} },
      log,
    );
    expect(child.ok).toBe(true);
    expect([...s.caps, ...h.caps, ...c.caps]).toEqual([]);
  });
});
