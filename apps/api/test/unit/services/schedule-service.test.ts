import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { DueSchedule, ScheduleRepository } from '@relay/db';
import {
  createScheduleService,
  ERROR_RETRY_SECONDS,
  RETRY_AFTER_SECONDS,
  startScheduler,
  type FireOutcome,
} from '../../../src/services/schedule-service.js';
import type { TriggerService } from '../../../src/services/trigger-service.js';
import { fail, ok } from '../../../src/services/result.js';
import { fakeAudit } from '../../support/audit-fakes.js';

const log = pino({ level: 'silent' });
const NOW = new Date('2026-03-01T10:00:30Z');

interface Row {
  workflowId: string;
  nextFireAt: Date;
  retryAfter: Date | null;
  lastFiredAt: Date | null;
}

/**
 * An in-memory schedule store with transactions: a callback that returns `ok: false` or throws
 * leaves the rows as they were, as the real unit of work rolls back (REQ-233).
 */
function fakeStore(rows: Row[]) {
  const deferred: [string, number][] = [];
  const due = (r: Row) => r.nextFireAt <= NOW && (r.retryAfter === null || r.retryAfter <= NOW);
  const schedules: ScheduleRepository = {
    now: () => Promise.resolve(NOW),
    get: () => Promise.resolve(null),
    upsert: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    listWorkflowIds: () => Promise.resolve([]),
    servingSchedules: () => Promise.resolve([]),
    deferRetry: (workflowId, seconds) => {
      deferred.push([workflowId, seconds]);
      const r = rows.find((x) => x.workflowId === workflowId);
      if (r !== undefined) r.retryAfter = new Date(NOW.getTime() + seconds * 1000);
      return Promise.resolve();
    },
    claimDue: () => {
      const r = rows.filter(due).sort((a, b) => a.nextFireAt.getTime() - b.nextFireAt.getTime())[0];
      if (r === undefined) return Promise.resolve(null);
      const claimed: DueSchedule = {
        workflowId: r.workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        overlap: 'allow',
        catchUp: 'once',
        nextFireAt: r.nextFireAt,
        pausedAt: null,
        lastFiredAt: r.lastFiredAt,
        now: NOW,
      };
      return Promise.resolve(claimed);
    },
    advance: (workflowId, next, firedAt) => {
      const r = rows.find((x) => x.workflowId === workflowId);
      if (r !== undefined) {
        r.nextFireAt = next ?? new Date('9999-01-01T00:00:00Z');
        r.retryAfter = null;
        if (firedAt !== null) r.lastFiredAt = firedAt;
      }
      return Promise.resolve();
    },
    setPaused: () => Promise.resolve(false),
    previousRun: () => Promise.resolve(null),
  };
  const repos = {
    schedules,
    workflows: { getTriggerTarget: () => Promise.resolve(null) },
    runs: { createQueued: () => Promise.reject(new Error('not used')) },
    jobs: { enqueue: () => Promise.resolve() },
    audit: fakeAudit(),
  };
  const uow = {
    async transaction<T extends { readonly ok: boolean }>(
      fn: (r: typeof repos) => Promise<T>,
    ): Promise<T> {
      const before = rows.map((r) => ({ ...r }));
      const restore = () => rows.splice(0, rows.length, ...before);
      try {
        const res = await fn(repos);
        if (!res.ok) restore();
        return res;
      } catch (err) {
        restore();
        throw err;
      }
    },
  };
  return { uow, rows, deferred };
}

const row = (workflowId: string, minutesAgo: number): Row => ({
  workflowId,
  nextFireAt: new Date(NOW.getTime() - minutesAgo * 60_000),
  retryAfter: null,
  lastFiredAt: null,
});

type ScheduledIn = TriggerService['scheduledIn'];

function service(store: ReturnType<typeof fakeStore>, scheduledIn: ScheduledIn) {
  const counted: FireOutcome[] = [];
  const svc = createScheduleService({
    uow: store.uow,
    triggers: { scheduledIn },
    onFire: (o) => counted.push(o),
  });
  return { svc, counted };
}

const runs = (): ScheduledIn => {
  let n = 0;
  return () => {
    n += 1;
    return Promise.resolve(ok({ runId: `run_${String(n)}` }));
  };
};

describe('schedule service (REQ-233)', () => {
  it('REQ-233: a fire refused for now rolls back, holds that row back, and the poll moves on', async () => {
    const store = fakeStore([row('wf_changing', 2), row('wf_fine', 1)]);
    const fine = runs();
    const { svc, counted } = service(store, (repos, id, at, l) =>
      id === 'wf_changing'
        ? Promise.resolve(fail('workflow_changed', 'raced a publish'))
        : fine(repos, id, at, l),
    );
    expect(await svc.fireNext(log)).toBe('retry');
    // Rolled back: the occurrence is still due, only held back.
    const changing = store.rows.find((r) => r.workflowId === 'wf_changing');
    expect(changing?.nextFireAt).toEqual(new Date(NOW.getTime() - 120_000));
    expect(changing?.lastFiredAt).toBeNull();
    expect(store.deferred).toEqual([['wf_changing', RETRY_AFTER_SECONDS]]);
    // The next fire takes the next due row instead of the same one again.
    expect(await svc.fireNext(log)).toBe('fired');
    expect(await svc.fireNext(log)).toBe('idle');
    expect(counted).toEqual(['retry', 'fired']);
  });

  it('REQ-233: a permanent refusal drops the occurrence and moves the schedule on', async () => {
    const store = fakeStore([row('wf_nosecret', 0)]);
    const { svc } = service(store, () =>
      Promise.resolve(fail('secret_missing', 'TOKEN has no active version')),
    );
    expect(await svc.fireNext(log)).toBe('failed');
    expect(store.rows[0]?.nextFireAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(store.rows[0]?.lastFiredAt).toBeNull();
    expect(await svc.fireNext(log)).toBe('idle');
  });

  it("REQ-773: an overdue org's fire is dropped as failed and the schedule moves on, never retried", async () => {
    const store = fakeStore([row('wf_overdue', 0)]);
    const { svc } = service(store, () =>
      Promise.resolve(fail('forbidden', 'payment for this organization has been overdue')),
    );
    expect(await svc.fireNext(log)).toBe('failed');
    expect(store.rows[0]?.nextFireAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(await svc.fireNext(log)).toBe('idle');
  });

  it('REQ-752: a fire past the plan is recorded as a failed occurrence and the schedule moves on', async () => {
    const store = fakeStore([row('wf_planned', 0)]);
    const { svc, counted } = service(store, () =>
      Promise.resolve(fail('plan_limit_reached', 'the plan allows 3 runs per month')),
    );
    expect(await svc.fireNext(log)).toBe('failed');
    expect(counted).toEqual(['failed']);
    expect(store.rows[0]?.nextFireAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(store.rows[0]?.lastFiredAt).toBeNull();
    expect(store.deferred).toEqual([]);
    expect(await svc.fireNext(log)).toBe('idle');
  });

  it('REQ-233: a fire that throws is rolled back, held back, and never stalls the other schedules', async () => {
    const store = fakeStore([row('wf_broken', 3), row('wf_a', 2), row('wf_b', 1)]);
    const fine = runs();
    const { svc, counted } = service(store, (repos, id, at, l) =>
      id === 'wf_broken' ? Promise.reject(new Error('bad definition')) : fine(repos, id, at, l),
    );
    const outcomes: FireOutcome[] = [];
    for (let o = await svc.fireNext(log); o !== 'idle'; o = await svc.fireNext(log)) {
      outcomes.push(o);
    }
    expect(outcomes).toEqual(['error', 'fired', 'fired']);
    expect(store.deferred).toEqual([['wf_broken', ERROR_RETRY_SECONDS]]);
    expect(store.rows[0]?.lastFiredAt).toBeNull();
    expect(counted).toEqual(['error', 'fired', 'fired']);
  });

  it('REQ-233: the loop keeps polling after a retry and stops cleanly', async () => {
    const outcomes: FireOutcome[] = ['retry', 'fired', 'idle'];
    let calls = 0;
    const loop = startScheduler(
      {
        fireNext: () => {
          calls += 1;
          return Promise.resolve(outcomes.shift() ?? 'idle');
        },
      },
      { pollMs: 10_000, log },
    );
    await new Promise((r) => setTimeout(r, 20));
    await loop.stop();
    expect(calls).toBe(3);
  });
});
