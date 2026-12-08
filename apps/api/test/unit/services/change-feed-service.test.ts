import { Pool } from 'pg';
import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import {
  createDb,
  createRepositories,
  createRunEventRepository,
  FEED_START,
  type RunEvent,
} from '@relay/db';
import { createChangeFeedRelay } from '../../../src/services/change-feed-service.js';
import { createFailureRouter } from '../../../src/services/failure-router.js';
import { ok } from '../../../src/services/result.js';

it('REQ-238: startup initializes a missing cursor at the head without locking or validating it', async () => {
  const db = createDb(new Pool());
  try {
    const events = createRunEventRepository(db);
    const initializeCursor = vi.spyOn(events, 'initializeCursor').mockResolvedValue(undefined);
    const lockCursor = vi.spyOn(events, 'lockCursor').mockRejectedValue(new Error('cursor ahead'));
    const runEvents = events;
    const relay = createChangeFeedRelay({
      uow: { transaction: (fn) => fn({ runEvents }) },
      events,
      consumers: [],
      pollMs: 10,
      batchSize: 1,
      retention: { olderThanSeconds: 3600, everyMs: 1000, batch: 1 },
      log: { warn: vi.fn(), error: vi.fn() },
    });
    await relay.initializeCursor('failures');
    expect(initializeCursor).toHaveBeenCalledExactlyOnceWith('failures');
    expect(lockCursor).not.toHaveBeenCalled();
  } finally {
    await db.destroy();
  }
});

it('REQ-238: a database error retries the batch before reporting refusals or advancing the cursor', async () => {
  const db = createDb(new Pool());
  try {
    const repos = createRepositories(db);
    const runEvents = repos.runEvents;
    const malformed: RunEvent = {
      position: { xactId: '1', eventId: '1' },
      workspaceId: 'ws_a',
      runId: 'run_bad',
      workflowId: 'wf_a',
      seq: 2,
      fromStatus: 'running',
      toStatus: 'failed',
      currentNodeId: 'n',
      errorCode: 'timeout',
      createdAt: new Date(0),
    };
    const next = { ...malformed, position: { xactId: '2', eventId: '2' }, runId: 'run_good' };
    vi.spyOn(runEvents, 'lockCursor').mockResolvedValue(FEED_START);
    vi.spyOn(runEvents, 'after').mockResolvedValue([malformed, next]);
    const saveCursor = vi.spyOn(runEvents, 'saveCursor').mockResolvedValue(undefined);
    const dbError = new Error('database unavailable');
    vi.spyOn(repos.runs, 'loadFailureSource')
      .mockResolvedValueOnce({ kind: 'malformed', column: 'definition_snapshot' })
      .mockRejectedValueOnce(dbError)
      .mockResolvedValueOnce({ kind: 'malformed', column: 'definition_snapshot' })
      .mockResolvedValueOnce({
        kind: 'routable',
        handlerId: 'wf_handler',
        errorCode: undefined,
        nodeId: undefined,
        finishedAt: null,
        input: {},
        succeeded: [],
      });
    const log = pino({ level: 'silent' });
    const warn = vi.spyOn(log, 'warn');
    const onRoute = vi.fn();
    const failureIn = vi.fn(() => Promise.resolve(ok({ runId: 'run_handler' })));
    const consumer = createFailureRouter({ triggers: { failureIn }, log, onRoute });
    const feedRepos = { runEvents, failureRoutes: () => Promise.resolve(repos) };
    const relay = createChangeFeedRelay<typeof feedRepos>({
      uow: { transaction: (fn) => fn(feedRepos) },
      events: runEvents,
      consumers: [consumer],
      pollMs: 10,
      batchSize: 10,
      retention: { olderThanSeconds: 3600, everyMs: 1000, batch: 1 },
      log: { warn: vi.fn(), error: vi.fn() },
    });

    await expect(relay.tick()).rejects.toBe(dbError);
    expect(saveCursor).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(onRoute).not.toHaveBeenCalled();

    await expect(relay.tick()).resolves.toBe(2);
    expect(saveCursor).toHaveBeenCalledExactlyOnceWith('failures', next.position);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      {
        workflow_id: 'wf_a',
        run_id: 'run_bad',
        code: 'malformed_failure_source',
        column: 'definition_snapshot',
      },
      'failure handler refused',
    );
    expect(onRoute.mock.calls).toEqual([['refused'], ['routed']]);
    expect(failureIn).toHaveBeenCalledExactlyOnceWith(
      repos,
      {
        runId: next.runId,
        workflowId: next.workflowId,
        handlerId: 'wf_handler',
        errorCode: next.errorCode,
        nodeId: next.currentNodeId,
        failedAt: next.createdAt,
        input: {},
        succeeded: [],
      },
      log,
    );
  } finally {
    await db.destroy();
  }
});
