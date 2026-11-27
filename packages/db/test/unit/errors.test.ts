import { describe, expect, it } from 'vitest';
import { CommitFailedError, isDatabaseFailure, RepositoryError } from '../../src/index.js';

/** A pg server error: an Error with a five-character SQLSTATE in `code`. */
function pgError(code: string, message = 'server error'): Error {
  return Object.assign(new Error(message), { code });
}

describe('isDatabaseFailure', () => {
  it.each([
    ['a failed COMMIT', new CommitFailedError(pgError('08006'))],
    ['a statement timeout', pgError('57014', 'canceling statement due to statement timeout')],
    ['an admin shutdown', pgError('57P01')],
    ['a connection failure', pgError('08006')],
    ['a deadlock after its retry', pgError('40P01')],
    ['too many connections', pgError('53300')],
    ['a client query_timeout', new Error('Query read timeout')],
    ['a lost connection', new Error('Connection terminated unexpectedly')],
    ['a pool connect timeout', new Error('timeout exceeded when trying to connect')],
    ['a socket reset', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    [
      'a wrapped pg error',
      new RepositoryError('query_failed', 'insert failed', { cause: pgError('57014') }),
    ],
  ])('REQ-072: %s is a database failure, not a poison run', (_name, err) => {
    expect(isDatabaseFailure(err)).toBe(true);
  });

  it.each([
    ['a plain bug', new TypeError("Cannot read properties of undefined (reading 'id')")],
    ['a unique violation', pgError('23505')],
    ['a check violation', pgError('23514')],
    ['a serialization failure at READ COMMITTED', pgError('40001')],
    ['an unexpected row', new RepositoryError('unexpected_row', 'run run_1 not found')],
    ['a non-error value', 'boom'],
  ])('REQ-072: %s is not a database failure', (_name, err) => {
    expect(isDatabaseFailure(err)).toBe(false);
  });
});
