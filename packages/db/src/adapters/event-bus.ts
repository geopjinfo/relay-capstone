import type { EventBus } from '@relay/platform';
import type { Kysely } from 'kysely';
import type { UnitOfWork } from '../datasource/unit-of-work.js';
import {
  createRunEventRepository,
  type RunEvent,
  type RunEventRepository,
} from '../repositories/run-event-repository.js';
import type { Database } from '../schema/tables.js';

export function createPostgresEventBus(
  db: Kysely<Database>,
  scoped: UnitOfWork<{ runEvents: RunEventRepository }>,
): EventBus<RunEvent> {
  // The process tail reads all workspaces, while replay uses the caller's workspace transaction.
  const feed = createRunEventRepository(db);
  return {
    head: () => feed.head(),
    after: (position, limit) => feed.after(position, limit),
    replay: async (position, limit) =>
      (
        await scoped.transaction(async ({ runEvents }) => ({
          ok: true,
          events: await runEvents.afterInWorkspace(position, limit),
        }))
      ).events,
    exists: async (position) =>
      (
        await scoped.transaction(async ({ runEvents }) => ({
          ok: true,
          found: await runEvents.existsInWorkspace(position),
        }))
      ).found,
  };
}
