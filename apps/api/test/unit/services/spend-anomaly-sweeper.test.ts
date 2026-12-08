import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpendAnomalyRepository, WebhookDeriveRepository } from '@relay/db';
import { pino } from 'pino';
import { createSpendAnomalySweeper } from '../../../src/services/spend-anomaly-service.js';

// REQ-598: the day to judge comes from the database clock, the one the ledger's created_at uses,
// so an api host running ahead of Postgres can't roll a day up before it has ended there.
function fakeRepo(dbNow: Date, asked: string[]): SpendAnomalyRepository {
  const none = (): never => {
    throw new Error('not used');
  };
  return {
    clock: () => Promise.resolve(dbNow),
    judged: (day: string) => {
      asked.push(day);
      return Promise.resolve(true);
    },
    unrolledDays: none,
    rollUp: none,
    dailyMetrics: none,
    markJudged: none,
    record: none,
    list: none,
    acknowledge: none,
  };
}

describe('spend anomaly sweep clock (REQ-598)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-598: judges the day by the database clock, not the api host clock', async () => {
    // The api host is five hours ahead; the database has only just passed midnight, so its
    // previous day hasn't settled yet and the day before that is the one to judge.
    vi.useFakeTimers({ now: new Date('2026-03-10T05:00:00Z') });
    const asked: string[] = [];
    const repo = fakeRepo(new Date('2026-03-10T00:00:30Z'), asked);
    const sweeper = createSpendAnomalySweeper({
      uow: { transaction: (fn) => fn(repos(repo)) },
      workspaceId: 'ws_default',
      everyMs: 3_600_000,
      notify: false,
      log: pino({ level: 'silent' }),
    });
    expect(await sweeper.sweep()).toEqual([]);
    expect(asked).toEqual(['2026-03-08']);
  });
});

function repos(spendAnomalies: SpendAnomalyRepository) {
  return {
    spendAnomalies,
    get webhookDerive(): WebhookDeriveRepository {
      throw new Error('deliveries are not queued when the day is already judged');
    },
  };
}
