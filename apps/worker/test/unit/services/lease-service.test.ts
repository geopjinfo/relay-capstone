import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { ClaimContended, ClaimOutcome, JobRepository, UnitOfWork } from '@relay/db';
import { DatabaseFailureError, LeaseLostError } from '@relay/engine';
import { createLeaseService, type LeaseRepositories } from '../../../src/services/lease-service.js';
import { ALL_WORKSPACES, workerScope } from '../../../src/tenancy/worker-scope.js';

const silent = pino({ level: 'silent' });

const claimed = (runId: string): ClaimOutcome => ({
  kind: 'claimed',
  lease: { runId, leaseVersion: 1, owner: 'w1', leaseMs: 10_000, reclaimed: false },
  reclaimCount: 0,
  lastError: null,
  waitedMs: 0,
  workspaceId: 'ws_default',
  orgId: 'org_default',
});

const CONTENDED: ClaimContended = { kind: 'contended' };

function fakeUow(answers: (ClaimOutcome | ClaimContended | null)[]) {
  const claimKeyed = vi.fn(() => Promise.resolve(answers.shift() ?? null));
  const claimNext = vi.fn(() => Promise.resolve(null));
  const claimFair = vi.fn<JobRepository['claimFair']>(() => {
    const next = answers.shift() ?? null;
    return Promise.resolve(next?.kind === 'claimed' ? next : null);
  });
  const unused = (): Promise<never> => Promise.reject(new Error('not used by a claim'));
  const repos: LeaseRepositories = {
    jobs: {
      claimKeyed,
      claimNext,
      claimFair,
      claimBatch: unused,
      heartbeat: unused,
      release: unused,
      fence: unused,
      finish: unused,
      releaseAfterError: unused,
    },
    runs: { advance: unused, load: unused },
    steps: { closeOpen: unused, findOpen: unused },
    waitpoints: { closeOpen: unused },
  };
  const uow: UnitOfWork<LeaseRepositories> = { transaction: (fn) => fn(repos) };
  return { uow, claimKeyed, claimNext, claimFair };
}

const keyed = { owner: 'w1', leaseMs: 10_000, heartbeatMs: 2_500, maxReclaims: 5 };

describe('lease service with concurrency keys', () => {
  it('REQ-264: a contended keyed claim polls again at once, each in a new transaction', async () => {
    const { uow, claimKeyed, claimNext } = fakeUow([CONTENDED, CONTENDED, claimed('run_1')]);
    const pause = vi.fn(() => Promise.resolve());
    const leases = createLeaseService(
      uow,
      { ...keyed, concurrencyKeys: true },
      { log: silent, contendedPause: pause },
    );
    expect(await leases.claim()).toMatchObject({ runId: 'run_1' });
    expect(claimKeyed).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(claimNext).not.toHaveBeenCalled();
  });

  it('REQ-264: after three re-polls still contended the claim reports nothing to do', async () => {
    const { uow, claimKeyed } = fakeUow([CONTENDED, CONTENDED, CONTENDED, CONTENDED, claimed('x')]);
    const pause = vi.fn(() => Promise.resolve());
    const leases = createLeaseService(
      uow,
      { ...keyed, concurrencyKeys: true },
      { log: silent, contendedPause: pause },
    );
    expect(await leases.claim()).toBeNull();
    expect(claimKeyed).toHaveBeenCalledTimes(4);
    expect(pause).toHaveBeenCalledTimes(3);
  });

  it('REQ-264: a batch on the keyed claim takes one job per transaction until none is due', async () => {
    const { uow, claimKeyed } = fakeUow([claimed('a'), claimed('b'), null]);
    const leases = createLeaseService(uow, { ...keyed, concurrencyKeys: true }, { log: silent });
    expect((await leases.claimMany(4)).map((l) => l.runId)).toEqual(['a', 'b']);
    expect(claimKeyed).toHaveBeenCalledTimes(3);
  });

  it('REQ-264: with the flag off the worker claims with claimNext only', async () => {
    const { uow, claimKeyed, claimNext } = fakeUow([]);
    const leases = createLeaseService(uow, keyed, { log: silent });
    expect(await leases.claim()).toBeNull();
    expect(claimNext).toHaveBeenCalledTimes(1);
    expect(claimKeyed).not.toHaveBeenCalled();
  });
});

describe('lease service with the fair claim', () => {
  it('REQ-742, REQ-744: the worker claims with claimFair, passing its org cap and plan caps, and never with claimNext', async () => {
    const { uow, claimFair, claimNext, claimKeyed } = fakeUow([claimed('run_f')]);
    const leases = createLeaseService(
      uow,
      { ...keyed, fairClaim: { orgCap: 3, planCaps: true } },
      { log: silent },
    );
    expect(await leases.claim()).toMatchObject({ runId: 'run_f' });
    expect(claimFair).toHaveBeenCalledWith('w1', 10_000, 3, [], undefined, true);
    expect(claimNext).not.toHaveBeenCalled();
    expect(claimKeyed).not.toHaveBeenCalled();
  });

  it('REQ-742: a batch on the fair claim takes one job per transaction until none is due', async () => {
    const { uow, claimFair } = fakeUow([claimed('a'), claimed('b'), null]);
    const leases = createLeaseService(
      uow,
      { ...keyed, fairClaim: { orgCap: null, planCaps: false } },
      { log: silent },
    );
    expect((await leases.claimMany(4)).map((l) => l.runId)).toEqual(['a', 'b']);
    expect(claimFair).toHaveBeenCalledTimes(3);
  });

  it('REQ-742: without the flag the worker sends claimNext and never claimFair', async () => {
    const { uow, claimFair, claimNext } = fakeUow([]);
    const leases = createLeaseService(uow, keyed, { log: silent });
    expect(await leases.claim()).toBeNull();
    expect(claimNext).toHaveBeenCalledTimes(1);
    expect(claimFair).not.toHaveBeenCalled();
  });
});

describe('lease service workspace scope', () => {
  it("REQ-714: a claim runs across workspaces and hands back the run's workspace with the lease", async () => {
    const { uow, claimFair } = fakeUow([{ ...claimed('run_b'), workspaceId: 'ws_b' }]);
    const scopes: string[] = [];
    claimFair.mockImplementationOnce(() => {
      scopes.push(workerScope());
      return Promise.resolve({ ...claimed('run_b'), workspaceId: 'ws_b' });
    });
    const leases = createLeaseService(
      uow,
      { ...keyed, fairClaim: { orgCap: null, planCaps: false } },
      { log: silent },
    );
    expect(await leases.claim()).toMatchObject({ runId: 'run_b', workspaceId: 'ws_b' });
    expect(scopes).toEqual([ALL_WORKSPACES]);
  });

  it('REQ-714, REQ-058: a batch ends each capped run in its own transaction in its workspace, and a failed end skips only that run', async () => {
    const capped = (runId: string, workspaceId: string): ClaimOutcome => ({
      ...claimed(runId),
      reclaimCount: 6,
      workspaceId,
    });
    const scopes: string[] = [];
    const scoped = <T>(value: T): Promise<T> => {
      scopes.push(workerScope());
      return Promise.resolve(value);
    };
    const advance = vi.fn((lease: { runId: string }) =>
      lease.runId === 'run_b' ? Promise.reject(new Error('lease lost')) : scoped(undefined),
    );
    const unused = (): Promise<never> => Promise.reject(new Error('not used by a claim'));
    const repos: LeaseRepositories = {
      jobs: {
        claimKeyed: unused,
        claimNext: unused,
        claimFair: unused,
        claimBatch: () =>
          scoped([capped('run_a', 'ws_a'), capped('run_b', 'ws_b'), claimed('run_live')]),
        heartbeat: () => scoped(undefined),
        release: unused,
        fence: () => scoped(undefined),
        finish: () => scoped(undefined),
        releaseAfterError: unused,
      },
      runs: { advance, load: unused },
      steps: { closeOpen: () => scoped(0), findOpen: unused },
      waitpoints: { closeOpen: () => scoped(0) },
    };
    const uow: UnitOfWork<LeaseRepositories> = { transaction: (fn) => fn(repos) };
    const leases = createLeaseService(uow, keyed, { log: silent });
    expect((await leases.claimMany(3)).map((l) => l.runId)).toEqual(['run_live']);
    // The claim across workspaces; run_a's fence and end in ws_a; run_b's in ws_b until it failed;
    // then run_live's renewal in its own workspace.
    expect(scopes).toEqual([
      ALL_WORKSPACES,
      ...Array<string>(5).fill('ws_a'),
      ...Array<string>(3).fill('ws_b'),
      'ws_default',
    ]);
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it('REQ-645: after ending capped runs a batch renews its leases, drops one lost meanwhile and keeps one a database error left unrenewed', async () => {
    const unused = (): Promise<never> => Promise.reject(new Error('not used by a claim'));
    const heartbeat = vi.fn<JobRepository['heartbeat']>((lease) =>
      lease.runId === 'run_lost'
        ? Promise.reject(new LeaseLostError(lease.runId, lease.leaseVersion))
        : lease.runId === 'run_blip'
          ? Promise.reject(new DatabaseFailureError('connection reset'))
          : Promise.resolve(),
    );
    const repos: LeaseRepositories = {
      jobs: {
        claimKeyed: unused,
        claimNext: unused,
        claimFair: unused,
        claimBatch: () =>
          Promise.resolve([
            { ...claimed('run_capped'), reclaimCount: 6 },
            claimed('run_lost'),
            claimed('run_blip'),
            claimed('run_ok'),
          ]),
        heartbeat,
        release: unused,
        fence: () => Promise.resolve(),
        finish: () => Promise.resolve(),
        releaseAfterError: unused,
      },
      runs: { advance: () => Promise.resolve(), load: unused },
      steps: { closeOpen: () => Promise.resolve(0), findOpen: unused },
      waitpoints: { closeOpen: () => Promise.resolve(0) },
    };
    const uow: UnitOfWork<LeaseRepositories> = { transaction: (fn) => fn(repos) };
    const leases = createLeaseService(uow, keyed, { log: silent });
    expect((await leases.claimMany(4)).map((l) => l.runId)).toEqual(['run_blip', 'run_ok']);
    expect(heartbeat.mock.calls.map(([l]) => l.runId)).toEqual(['run_lost', 'run_blip', 'run_ok']);
  });

  it('REQ-645: after ending capped runs a non-database renewal error rejects the batch', async () => {
    const renewalError = new Error('bad workspace scope');
    const unused = (): Promise<never> => Promise.reject(new Error('not used by a claim'));
    const repos: LeaseRepositories = {
      jobs: {
        claimKeyed: unused,
        claimNext: unused,
        claimFair: unused,
        claimBatch: () =>
          Promise.resolve([{ ...claimed('run_capped'), reclaimCount: 6 }, claimed('run_bug')]),
        heartbeat: () => Promise.reject(renewalError),
        release: unused,
        fence: () => Promise.resolve(),
        finish: () => Promise.resolve(),
        releaseAfterError: unused,
      },
      runs: { advance: () => Promise.resolve(), load: unused },
      steps: { closeOpen: () => Promise.resolve(0), findOpen: unused },
      waitpoints: { closeOpen: () => Promise.resolve(0) },
    };
    const uow: UnitOfWork<LeaseRepositories> = { transaction: (fn) => fn(repos) };
    const leases = createLeaseService(uow, keyed, { log: silent });
    await expect(leases.claimMany(2)).rejects.toBe(renewalError);
  });

  it('REQ-645: a batch with no capped run hands its leases out without renewing them', async () => {
    const heartbeat = vi.fn<JobRepository['heartbeat']>(() => Promise.resolve());
    const { uow } = fakeUow([]);
    const leases = createLeaseService(
      {
        transaction: (fn) =>
          uow.transaction((repos) =>
            fn({
              ...repos,
              jobs: {
                ...repos.jobs,
                heartbeat,
                claimBatch: () => Promise.resolve([claimed('a'), claimed('b')]),
              },
            }),
          ),
      },
      keyed,
      { log: silent },
    );
    expect((await leases.claimMany(2)).map((l) => l.runId)).toEqual(['a', 'b']);
    expect(heartbeat).not.toHaveBeenCalled();
  });
});

describe('lease service with suspended orgs', () => {
  it('REQ-780: in multi mode every claim statement is asked to pass over suspended orgs', async () => {
    const { uow, claimFair, claimNext, claimKeyed } = fakeUow([]);
    const filter = { skipSuspendedOrgs: true };
    const multi = { ...keyed, skipSuspendedOrgs: true };
    await createLeaseService(uow, multi, { log: silent }).claim();
    expect(claimNext).toHaveBeenCalledWith('w1', 10_000, [], filter);
    await createLeaseService(uow, { ...multi, concurrencyKeys: true }, { log: silent }).claim();
    expect(claimKeyed).toHaveBeenCalledWith('w1', 10_000, [], filter);
    await createLeaseService(
      uow,
      { ...multi, fairClaim: { orgCap: 2, planCaps: true } },
      { log: silent },
    ).claim();
    expect(claimFair).toHaveBeenCalledWith('w1', 10_000, 2, [], filter, true);
    const claimBatch = vi.fn<JobRepository['claimBatch']>(() => Promise.resolve([]));
    await createLeaseService(
      {
        transaction: (fn) =>
          uow.transaction((repos) => fn({ ...repos, jobs: { ...repos.jobs, claimBatch } })),
      },
      multi,
      { log: silent },
    ).claimMany(4);
    expect(claimBatch).toHaveBeenCalledWith('w1', 10_000, 4, [], filter);
  });

  it('REQ-780: in single mode the claim calls are the ones before suspension, with no filter', async () => {
    const { uow, claimNext } = fakeUow([]);
    await createLeaseService(uow, keyed, { log: silent }).claim();
    expect(claimNext.mock.calls).toEqual([['w1', 10_000, []]]);
  });
});

describe('lease service org (REQ-719 part two)', () => {
  it("REQ-719: a claimed lease carries its run's org, which picks the org egress exception", async () => {
    const { uow } = fakeUow([{ ...claimed('run_t'), workspaceId: 'ws_trial', orgId: 'org_trial' }]);
    const leases = createLeaseService(uow, { ...keyed, concurrencyKeys: true }, { log: silent });
    expect(await leases.claim()).toMatchObject({
      runId: 'run_t',
      workspaceId: 'ws_trial',
      orgId: 'org_trial',
    });
  });
});
