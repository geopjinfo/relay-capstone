import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { IntegrationOperationRecord } from '@relay/db';
import { operationKey } from '@relay/engine';
import { pinnedOperationReads } from '../../../src/services/operation-reads.js';

const pin = { integration: 'Pay', version: 2, operation: 'create' };
const record: IntegrationOperationRecord = {
  id: 'create',
  name: 'create',
  description: null,
  method: 'post',
  path: '/charges',
  tags: [],
  version: 2,
  servers: [],
  security: [],
  authSchemes: [],
  paramsSchema: {},
  outputSchema: {},
  paramsCheck: { type: 'object' },
  outputCheck: {},
  defs: new Map(),
};

describe('pinnedOperationReads', () => {
  it('REQ-494: reads each pin, null for one the workspace does not have', async () => {
    const reads = pinnedOperationReads(
      {
        transaction: (fn) =>
          fn({
            integrations: {
              operation: (name) => Promise.resolve(name === 'Pay' ? record : null),
            },
          }),
      },
      pino({ level: 'silent' }),
    );
    const found = await reads([pin, { ...pin, integration: 'Gone' }]);
    expect(found.get(operationKey('Pay', 2, 'create'))).toEqual({
      method: 'post',
      paramsCheck: { type: 'object' },
    });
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
