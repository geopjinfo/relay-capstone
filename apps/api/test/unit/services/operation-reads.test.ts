import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { operationKey } from '@relay/engine';
import {
  pinnedOperationReads,
  simulationOperationReads,
} from '../../../src/services/operation-reads.js';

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

describe('simulationOperationReads (D-1881)', () => {
  interface Row {
    readonly method: string;
    readonly path: string;
    readonly servers: readonly string[];
    readonly paramsCheck: unknown;
    readonly outputCheck: unknown;
  }
  const row: Row = {
    method: 'get',
    path: '/v1/customers/{customer}',
    servers: ['https://api.vendor.test'],
    paramsCheck: { type: 'object' },
    outputCheck: {},
  };
  const reads = (rows: Readonly<Record<string, Row | null>>) =>
    simulationOperationReads(
      {
        transaction: (fn) =>
          fn({
            integrations: { pinnedOperation: (name) => Promise.resolve(rows[name] ?? null) },
          }),
      },
      pino({ level: 'silent' }),
    );

  it('REQ-494: reads each pin as a run sends it, leaving out missing and unreadable rows', async () => {
    const found = await reads({
      Pay: row,
      Trace: { ...row, method: 'trace' },
      Odd: { ...row, paramsCheck: [] },
    })([
      pin,
      { ...pin, integration: 'Gone' },
      { ...pin, integration: 'Trace' },
      { ...pin, integration: 'Odd' },
    ]);
    // TRACE comes back so the executor can say the step can't send it, as a run does.
    expect([...(found?.keys() ?? [])]).toEqual([
      operationKey('Pay', 2, 'create'),
      operationKey('Trace', 2, 'create'),
    ]);
    expect(found?.get(operationKey('Pay', 2, 'create'))).toEqual({ ...row, method: 'GET' });
  });

  it("REQ-494: a failed read returns null, so the steps say the import couldn't be read", async () => {
    const failing = simulationOperationReads(
      { transaction: () => Promise.reject(new Error('connection reset')) },
      pino({ level: 'silent' }),
    );
    expect(await failing([pin])).toBeNull();
  });
});
