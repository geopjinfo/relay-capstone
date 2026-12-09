import type { RunEvent } from '@relay/db';
import { describe, expect, it } from 'vitest';
import { runEventCodec } from '../../../src/adapters/run-event-codec.js';

const EVENT: RunEvent = {
  position: { xactId: '18446744073709551615', eventId: '42' },
  workspaceId: 'ws_default',
  runId: 'run_1',
  workflowId: 'wf_expense_approval',
  seq: 3,
  fromStatus: 'running',
  toStatus: 'waiting_approval',
  currentNodeId: 'approve',
  errorCode: null,
  createdAt: new Date('2026-12-07T20:00:00.123Z'),
};

const wire = (): unknown => JSON.parse(JSON.stringify(runEventCodec.encode(EVENT)));

describe('run event codec', () => {
  it('REQ-587a: a run event survives the Redis wire unchanged, 64-bit positions included', () => {
    expect(runEventCodec.decode(wire())).toEqual(EVENT);
  });

  it('REQ-467: a run event keeps its WAL timeline across the Redis wire', () => {
    const stamped: RunEvent = { ...EVENT, timeline: 3 };
    const sent: unknown = JSON.parse(JSON.stringify(runEventCodec.encode(stamped)));
    expect(runEventCodec.decode(sent)).toEqual(stamped);
    if (typeof sent !== 'object' || sent === null) throw new Error('expected an object');
    for (const timeline of [0, -1, 1.5, '3', null]) {
      expect(runEventCodec.decode({ ...sent, timeline })).toBeNull();
    }
  });

  it('REQ-587a: anything but an exact run event is refused', () => {
    const base = wire();
    if (typeof base !== 'object' || base === null) throw new Error('expected an object');
    for (const bad of [
      { ...base, toStatus: 'exploded' },
      { ...base, position: { xactId: '1; DROP', eventId: '1' } },
      { ...base, extra: 'field' },
      { ...base, createdAt: 'yesterday' },
      { ...base, seq: -1 },
      'not an event',
      null,
    ]) {
      expect(runEventCodec.decode(bad)).toBeNull();
    }
  });
});
