import { readFileSync } from 'node:fs';
import { loadCatalog } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { deriveRerunPreview } from '../../../src/services/rerun-preview.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const nodes = [
  { id: 'send', type: 'notify' },
  { id: 'patch', type: 'http_request', params: { method: 'POST' } },
  { id: 'read', type: 'http_request', params: { method: 'GET' } },
  { id: 'order', type: 'order_action' },
  { id: 'gate', type: 'approval' },
  { id: 'later_gate', type: 'approval' },
];

function preview(steps: Parameters<typeof deriveRerunPreview>[1] = []) {
  return deriveRerunPreview(nodes, steps, catalog);
}

describe('deriveRerunPreview', () => {
  it('REQ-368: lists each succeeded send and excludes succeeded reads and gates', () => {
    const result = preview([
      { nodeId: 'send', stepSeq: 1, status: 'succeeded', idempotencyKey: 'run_x:1' },
      { nodeId: 'read', stepSeq: 2, status: 'succeeded', idempotencyKey: null },
      { nodeId: 'gate', stepSeq: 3, status: 'succeeded', idempotencyKey: null },
      { nodeId: 'send', stepSeq: 4, status: 'succeeded', idempotencyKey: 'run_x:4' },
    ]);
    expect(result.already_happened).toEqual([
      { node_id: 'send', step_seq: 1 },
      { node_id: 'send', step_seq: 4 },
    ]);
    expect(result.may_repeat_up_to).toBe(2);
  });

  it('REQ-368: dispatching and incomplete keyed sends may have happened', () => {
    const result = preview([
      { nodeId: 'send', stepSeq: 1, status: 'succeeded', idempotencyKey: 'run_x:1' },
      { nodeId: 'patch', stepSeq: 2, status: 'dispatching', idempotencyKey: 'run_x:2' },
      { nodeId: 'send', stepSeq: 3, status: 'failed', idempotencyKey: 'run_x:3' },
      { nodeId: 'patch', stepSeq: 4, status: 'cancelled', idempotencyKey: 'run_x:4' },
      { nodeId: 'send', stepSeq: 5, status: 'retry_wait', idempotencyKey: 'run_x:5' },
      { nodeId: 'order', stepSeq: 6, status: 'failed', idempotencyKey: null },
    ]);
    expect(result.may_have_happened).toEqual([
      { node_id: 'patch', step_seq: 2 },
      { node_id: 'send', step_seq: 3 },
      { node_id: 'patch', step_seq: 4 },
      { node_id: 'send', step_seq: 5 },
    ]);
    expect(result.may_repeat_up_to).toBe(5);
  });

  it('REQ-368: unreached sends could happen and approval gates ask again', () => {
    const result = preview([
      { nodeId: 'send', stepSeq: 1, status: 'dispatching', idempotencyKey: 'run_x:1' },
      { nodeId: 'gate', stepSeq: 2, status: 'succeeded', idempotencyKey: null },
    ]);
    expect(result.could_happen).toEqual([{ node_id: 'patch' }, { node_id: 'order' }]);
    expect(result.gates).toEqual([
      { node_id: 'gate', action: 'ask_again' },
      { node_id: 'later_gate', action: 'ask_again' },
    ]);
    expect(result.idempotency_key_format).toBe('{run_id}:{step_seq}');
    expect(result.may_repeat_up_to).toBe(1);
  });
});
