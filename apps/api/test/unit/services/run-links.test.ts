import { describe, expect, it } from 'vitest';
import type { RunState, UnitOfWork } from '@relay/db';
import { createRunService, type RunRepositories } from '../../../src/services/run-service.js';

const run: RunState = {
  id: 'run_1',
  workflowId: 'wf_a',
  status: 'running',
  snapshot: {
    id: 'wf_a',
    name: 'A',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [{ id: 'call', type: 'notify', params: {}, next: null }],
  },
  triggerType: 'manual',
  input: {},
  currentNodeId: null,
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

function serviceWith(runLinks: boolean | undefined) {
  const reads: string[] = [];
  const repos: RunRepositories = {
    // Acknowledgements (REQ-372) and open retries (REQ-369) aren't what these tests check.
    runs: {
      load: () => Promise.resolve(run),
      listPage: () => Promise.reject(new Error('unused')),
      openRetries: () => Promise.reject(new Error('unused')),
      stepCounts: () => Promise.reject(new Error('unused')),
      acknowledgedAt: () => Promise.reject(new Error('unused')),
      lockAcknowledgement: () => Promise.reject(new Error('unused')),
    },
    steps: {
      listForRun: () => Promise.resolve([]),
      listSummariesForRun: () => Promise.resolve([]),
      getForRun: () => Promise.resolve(null),
    },
    approvals: { listForRun: () => Promise.resolve([]) },
    // The run version read (REQ-374) isn't what these tests check.
    workflows: { get: () => Promise.reject(new Error('unused')) },
    audit: { append: () => Promise.reject(new Error('unused')) },
    childRuns: {
      parentOf: () => {
        reads.push('parentOf');
        return Promise.resolve({ runId: 'run_parent', stepSeq: 2 });
      },
      childrenOf: () => {
        reads.push('childrenOf');
        return Promise.resolve([
          { runId: 'run_kid', stepSeq: 1, workflowId: 'wf_kid', status: 'queued' as const },
        ]);
      },
    },
  };
  const uow: UnitOfWork<RunRepositories> = { transaction: (fn) => fn(repos) };
  const service = createRunService({
    uow,
    pageKey: () => null,
    ...(runLinks === undefined ? {} : { runLinks }),
  });
  return { service, reads };
}

describe('run links (REQ-285)', () => {
  it('REQ-285: with run links on, a run reads its parent step and its child runs', async () => {
    const { service, reads } = serviceWith(true);
    const got = await service.get('run_1');
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value.parentRun).toEqual({ runId: 'run_parent', stepSeq: 2 });
    expect(got.value.childRuns).toEqual([
      { runId: 'run_kid', stepSeq: 1, workflowId: 'wf_kid', status: 'queued' },
    ]);
    expect(reads).toEqual(['parentOf', 'childrenOf']);
  });

  it('REQ-285: off (graded, or production without the flag), a run reads and answers no links', async () => {
    for (const links of [false, undefined]) {
      const { service, reads } = serviceWith(links);
      const got = await service.get('run_1');
      if (!got.ok) throw new Error(got.error.message);
      expect(got.value).not.toHaveProperty('parentRun');
      expect(got.value).not.toHaveProperty('childRuns');
      expect(reads).toEqual([]);
    }
  });
});
