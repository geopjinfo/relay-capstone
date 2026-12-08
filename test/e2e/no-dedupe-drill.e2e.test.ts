import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { STACK_STOP_MS } from './support/in-process-stack.js';
import { startDrillStack, type DrillStack } from './support/kill-drill.js';
import { startNoDedupeReceiver, type NoDedupeReceiver } from './support/no-dedupe-receiver.js';

// REQ-483: the other half of the duplicate story. REQ-477 drills receivers that dedupe on
// Idempotency-Key; this one ignores it. A crash after the call landed and before its checkpoint
// gives exactly one repeat, with the same key: what the badge's "not honoured" stands for (REQ-480).
// Above the helper's own waits (60 + 30 + 60 s), so a slow run fails with the worker's log tail.
const DRILL_TIMEOUT_MS = 180_000;

let receiver: NoDedupeReceiver | undefined;
let drill: DrillStack | undefined;

beforeAll(async () => {
  receiver = await startNoDedupeReceiver();
  drill = await startDrillStack({ ssrfAllowlist: receiver.hostPort });
  await drill.publishOneStep('wf_no_dedupe', {
    type: 'http_request',
    params: { method: 'POST', url: receiver.url, body: { order: 'ord_77' } },
  });
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    await receiver?.close();
  } finally {
    await drill?.stop();
  }
}, STACK_STOP_MS + 20_000);

describe(
  'kill -9 against a receiver that ignores Idempotency-Key (REQ-483)',
  { timeout: DRILL_TIMEOUT_MS },
  () => {
    it('REQ-483: a worker killed right after the call landed gives one repeat with the same key, and the run keeps the second answer', async () => {
      if (drill === undefined || receiver === undefined) throw new Error('drill not started');
      const { runId, crash, run } = await drill.killAfterFirstCall('wf_no_dedupe');

      expect(crash).toEqual({ code: null, signal: 'SIGKILL' });
      expect(run.status).toBe('succeeded');
      // Two effects, one key: the duplicate count for a target that ignores the key is one.
      expect(receiver.effects).toEqual([
        { id: 'ord_1', key: `${runId}:1` },
        { id: 'ord_2', key: `${runId}:1` },
      ]);
      // The crashed worker's answer never reached a checkpoint, so the run records the repeat's.
      expect(run.steps.find((s) => s.node_id === 'act')?.output).toMatchObject({
        status: 201,
        body: { id: 'ord_2' },
      });
    });
  },
);
