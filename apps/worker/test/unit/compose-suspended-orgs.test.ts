import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { ClaimFilter, DueByOrg, EvalWorkRepository, QueueDepth } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { suspendedOrgReads } from '../../src/compose.js';
import type { WorkerConfig } from '../../src/config.js';
import { createEvalRunner } from '../../src/services/eval-runner.js';

// REQ-780 (D-2268, D-2269): the worker's wiring passes the suspended-org filter to the queue
// counts and the eval claim in multi mode only; single mode passes no filter argument at all, so
// its statements are the ones before suspension.

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);

/** Fake job repository reads that keep the arguments each call got. */
function fakeJobs() {
  const calls: Record<'depthByState' | 'countDueOrLeased' | 'dueByOrg', unknown[][]> = {
    depthByState: [],
    countDueOrLeased: [],
    dueByOrg: [],
  };
  const jobs = {
    depthByState: (...args: [ClaimFilter?]): Promise<QueueDepth> => {
      calls.depthByState.push(args);
      return Promise.resolve({ ready: 0, leased: 0, parked: 0 });
    },
    countDueOrLeased: (...args: [ClaimFilter?]): Promise<number> => {
      calls.countDueOrLeased.push(args);
      return Promise.resolve(0);
    },
    dueByOrg: (...args: [number, ClaimFilter?]): Promise<DueByOrg> => {
      calls.dueByOrg.push(args);
      return Promise.resolve({ top: [], other: 0, partial: false });
    },
  };
  return { jobs, calls };
}

/** An eval repository with nothing to claim, keeping the claim's options. */
function fakeEvalRepo(asked: unknown[]): EvalWorkRepository {
  return {
    pinRoute: () => Promise.resolve(true),
    defer: () => Promise.resolve(),
    claim: (_owner, _lease, options) => {
      asked.push(options);
      return Promise.resolve(null);
    },
    fireDue: () => Promise.resolve({ fired: [], failed: [] }),
    heartbeat: () => Promise.resolve(true),
    record: () => Promise.resolve(true),
    finish: () => Promise.resolve(true),
    release: () => Promise.resolve(),
    price: () => Promise.resolve(null),
  };
}

/** What each suspended-org-aware read and the eval claim got, wired as the worker wires them. */
async function wired(tenancy: WorkerConfig['tenancy']) {
  const reads = suspendedOrgReads(tenancy);
  const { jobs, calls } = fakeJobs();
  await reads.depth(jobs);
  await reads.dueOrLeased(jobs);
  await reads.dueByOrg(jobs, 5);
  const asked: unknown[] = [];
  await createEvalRunner({
    repo: fakeEvalRepo(asked),
    provider: { complete: () => Promise.reject(new Error('no case is run')) },
    ai: { model: 'mock-1', maxTokens: 256, timeoutMs: 5_000, allowed: null },
    spec: catalog.node('ai'),
    owner: 'worker-a',
    leaseSeconds: 60,
    heartbeatMs: 20_000,
    shutdown: new AbortController().signal,
    log: pino({ level: 'silent' }),
    ...reads.evalRunner,
  }).pass();
  return { ...calls, evalClaim: asked };
}

describe('suspended-org filter wiring (REQ-780)', () => {
  it('REQ-780: a multi-mode worker passes skipSuspendedOrgs to the queue counts, the org due read and the eval claim', async () => {
    expect(await wired('multi')).toEqual({
      depthByState: [[{ skipSuspendedOrgs: true }]],
      countDueOrLeased: [[{ skipSuspendedOrgs: true }]],
      dueByOrg: [[5, { skipSuspendedOrgs: true }]],
      evalClaim: [{ routes: false, skipSuspendedOrgs: true }],
    });
  });

  it('REQ-780: a single-mode worker passes no filter to any of them', async () => {
    expect(await wired('single')).toEqual({
      depthByState: [[]],
      countDueOrLeased: [[]],
      dueByOrg: [[5]],
      evalClaim: [{ routes: false }],
    });
  });
});
