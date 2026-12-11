import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, createSettingsRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => db.drop());

it('REQ-430: concurrent settings puts with one observed version produce one conflict', async () => {
  const first = createSettingsRepository(createDb(db.pool), { workspaceId: 'ws_default' });
  const second = createSettingsRepository(createDb(db.pool), { workspaceId: 'ws_default' });
  await first.put('api_key', 0, 10, 'usr_first');

  const results = await Promise.all([
    first.put('api_key', 1, 20, 'usr_first'),
    second.put('api_key', 1, 30, 'usr_second'),
  ]);

  const successes = results.filter((result) => result !== undefined);
  const conflicts = results.filter((result) => result === undefined);
  expect(successes).toHaveLength(1);
  expect(successes[0]).toMatchObject({ before: { version: 1 }, after: { version: 2 } });
  expect(conflicts).toHaveLength(1);
  expect(await first.get('api_key')).toMatchObject({ version: 2 });
});

it('REQ-430: concurrent first settings writes insert once and conflict once', async () => {
  const first = createSettingsRepository(createDb(db.pool), { workspaceId: 'ws_default' });
  const second = createSettingsRepository(createDb(db.pool), { workspaceId: 'ws_default' });

  const results = await Promise.all([
    first.put('hook_ip', 0, 100, 'usr_first'),
    second.put('hook_ip', 0, 200, 'usr_second'),
  ]);

  const inserts = results.filter((result) => result !== undefined);
  const conflicts = results.filter((result) => result === undefined);
  expect(inserts).toHaveLength(1);
  expect(inserts[0]).toMatchObject({ before: undefined, after: { version: 1 } });
  expect(conflicts).toHaveLength(1);
  expect(await first.get('hook_ip')).toMatchObject({ version: 1 });
});
