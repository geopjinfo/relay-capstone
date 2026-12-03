import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { createDb, createRunEventRepository } from '@relay/db';
import { createChangeFeedRelay } from '../../../src/services/change-feed-service.js';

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
