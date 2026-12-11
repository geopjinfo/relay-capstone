import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { NewRun, RunState, TenantBindings, TriggerTarget } from '@relay/db';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import {
  createTriggerService,
  type TriggerRepositories,
} from '../../../src/services/trigger-service.js';
import { requestDigest, triggerDigests } from '../../../src/lib/canonical-json.js';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';

const log = pino({ level: 'silent' });

const workflow: TriggerTarget = {
  id: 'wf_pay',
  status: 'published',
  version: 1,
  definition: {
    id: 'wf_pay',
    name: 'Pay',
    trigger: { type: 'manual' },
    entry: 'charge',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'charge',
        type: 'http_request',
        params: {
          method: 'POST',
          url: 'https://api.example.com/charges',
          headers: { authorization: { $secret: 'STRIPE_KEY' } },
        },
        next: null,
      },
    ],
  },
};

const keyOf = (keyId: string): AuditSource => ({
  actorType: 'api_key',
  actorId: keyId,
  channel: 'api',
  requestId: 'req-1',
  traceId: null,
});

const stub: RunState = {
  id: 'run_old',
  workflowId: 'wf_pay',
  status: 'succeeded',
  snapshot: workflow.definition,
  triggerType: 'manual',
  input: {},
  currentNodeId: 'charge',
  stepsExecuted: 1,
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
  secretPins: { STRIPE_KEY: 2 },
  workflowVersion: 1,
};

function setup(opts: {
  readonly bindings?: TenantBindings[];
  readonly tenants?: Readonly<Record<string, string>>;
  readonly versions?: Readonly<Record<string, number>>;
  readonly original?: RunState;
  readonly flag?: boolean;
  /** An Idempotency-Key claim already holding this request digest. */
  readonly claimed?: Buffer;
  readonly target?: TriggerTarget;
}) {
  const created: NewRun[] = [];
  const asked: string[][] = [];
  const audit = fakeAudit();
  const versions = opts.versions ?? { STRIPE_KEY: 2, STRIPE_KEY_ACME: 7, STRIPE_KEY_GLOBEX: 3 };
  const repos: TriggerRepositories & {
    runs: { findChildRunId: () => Promise<null>; findFailureHandlerRunId: () => Promise<null> };
  } = {
    workflows: { getTriggerTarget: () => Promise.resolve(opts.target ?? workflow) },
    runs: {
      findChildRunId: () => Promise.resolve(null),
      findFailureHandlerRunId: () => Promise.resolve(null),
      load: () => Promise.resolve(opts.original ?? stub),
      createQueued: (run) => {
        created.push(run);
        return Promise.resolve({ kind: 'created', run: { ...stub, id: run.runId } });
      },
    },
    jobs: { enqueue: () => Promise.resolve() },
    triggerKeys: {
      claim: () =>
        Promise.resolve(
          opts.claimed === undefined
            ? { kind: 'claimed' as const }
            : { kind: 'existing' as const, runId: 'run_first', requestSha256: opts.claimed },
        ),
    },
    secrets: {
      currentVersions: (names) => {
        asked.push([...names]);
        return Promise.resolve(
          new Map(names.flatMap((n) => (versions[n] === undefined ? [] : [[n, versions[n]]]))),
        );
      },
      readKey: () => Promise.resolve(null),
      activeVersions: () => Promise.resolve([]),
    },
    apiKeys: { tenantOf: (id) => Promise.resolve(opts.tenants?.[id] ?? null) },
    secretBindings: { list: () => Promise.resolve(opts.bindings ?? []) },
    audit,
  };
  let n = 0;
  const service = createTriggerService({
    uow: { transaction: (fn) => fn(repos) },
    runId: () => `run_${String((n += 1))}`,
    secrets: true,
    ...(opts.flag === false ? {} : { secretBindings: true }),
  });
  return { service, created, asked, audit, repos };
}

const acme: TenantBindings = {
  tenant: 'acme',
  bindings: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
  updatedBy: 'usr_1',
  updatedAt: new Date(0),
};
const globex: TenantBindings = {
  tenant: 'globex',
  bindings: { STRIPE_KEY: 'STRIPE_KEY_GLOBEX' },
  updatedBy: 'usr_1',
  updatedAt: new Date(0),
};

describe('per-tenant secret bindings at trigger', () => {
  it('REQ-384: a tenant key pins its bound secret’s version under the definition’s name and records the binding', async () => {
    const f = setup({ bindings: [acme, globex], tenants: { key_a: 'acme' } });
    const res = await f.service.manual('wf_pay', {}, log, keyOf('key_a'));
    expect(res.ok).toBe(true);
    expect(f.created[0]?.secretPins).toEqual({ STRIPE_KEY: 7 });
    expect(f.created[0]?.secretBinding).toEqual({
      tenant: 'acme',
      aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
    });
    expect(f.asked).toEqual([['STRIPE_KEY_ACME']]);
    expect(f.audit.events[0]?.summary).toMatchObject({ tenant: 'acme' });
  });

  it('REQ-384: an untenanted key, a session or the demo token pins the definition’s own secret as before', async () => {
    for (const source of [keyOf('key_plain'), TEST_SOURCE]) {
      const f = setup({ bindings: [acme], tenants: { key_a: 'acme' } });
      const res = await f.service.manual('wf_pay', {}, log, source);
      expect(res.ok).toBe(true);
      expect(f.created[0]?.secretPins).toEqual({ STRIPE_KEY: 2 });
      expect(f.created[0]).not.toHaveProperty('secretBinding');
    }
  });

  it('REQ-384: a tenant with no binding for a name another tenant binds is refused 422 before any run exists', async () => {
    const f = setup({ bindings: [globex], tenants: { key_a: 'acme' } });
    const res = await f.service.manual('wf_pay', {}, log, keyOf('key_a'));
    expect(res).toMatchObject({ ok: false, error: { code: 'secret_missing' } });
    expect(res.ok ? '' : res.error.message).toContain('tenant acme has no binding for STRIPE_KEY');
    expect(f.created).toHaveLength(0);
  });

  it('REQ-384: a tenant on a workflow nobody binds sends the shared secret and still records its tenant', async () => {
    const f = setup({ bindings: [], tenants: { key_a: 'acme' } });
    const res = await f.service.manual('wf_pay', {}, log, keyOf('key_a'));
    expect(res.ok).toBe(true);
    expect(f.created[0]?.secretPins).toEqual({ STRIPE_KEY: 2 });
    expect(f.created[0]?.secretBinding).toEqual({ tenant: 'acme', aliases: {} });
  });

  it('REQ-384: a bound secret with no active version refuses the trigger, naming the bound secret', async () => {
    const f = setup({ bindings: [acme], tenants: { key_a: 'acme' }, versions: { STRIPE_KEY: 2 } });
    const res = await f.service.manual('wf_pay', {}, log, keyOf('key_a'));
    expect(res).toMatchObject({ ok: false, error: { code: 'secret_missing' } });
    expect(res.ok ? '' : res.error.message).toContain('STRIPE_KEY_ACME');
    expect(f.created).toHaveLength(0);
  });

  it('REQ-384: with the flag off a tenant key reads nothing new and pins as before', async () => {
    const f = setup({ bindings: [acme], tenants: { key_a: 'acme' }, flag: false });
    const res = await f.service.manual('wf_pay', {}, log, keyOf('key_a'));
    expect(res.ok).toBe(true);
    expect(f.created[0]?.secretPins).toEqual({ STRIPE_KEY: 2 });
    expect(f.created[0]).not.toHaveProperty('secretBinding');
  });

  it('REQ-384: a re-run keeps the original run’s tenant, whoever re-runs it, and pins today’s version', async () => {
    const original: RunState = {
      ...stub,
      secretPins: { STRIPE_KEY: 5 },
      secretBinding: { tenant: 'acme', aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' } },
    };
    const f = setup({ bindings: [acme, globex], original });
    const res = await f.service.rerun('run_old', { version: 'current' }, log, TEST_SOURCE);
    expect(res.ok).toBe(true);
    expect(f.created[0]?.secretPins).toEqual({ STRIPE_KEY: 7 });
    expect(f.created[0]?.secretBinding?.tenant).toBe('acme');
  });

  it('REQ-384: a key for one tenant can’t re-run another tenant’s run', async () => {
    const original: RunState = {
      ...stub,
      secretBinding: { tenant: 'globex', aliases: { STRIPE_KEY: 'STRIPE_KEY_GLOBEX' } },
    };
    const f = setup({ bindings: [acme, globex], tenants: { key_a: 'acme' }, original });
    const res = await f.service.rerun('run_old', { version: 'current' }, log, keyOf('key_a'));
    expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(f.created).toHaveLength(0);
  });

  it('REQ-384: another tenant reusing an Idempotency-Key with the same body is refused, not handed the first tenant’s run', async () => {
    const [acmeDigest] = triggerDigests({ order: 1 }, 'acme');
    const globexCall = setup({
      bindings: [acme, globex],
      tenants: { key_g: 'globex' },
      claimed: acmeDigest,
    });
    const res = await globexCall.service.manual('wf_pay', { order: 1 }, log, keyOf('key_g'), 'k1');
    expect(res).toMatchObject({ ok: false, error: { code: 'idempotency_key_reused' } });
    const acmeRetry = setup({
      bindings: [acme, globex],
      tenants: { key_a: 'acme' },
      claimed: acmeDigest,
    });
    expect(
      await acmeRetry.service.manual('wf_pay', { order: 1 }, log, keyOf('key_a'), 'k1'),
    ).toEqual({ ok: true, value: { runId: 'run_first', replayed: true } });
  });

  it('REQ-384: an untenanted body shaped like a tenant request never replays to a tenant key', async () => {
    // An untenanted caller sent {input, tenant} as its whole body under the same key.
    const untenanted = requestDigest({ input: { order: 1 }, tenant: 'acme' });
    const f = setup({ bindings: [acme], tenants: { key_a: 'acme' }, claimed: untenanted });
    const res = await f.service.manual('wf_pay', { order: 1 }, log, keyOf('key_a'), 'k1');
    expect(res).toMatchObject({ ok: false, error: { code: 'idempotency_key_reused' } });
  });

  it('REQ-384: a claim stored before the separator still replays to its own tenant’s retry', async () => {
    const legacy = requestDigest({ input: { order: 1 }, tenant: 'acme' });
    const acmeRun: RunState = { ...stub, secretBinding: { tenant: 'acme', aliases: {} } };
    const own = setup({
      bindings: [acme],
      tenants: { key_a: 'acme' },
      claimed: legacy,
      original: acmeRun,
    });
    expect(await own.service.manual('wf_pay', { order: 1 }, log, keyOf('key_a'), 'k1')).toEqual({
      ok: true,
      value: { runId: 'run_first', replayed: true },
    });
  });

  it('REQ-384: a sub-workflow child and a failure handler keep their source run’s tenant', async () => {
    const parent: RunState = {
      ...stub,
      secretBinding: { tenant: 'acme', aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' } },
    };
    const child = setup({ bindings: [acme, globex], original: parent });
    const res = await child.service.childIn(
      child.repos,
      { parentRunId: 'run_old', stepSeq: 2, workflowId: 'wf_pay', input: {}, depth: 1 },
      log,
    );
    expect(res.ok).toBe(true);
    expect(child.created[0]?.secretBinding).toEqual({
      tenant: 'acme',
      aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
    });

    const handler: TriggerTarget = {
      ...workflow,
      definition: { ...workflow.definition, trigger: { type: 'on_failure' } },
    };
    const handlerTarget = setup({ bindings: [acme, globex], original: parent, target: handler });
    const failed = await handlerTarget.service.failureIn(
      handlerTarget.repos,
      {
        runId: 'run_old',
        workflowId: 'wf_pay',
        handlerId: 'wf_pay',
        errorCode: 'upstream_error',
        nodeId: 'charge',
        failedAt: new Date(0),
        input: {},
        succeeded: [],
      },
      log,
    );
    expect(failed.ok).toBe(true);
    expect(handlerTarget.created[0]?.secretBinding).toEqual({
      tenant: 'acme',
      aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
    });
    expect(handlerTarget.created[0]?.secretPins).toEqual({ STRIPE_KEY: 7 });
  });

  it('REQ-384: a child of an untenanted run sends the shared secret, as an untenanted trigger does', async () => {
    const child = setup({ bindings: [acme], original: stub });
    const res = await child.service.childIn(
      child.repos,
      { parentRunId: 'run_old', stepSeq: 2, workflowId: 'wf_pay', input: {}, depth: 1 },
      log,
    );
    expect(res.ok).toBe(true);
    expect(child.created[0]?.secretPins).toEqual({ STRIPE_KEY: 2 });
    expect(child.created[0]).not.toHaveProperty('secretBinding');
  });

  it('REQ-384: a tenant key re-running an untenanted run makes the new run that tenant’s', async () => {
    const f = setup({ bindings: [acme], tenants: { key_a: 'acme' } });
    const res = await f.service.rerun('run_old', { version: 'current' }, log, keyOf('key_a'));
    expect(res.ok).toBe(true);
    expect(f.created[0]?.secretBinding?.tenant).toBe('acme');
    expect(f.created[0]?.secretPins).toEqual({ STRIPE_KEY: 7 });
  });
});
