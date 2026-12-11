import {
  DummyDriver,
  Kysely,
  PostgresDialect,
  type DatabaseConnection,
  type QueryResult,
} from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';
import { createOperatorRepository, type Database } from '@relay/db';

// #1246: only relay_operator_grant_page's own cursor refusal reads as unknown_cursor. Postgres is
// stood in by a driver whose every statement fails with the given error.

class FailingDriver extends DummyDriver {
  constructor(private readonly err: Error) {
    super();
  }

  override acquireConnection(): Promise<DatabaseConnection> {
    const { err } = this;
    return Promise.resolve({
      executeQuery: (): Promise<QueryResult<never>> => Promise.reject(err),
      streamQuery: () => {
        throw err;
      },
    });
  }
}

const dbs: Kysely<Database>[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.destroy()));
});

function failingWith(message: string, code: string) {
  const dialect = new PostgresDialect({
    pool: () => Promise.reject(new Error('the test uses a failing driver')),
  });
  const err = Object.assign(new Error(message), { code });
  vi.spyOn(dialect, 'createDriver').mockReturnValue(new FailingDriver(err));
  const db = new Kysely<Database>({ dialect });
  dbs.push(db);
  return { repo: createOperatorRepository(db), err };
}

it("REQ-781: the grant page's own cursor refusal is unknown_cursor when a cursor was sent", async () => {
  const { repo } = failingWith('unknown support grant cursor', '22023');
  expect(await repo.grantHistory('org_a', 50, 'grant_x')).toBe('unknown_cursor');
});

it('REQ-781: on a first page, or with another message, invalid_parameter_value surfaces as itself', async () => {
  const first = failingWith('unknown support grant cursor', '22023');
  await expect(first.repo.grantHistory('org_a', 50)).rejects.toBe(first.err);
  const other = failingWith('invalid input for date', '22023');
  await expect(other.repo.grantHistory('org_a', 50, 'grant_x')).rejects.toBe(other.err);
});
