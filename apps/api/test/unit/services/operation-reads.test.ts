import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { operationKey } from '@relay/engine';
import { pinnedOperationReads } from '../../../src/services/operation-reads.js';

const pin = { integration: 'Pay', version: 2, operation: 'create' };
const record = { method: 'post', paramsCheck: { type: 'object' }, outputCheck: {} };

describe('pinnedOperationReads', () => {
  it('REQ-494: reads each pin, null for one the workspace does not have', async () => {
    const reads = pinnedOperationReads(
      {
        transaction: (fn) =>
          fn({
            integrations: {
              operationChecks: (name) => Promise.resolve(name === 'Pay' ? record : null),
            },
          }),
      },
      pino({ level: 'silent' }),
    );
    const found = await reads([pin, { ...pin, integration: 'Gone' }]);
    expect(found.get(operationKey('Pay', 2, 'create'))).toEqual(record);
    expect(found.get(operationKey('Gone', 2, 'create'))).toBeNull();
  });

  it('REQ-494: a failed read returns nothing, so publish goes on unchecked', async () => {
    const reads = pinnedOperationReads(
      { transaction: () => Promise.reject(new Error('connection reset')) },
      pino({ level: 'silent' }),
    );
    expect((await reads([pin])).size).toBe(0);
  });
});
