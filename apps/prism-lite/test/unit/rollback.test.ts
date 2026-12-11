import { describe, expect, it } from 'vitest';
import { rollbackAfter, type RollbackClient } from '../../src/repositories/rollback.js';

function client(rollback: () => Promise<unknown>): RollbackClient & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    query: (text) => {
      sent.push(text);
      return rollback();
    },
  };
}

describe('rollbackAfter', () => {
  it('REQ-521: a clean rollback leaves the original error as it was', async () => {
    const c = client(() => Promise.resolve());
    const original = new Error('seed failed');
    expect(await rollbackAfter(c, original)).toBeUndefined();
    expect(c.sent).toEqual(['ROLLBACK']);
    expect(original.cause).toBeUndefined();
  });

  it('REQ-521: a failed rollback becomes the cause of the original error and is returned', async () => {
    const lost = new Error('connection terminated');
    const original = new Error('seed failed');
    expect(
      await rollbackAfter(
        client(() => Promise.reject(lost)),
        original,
      ),
    ).toBe(lost);
    expect(original.cause).toBe(lost);
  });

  it('REQ-521: a failed rollback never replaces a cause the original already has', async () => {
    const lost = new Error('connection terminated');
    const first = new Error('constraint');
    const original = new Error('seed failed', { cause: first });
    expect(
      await rollbackAfter(
        client(() => Promise.reject(lost)),
        original,
      ),
    ).toBe(lost);
    expect(original.cause).toBe(first);
  });
});
